import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { LcmStore, ListedStores, ingestEntries } from "lossless-core";
import { describe, expect, it, vi } from "vite-plus/test";

import type { CommandInvocation } from "../src/host.ts";
import {
  backupCommand,
  diagnoseCommand,
  exportCommand,
  gcCommand,
  importCommand,
  migrateCommand,
  type LifecycleDeps,
  type SessionState,
} from "../src/lifecycle.ts";
import { Sidecars } from "../src/sidecars.ts";

const SESSION = "ses_lifecycle";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "opencode-lossless-lifecycle-"));
}

function seed(sidecars: Sidecars, sessionID: string, text: string): void {
  const store = sidecars.for(sessionID);
  ingestEntries(store, [
    { entryId: `${sessionID}:prompt:msg_1`, role: "user", text, timestamp: 1 },
  ]);
}

function seedDetached(sidecars: Sidecars, sessionID: string, text: string): void {
  const store = new LcmStore(sidecars.pathFor(sessionID));
  try {
    ingestEntries(store, [
      { entryId: `${sessionID}:prompt:msg_1`, role: "user", text, timestamp: 1 },
    ]);
  } finally {
    store.close();
  }
}

function ageAll(sidecars: Sidecars, sessionID: string, date: Date): void {
  const base = sidecars.pathFor(sessionID);
  for (const path of [base, `${base}-wal`, `${base}-shm`]) {
    try {
      utimesSync(path, date, date);
    } catch {}
  }
}

interface Harness {
  readonly dir: string;
  readonly sidecars: Sidecars;
  readonly deps: LifecycleDeps;
  readonly texts: string[];
  readonly records: Array<Record<string, unknown>>;
}

function harness(overrides: Partial<LifecycleDeps> = {}): Harness {
  const dir = tempDir();
  const sidecars = new Sidecars(dir);
  const texts: string[] = [];
  const records: Array<Record<string, unknown>> = [];
  const deps: LifecycleDeps = {
    gcListed: new ListedStores(),
    sidecars,
    options: {
      assembly: true,
      swapAtRatio: 0.7,
      recutAtRatio: 0.85,
      keepRecentTokens: 20_000,
    },
    version: () => "opencode-lossless test",
    host: () => "opencode v2",
    prompt: (_sessionID, text) => {
      texts.push(text);
      return Promise.resolve(undefined);
    },
    record: (row) => {
      records.push(row);
    },
    heal: async () => {
      throw new Error("heal is not scripted in this harness");
    },
    sessionState: () => Promise.resolve("gone"),
    ...overrides,
  };
  return { dir, sidecars, deps, texts, records };
}

/** The export that gc wrote for one session. */
function gcExport(dir: string, sessionID: string): string {
  const name = readdirSync(dir).find((file) => file.endsWith(`-${sessionID}.jsonl`));
  return readFileSync(join(dir, name ?? "no export"), "utf8");
}

async function run(
  command: (deps: LifecycleDeps) => { execute(input: CommandInvocation): Promise<void> },
  harnessValue: Harness,
  text: string,
  sessionID = SESSION,
): Promise<string> {
  await command(harnessValue.deps).execute({
    sessionID,
    prompt: { text },
    delivery: {},
  });
  return harnessValue.texts[harnessValue.texts.length - 1] ?? "";
}

/** What `--apply` says after a look at the list. */
async function applyGc(harnessValue: Harness, flags = ""): Promise<string> {
  await run(gcCommand, harnessValue, `/lossless-gc${flags}`);
  return run(gcCommand, harnessValue, `/lossless-gc${flags} --apply`);
}

describe("lifecycle commands", () => {
  it("writes a backup beside the sidecar", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the northern passage");
      const text = await run(backupCommand, h, "/lossless-backup");
      expect(text).toContain("LCM backup written");
      const backup = readdirSync(h.dir).find((name) => name.includes(".sqlite.backup-"));
      expect(backup).toBeDefined();
      expect(readFileSync(join(h.dir, backup!)).length).toBeGreaterThan(0);
    } finally {
      h.sidecars.close();
    }
  });

  it("exports JSONL and imports it into an empty sidecar", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the southern harbor");
      const exportText = await run(exportCommand, h, "/lossless-export");
      const target = /-> (.+) \(mode 0600\)/.exec(exportText)?.[1];
      expect(target).toBeDefined();
      const body = readFileSync(target!, "utf8");
      expect(body).toContain("the southern harbor");
      expect(statSync(target!).mode & 0o777).toBe(0o600);

      const importText = await run(importCommand, h, `/lossless-import ${target}`, "ses_import");
      expect(importText).toContain("1 messages inserted");
      const imported = new LcmStore(h.sidecars.pathFor("ses_import"), { queryOnly: true });
      try {
        expect(imported.stats().messages).toBe(1);
      } finally {
        imported.close();
      }
    } finally {
      h.sidecars.close();
    }
  });

  it("marks undone messages on import, from the file and from the history", async () => {
    const ids = ["m1", "m2", "m3", "m4", "m5"].map((id, i) =>
      i % 2 === 0 ? `ses_back:prompt:${id}` : `ses_back:text:${id}:0`,
    );
    // The host has the first turn and the last prompt. The turn between was undone.
    const h = harness({
      history: (sessionID) =>
        sessionID === "ses_back"
          ? Promise.resolve(["m1", "m2", "m5"].map((id) => ({ id, type: "user" })))
          : Promise.reject(new Error("no such session")),
    });
    const undone = (sessionID: string) =>
      h.sidecars
        .for(sessionID)
        .allMessages()
        .flatMap((m) => (m.removedAt === undefined ? [] : [m.entryId]));
    try {
      const store = h.sidecars.for(SESSION);
      for (const [i, entryId] of ids.entries()) {
        store.insertMessage({ entryId, role: "user", text: entryId, tokens: 1, timestamp: i });
      }
      store.setRemoved([ids[2]!, ids[3]!], 5);
      const answer = await run(exportCommand, h, "/lossless-export");
      const file = /-> (.+) \(mode 0600\)/.exec(answer)![1]!;
      expect(await run(importCommand, h, `/lossless-import ${file}`, "ses_new")).toMatch(
        /5 messages inserted.* 2 messages are marked as undone\.$/,
      );
      expect(undone("ses_new")).toEqual([ids[2], ids[3]]);

      const old = join(h.dir, "old.jsonl");
      writeFileSync(old, readFileSync(file, "utf8").replaceAll(/,"removedAt":(?:null|\d+)/g, ""));
      const known = await run(importCommand, h, `/lossless-import ${old}`, "ses_back");
      expect(known).toMatch(/skipped\. 2 messages are marked as undone\.$/);
      expect(undone("ses_back")).toEqual([ids[2], ids[3]]);
      const unknown = await run(importCommand, h, `/lossless-import ${old}`, "ses_newer");
      expect(unknown).toContain("The file does not say which messages were undone");
      expect(undone("ses_newer")).toEqual([]);
    } finally {
      h.sidecars.close();
    }
  });

  it("diagnoses with a redacted bundle and the model window", async () => {
    const h = harness({
      model: () => Promise.resolve({ providerID: "test", id: "model" }),
      window: () => Promise.resolve(100_000),
    });
    try {
      seed(h.sidecars, SESSION, "the eastern tide");
      const missing = await run(diagnoseCommand, h, "/lossless-diagnose --save");
      expect(missing).toContain("--save");

      const text = await run(diagnoseCommand, h, "/lossless-diagnose --repair");
      expect(text).toContain("LCM diagnose bundle");
      expect(text).toContain("messages: 1");
      const [first, ...rest] = text.split("\n");
      const home = homedir();
      const maskedDir =
        h.dir === home || h.dir.startsWith(`${home}/`) ? `~${h.dir.slice(home.length)}` : "<path>";
      expect(first).toBe(`sidecar: ${maskedDir} (explicit)`);
      expect(rest.join("\n")).not.toContain(h.dir);
      expect(text).toContain("model: test/model, window: 100.0k");
      expect(text).toContain("rebuilt the full-text index");
    } finally {
      h.sidecars.close();
    }
  });

  it("diagnoses files whose sidecar is gone, not the sidecars of other sessions", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seed(h.sidecars, "ses_live", "the live session");
      seedDetached(h.sidecars, "ses_old", "the old session");
      expect(await run(diagnoseCommand, h, "/lossless-diagnose")).not.toContain("orphan-sidecar");
      writeFileSync(`${h.sidecars.pathFor("ses_gone")}-wal`, "a log without its sidecar");
      const text = await run(diagnoseCommand, h, "/lossless-diagnose");
      expect(text).toContain("orphan-sidecar");
      expect(text).toContain("ses_gone.sqlite-wal");
      expect(text).not.toContain("ses_old");
    } finally {
      h.sidecars.close();
    }
  });

  it("reports a current schema as nothing to migrate", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the western reef");
      const text = await run(migrateCommand, h, "/lossless-migrate");
      expect(text).toContain("nothing to do");
    } finally {
      h.sidecars.close();
    }
  });

  it("gc lists an old sidecar and deletes it after export", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_old", "the old session");
      seed(h.sidecars, "ses_live", "the live session");
      const oldPath = h.sidecars.pathFor("ses_old");
      const old = new Date(0);
      utimesSync(oldPath, old, old);

      const dry = await run(gcCommand, h, "/lossless-gc --older-than 30");
      expect(dry).toContain("ses_old");
      expect(existsSync(oldPath)).toBe(true);

      const open = await run(gcCommand, h, "/lossless-gc --session ses_live --apply");
      expect(open).toContain("open in this process");

      const applied = await applyGc(h, " --older-than 30");
      expect(applied).toContain("removed 1 of 1");
      expect(existsSync(oldPath)).toBe(false);
      expect(existsSync(h.sidecars.pathFor(SESSION))).toBe(true);
      expect(gcExport(h.dir, "ses_old")).toContain("the old session");
      expect(h.records.some((row) => row.kind === "gc" && row.action === "deleted")).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc --apply takes only what a list has shown", async () => {
    const states: Record<string, SessionState> = { ses_later: "exists" };
    const h = harness({ sessionState: (id) => Promise.resolve(states[id] ?? "gone") });
    try {
      seed(h.sidecars, SESSION, "the current session");
      for (const id of ["ses_shown", "ses_later"]) {
        seedDetached(h.sidecars, id, `the session ${id}`);
        ageAll(h.sidecars, id, new Date(0));
      }
      const blind = await run(gcCommand, h, "/lossless-gc --apply");
      expect(blind).toContain("nothing was deleted. Run `/lossless-gc` first");
      await run(gcCommand, h, "/lossless-gc");
      states["ses_later"] = "gone";
      const text = await run(gcCommand, h, "/lossless-gc --apply");
      expect(text).toContain("removed 1 of 1");
      expect(text).toContain("did not list them before: 1.");
      expect(existsSync(h.sidecars.pathFor("ses_shown"))).toBe(false);
      expect(existsSync(h.sidecars.pathFor("ses_later"))).toBe(true);
      // The list was good for once, and one that shows nothing replaces it.
      expect(await run(gcCommand, h, "/lossless-gc --apply")).toContain("nothing was deleted. Run");
    } finally {
      h.sidecars.close();
    }
  });

  it("gc uses up its list also when nothing is left to remove", async () => {
    const states: Record<string, SessionState> = {};
    const h = harness({ sessionState: (id) => Promise.resolve(states[id] ?? "gone") });
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_back", "back again");
      ageAll(h.sidecars, "ses_back", new Date(0));
      await run(gcCommand, h, "/lossless-gc");
      states["ses_back"] = "exists";
      expect(await run(gcCommand, h, "/lossless-gc --apply")).toContain("nothing eligible");
      states["ses_back"] = "gone";
      expect(await run(gcCommand, h, "/lossless-gc --apply")).toContain("nothing was deleted. Run");
      expect(existsSync(h.sidecars.pathFor("ses_back"))).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc names the command that deletes just what it has listed", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      for (const [id, days] of [
        ["ses_old", 60],
        ["ses_young", 10],
      ] as const) {
        seedDetached(h.sidecars, id, `the session ${id}`);
        ageAll(h.sidecars, id, new Date(Date.now() - days * 86_400_000));
      }
      const printed = (text: string): string => /Run `(.+ --apply)`/.exec(text)![1]!;
      const one = printed(await run(gcCommand, h, "/lossless-gc --session ses_young"));
      expect(one).toBe("/lossless-gc --session ses_young --apply");
      const both = await run(gcCommand, h, "/lossless-gc --older-than 7d");
      expect(both).toContain("2 sidecar(s) removable");
      expect(await run(gcCommand, h, printed(both))).toContain("removed 2 of 2");
      const after = await run(gcCommand, h, "/lossless-gc --older-than 7 --apply");
      expect(after).toContain("nothing eligible");
    } finally {
      h.sidecars.close();
    }
  });

  it("gc keeps the sidecar of a session that exists, or that the host cannot tell about", async () => {
    const states: Record<string, SessionState> = { ses_idle: "exists", ses_odd: "unknown" };
    const h = harness({ sessionState: (id) => Promise.resolve(states[id] ?? "gone") });
    try {
      seed(h.sidecars, SESSION, "the current session");
      for (const id of ["ses_idle", "ses_odd", "ses_gone"]) {
        seedDetached(h.sidecars, id, `the session ${id}`);
        ageAll(h.sidecars, id, new Date(0));
      }
      const kept = [
        "  ses_idle: OpenCode still has this session",
        "  ses_odd: OpenCode could not say whether it still has this session",
      ];
      const dry = await run(gcCommand, h, "/lossless-gc");
      expect(dry).toContain("1 sidecar(s) removable:\n  ses_gone: ");
      for (const line of kept) expect(dry.split("\n")).toContain(line);
      expect(await applyGc(h)).toContain("removed 1 of 1");
      const nothing = await applyGc(h);
      expect(nothing).toContain("nothing eligible");
      for (const line of kept) expect(nothing.split("\n")).toContain(line);

      const named = await run(gcCommand, h, "/lossless-gc --session ses_idle --apply");
      expect(named).toContain("nothing was deleted. Session ses_idle: OpenCode still has this");
      expect(existsSync(h.sidecars.pathFor("ses_idle"))).toBe(true);
      expect(named).toContain("Delete the session in OpenCode first");
      expect(named).not.toContain("--force");
      // Not by force either, and not when it was used a moment ago.
      for (const id of ["ses_idle", "ses_odd"]) {
        for (const age of [new Date(0), new Date()]) {
          ageAll(h.sidecars, id, age);
          for (const flags of ["--apply", "--force", "--force --apply"]) {
            const text = await run(gcCommand, h, `/lossless-gc --session ${id} ${flags}`);
            expect(text).toMatch(/^LCM gc: nothing was deleted\. Session ses_\w+: OpenCode /);
            expect(text).not.toContain("--force");
          }
        }
        expect(existsSync(h.sidecars.pathFor(id))).toBe(true);
      }
    } finally {
      h.sidecars.close();
    }
  });

  it("gc asks for the real id of a session whose file name differs", async () => {
    const asked: string[] = [];
    const h = harness({
      sessionState: (id) => {
        asked.push(id);
        return Promise.resolve(id === "ses_a.b" ? "exists" : "not-ours");
      },
    });
    try {
      seed(h.sidecars, SESSION, "the current session");
      // As an older version has named it. The listing shows the name of the file.
      const old = join(h.dir, "ses_a_b.sqlite");
      seedDetached(h.sidecars, "ses_a_b", "alive");
      const store = new DatabaseSync(old);
      store.exec("UPDATE messages SET entry_id = 'ses_a.b:prompt:msg_1'");
      store.close();
      utimesSync(old, new Date(0), new Date(0));
      for (const id of ["ses_a.b", "ses_a_b"]) {
        const text = await run(gcCommand, h, `/lossless-gc --session ${id} --force --apply`);
        expect(text).toContain("OpenCode still has this session");
      }
      expect(await run(gcCommand, h, "/lossless-gc")).toContain("ses_a_b: OpenCode still has");
      expect(new Set(asked)).toEqual(new Set(["ses_a.b"]));
      expect(h.sidecars.pathFor("ses_a.b")).toBe(old);
      expect(existsSync(old)).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc takes the sidecar of a deleted session with an odd id, and names it by that id", async () => {
    const h = harness({
      sessionState: (id) => Promise.resolve(id === "ses.a b/c" ? "gone" : "exists"),
    });
    try {
      seed(h.sidecars, SESSION, "the current session");
      for (const id of ["ses.a b/c", "ses_a_b_c"]) {
        seedDetached(h.sidecars, id, `said in ${id}`);
        ageAll(h.sidecars, id, new Date(0));
      }
      expect(await run(gcCommand, h, "/lossless-gc")).toContain("  ses.a b/c: ");
      const text = await run(gcCommand, h, "/lossless-gc --session ses.a b/c --apply");
      expect(text).toContain("no sidecar for session ses.a");
      expect(await applyGc(h)).toContain("removed 1 of 1");
      expect(existsSync(h.sidecars.pathFor("ses.a b/c"))).toBe(false);
      expect(existsSync(h.sidecars.pathFor("ses_a_b_c"))).toBe(true);
      const exported = readdirSync(h.dir).filter((name) => name.endsWith(".jsonl"));
      expect(exported.some((name) => name.includes("ses_a_b_c~"))).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc asks the host also about a sidecar without a message", async () => {
    const h = harness({ sessionState: () => Promise.resolve("exists") });
    try {
      seed(h.sidecars, SESSION, "the current session");
      new LcmStore(h.sidecars.pathFor("ses_empty")).close();
      ageAll(h.sidecars, "ses_empty", new Date(0));
      expect(await applyGc(h)).toContain("nothing eligible");
      expect(existsSync(h.sidecars.pathFor("ses_empty"))).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc keeps everything when the host does not answer, and does not wait for each one", async () => {
    let asked = 0;
    const h = harness({
      sessionState: () => {
        asked++;
        return new Promise(() => {});
      },
      sessionStateMs: 40,
    });
    try {
      seed(h.sidecars, SESSION, "the current session");
      for (const id of ["ses_1", "ses_2", "ses_3"]) {
        seedDetached(h.sidecars, id, "old");
        ageAll(h.sidecars, id, new Date(0));
      }
      const text = await run(gcCommand, h, "/lossless-gc --apply");
      expect(text).toContain("nothing eligible");
      for (const id of ["ses_1", "ses_2", "ses_3"]) {
        expect(text).toContain(`${id}: OpenCode did not answer`);
        expect(existsSync(h.sidecars.pathFor(id))).toBe(true);
      }
      expect(asked).toBe(1);
      const forced = await run(gcCommand, h, "/lossless-gc --session ses_1 --force --apply");
      expect(forced).toContain("OpenCode did not answer");
      expect(existsSync(h.sidecars.pathFor("ses_1"))).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc leaves no half export, and names the true reason for each sidecar it keeps", async () => {
    const h = harness({
      sessionState: (id) =>
        id === "ses_second" && existsSync(join(h.dir, "full"))
          ? Promise.reject(new Error("database or disk is full"))
          : Promise.resolve("gone"),
    });
    vi.useFakeTimers({ now: new Date("2026-12-30T12:00:00.000Z"), toFake: ["Date"] });
    try {
      seed(h.sidecars, SESSION, "the current session");
      const ids = ["ses_first", "ses_second", "ses_third"];
      for (const id of ids) {
        seedDetached(h.sidecars, id, `the session ${id}`);
        ageAll(h.sidecars, id, new Date(0));
      }
      // The export cannot get its name, and from then on nothing can be asked.
      const taken = join(h.dir, "lossless-export-gc-2026-12-30T12-00-00-000Z-ses_first.jsonl");
      mkdirSync(taken);
      const text = await applyGc(h);
      expect(text).toContain("removed 2 of 3");
      expect(text).toMatch(
        /Not deleted, because something went wrong:\n {2}ses_first: there is a file at/,
      );
      expect(readdirSync(h.dir).filter((name) => name.endsWith(".part"))).toEqual([]);
      expect(existsSync(h.sidecars.pathFor("ses_first"))).toBe(true);

      // The file is written and then cannot get its name.
      vi.setSystemTime(new Date("2026-12-30T13:00:00.000Z"));
      const part = join(h.dir, "lossless-export-gc-2026-12-30T13-00-00-000Z-ses_first.jsonl.part");
      writeFileSync(part, "somebody else's");
      const again = await applyGc(h);
      expect(again).toMatch(/something went wrong:\n {2}ses_first: EEXIST/);
      expect(readFileSync(part, "utf8")).toBe("somebody else's");
      expect(existsSync(h.sidecars.pathFor("ses_first"))).toBe(true);

      seedDetached(h.sidecars, "ses_second", "again");
      ageAll(h.sidecars, "ses_second", new Date(0));
      mkdirSync(join(h.dir, "full"));
      const kept = await applyGc(h);
      expect(kept).toContain("  ses_second: it could not be checked: database or disk is full");
      expect(existsSync(h.sidecars.pathFor("ses_second"))).toBe(true);
    } finally {
      vi.useRealTimers();
      h.sidecars.close();
    }
  });

  it("gc asks again before it deletes, because a session can come back", async () => {
    let asked = 0;
    const h = harness({ sessionState: () => Promise.resolve(asked++ < 2 ? "gone" : "exists") });
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_back", "back again");
      ageAll(h.sidecars, "ses_back", new Date(0));
      const text = await applyGc(h);
      expect(text).toContain("removed 0 of 1");
      expect(text).toContain("  ses_back: OpenCode still has this session");
      expect(existsSync(h.sidecars.pathFor("ses_back"))).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc exports each sidecar to a file that import takes", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      const texts = { ses_a: "the zebra plan", ses_b: "the giraffe plan" };
      for (const [id, text] of Object.entries(texts)) {
        seedDetached(h.sidecars, id, text);
        const store = new LcmStore(h.sidecars.pathFor(id));
        const [message] = store.allMessages();
        store.insertSummary({
          kind: "leaf",
          text: `about ${text}`,
          tokens: 3,
          depth: 0,
          firstEntryId: message!.entryId,
          lastEntryId: message!.entryId,
          messageIds: [message!.id],
        });
        store.close();
        ageAll(h.sidecars, id, new Date(0));
      }
      expect(await applyGc(h)).toContain("removed 2 of 2");
      for (const [id, text] of Object.entries(texts)) {
        const file = readdirSync(h.dir).find((name) => name.endsWith(`-${id}.jsonl`))!;
        expect(statSync(join(h.dir, file)).mode & 0o777).toBe(0o600);
        const target = `ses_restored_${id}`;
        await run(importCommand, h, `/lossless-import ${join(h.dir, file)}`, target);
        const restored = h.sidecars.for(target);
        expect(restored.allMessages().map((m) => m.text)).toEqual([text]);
        expect(restored.allSummaries().map((s) => s.text)).toEqual([`about ${text}`]);
      }
    } finally {
      h.sidecars.close();
    }
  });

  it("gc grace skips a recently active store and lists an old one", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_gc_old", "the old alpha");
      seedDetached(h.sidecars, "ses_gc_fresh", "the fresh beta");
      ageAll(h.sidecars, "ses_gc_old", new Date(0));
      ageAll(h.sidecars, "ses_gc_fresh", new Date(Date.now() - 30 * 60_000));

      const dry = await run(gcCommand, h, "/lossless-gc --older-than 0.01");
      expect(dry).toContain("ses_gc_old");
      expect(dry).toContain("Skipped 1 sidecar(s) active within the last 60 minute(s)");
      expect(dry).toContain("ses_gc_fresh");
      expect(existsSync(h.sidecars.pathFor("ses_gc_old"))).toBe(true);
      expect(existsSync(h.sidecars.pathFor("ses_gc_fresh"))).toBe(true);
      expect(
        h.records.some(
          (row) =>
            row.kind === "gc" &&
            row.action === "skipped" &&
            row.session === "ses_gc_fresh" &&
            row.reason === "recency-grace",
        ),
      ).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc refuses bare --older-than 0 without --session before any I/O", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_gc_old", "the old session");
      ageAll(h.sidecars, "ses_gc_old", new Date(0));
      for (const raw of ["0", "0d"]) {
        const text = await run(gcCommand, h, `/lossless-gc --older-than ${raw} --apply`);
        expect(text).toBe(
          "LCM gc: --older-than 0 needs --session <id>. Without --session it would match every other sidecar, including ones live in another process.",
        );
      }
      expect(existsSync(h.sidecars.pathFor("ses_gc_old"))).toBe(true);
      expect(readdirSync(h.dir).some((name) => name.startsWith("lossless-export-gc-"))).toBe(false);
      expect(h.records.length).toBe(0);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc --older-than 0 with --session targets only that id", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_gc_a", "the alpha transcript");
      seedDetached(h.sidecars, "ses_gc_b", "the beta transcript");
      ageAll(h.sidecars, "ses_gc_a", new Date(0));
      ageAll(h.sidecars, "ses_gc_b", new Date(0));

      const applied = await run(
        gcCommand,
        h,
        "/lossless-gc --older-than 0 --session ses_gc_a --apply",
      );
      expect(applied).toContain("removed 1 of 1");
      expect(existsSync(h.sidecars.pathFor("ses_gc_a"))).toBe(false);
      expect(existsSync(h.sidecars.pathFor("ses_gc_b"))).toBe(true);
      expect(gcExport(h.dir, "ses_gc_a")).toContain("the alpha transcript");
    } finally {
      h.sidecars.close();
    }
  });

  it("gc --session on a recently active store refuses without --force", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_gc_fresh", "the fresh session");

      const applied = await run(gcCommand, h, "/lossless-gc --session ses_gc_fresh --apply");
      expect(applied).toContain("LCM gc: session ses_gc_fresh was active");
      expect(applied).toContain("minute(s) ago");
      expect(applied).toContain("--force");
      const dry = await run(gcCommand, h, "/lossless-gc --session ses_gc_fresh");
      expect(dry).toContain("LCM gc: session ses_gc_fresh was active");
      expect(existsSync(h.sidecars.pathFor("ses_gc_fresh"))).toBe(true);
      expect(readdirSync(h.dir).some((name) => name.startsWith("lossless-export-gc-"))).toBe(false);
      expect(h.records.some((row) => row.kind === "gc" && row.action === "deleted")).toBe(false);
      expect(
        h.records.some(
          (row) =>
            row.kind === "gc" &&
            row.action === "skipped" &&
            row.session === "ses_gc_fresh" &&
            row.reason === "recency-grace",
        ),
      ).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc --session --force exports then deletes exactly that fresh store", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_gc_fresh", "the fresh force transcript");
      seedDetached(h.sidecars, "ses_gc_other", "the other transcript");
      ageAll(h.sidecars, "ses_gc_other", new Date(0));

      const applied = await run(
        gcCommand,
        h,
        "/lossless-gc --session ses_gc_fresh --force --apply",
      );
      expect(applied).toContain("removed 1 of 1");
      expect(applied).toContain("younger than 24 hour(s)");
      expect(applied).toContain("ses_gc_fresh");
      expect(existsSync(h.sidecars.pathFor("ses_gc_fresh"))).toBe(false);
      expect(existsSync(h.sidecars.pathFor("ses_gc_other"))).toBe(true);
      expect(gcExport(h.dir, "ses_gc_fresh")).toContain("the fresh force transcript");
      expect(
        h.records.some(
          (row) => row.kind === "gc" && row.action === "deleted" && row.session === "ses_gc_fresh",
        ),
      ).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc --force without --session is refused", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_gc_old", "the old session");
      ageAll(h.sidecars, "ses_gc_old", new Date(0));

      const text = await run(gcCommand, h, "/lossless-gc --force --apply");
      expect(text).toBe("LCM gc: --force needs --session <id>.");
      expect(existsSync(h.sidecars.pathFor("ses_gc_old"))).toBe(true);
      expect(h.records.length).toBe(0);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc warns about candidates younger than 24 hours and omits the warning for older ones", async () => {
    const young = harness();
    try {
      seed(young.sidecars, SESSION, "the current session");
      seedDetached(young.sidecars, "ses_gc_young", "the young transcript");
      seedDetached(young.sidecars, "ses_gc_old", "the old transcript");
      ageAll(young.sidecars, "ses_gc_young", new Date(Date.now() - 5 * 3_600_000));
      ageAll(young.sidecars, "ses_gc_old", new Date(0));

      const dry = await run(gcCommand, young, "/lossless-gc --older-than 0.01");
      expect(dry).toContain("younger than 24 hour(s)");
      expect(dry).toContain("ses_gc_young");
    } finally {
      young.sidecars.close();
    }
    const oldOnly = harness();
    try {
      seed(oldOnly.sidecars, SESSION, "the current session");
      seedDetached(oldOnly.sidecars, "ses_gc_old", "the old transcript");
      ageAll(oldOnly.sidecars, "ses_gc_old", new Date(0));

      const dry = await run(gcCommand, oldOnly, "/lossless-gc --older-than 30");
      expect(dry).not.toContain("younger than 24 hour(s)");
    } finally {
      oldOnly.sidecars.close();
    }
  });

  it("gc skips future mtimes in sweeps and lists them as 0.0 days with --force", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_gc_fut", "the future transcript");
      ageAll(h.sidecars, "ses_gc_fut", new Date(Date.now() + 3_600_000));

      const dry = await run(gcCommand, h, "/lossless-gc --older-than 30");
      expect(dry).toContain("nothing eligible");
      expect(dry).toContain("Skipped 1 sidecar(s) active within the last 60 minute(s)");
      expect(dry).toContain("ses_gc_fut");
      expect(existsSync(h.sidecars.pathFor("ses_gc_fut"))).toBe(true);
      expect(
        h.records.some(
          (row) =>
            row.kind === "gc" &&
            row.action === "skipped" &&
            row.session === "ses_gc_fut" &&
            row.reason === "recency-grace",
        ),
      ).toBe(true);

      const forced = await run(gcCommand, h, "/lossless-gc --session ses_gc_fut --force");
      expect(forced).toContain("ses_gc_fut");
      expect(forced).toContain("0.0 day(s) old");
      expect(forced).toContain("younger than 24 hour(s)");
      expect(existsSync(h.sidecars.pathFor("ses_gc_fut"))).toBe(true);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc grace uses the newest of sqlite, wal, and shm", async () => {
    const h = harness();
    try {
      seed(h.sidecars, SESSION, "the current session");
      seedDetached(h.sidecars, "ses_gc_old", "the old alpha");
      seedDetached(h.sidecars, "ses_gc_wal", "the wal transcript");
      ageAll(h.sidecars, "ses_gc_old", new Date(0));
      ageAll(h.sidecars, "ses_gc_wal", new Date(0));
      writeFileSync(`${h.sidecars.pathFor("ses_gc_wal")}-wal`, "fresh wal bytes");

      const dry = await run(gcCommand, h, "/lossless-gc --older-than 30");
      expect(dry).toContain("ses_gc_old");
      expect(dry).toContain("Skipped 1 sidecar(s) active within the last 60 minute(s)");
      expect(dry).toContain("ses_gc_wal");
      expect(
        h.records.some(
          (row) =>
            row.kind === "gc" &&
            row.action === "skipped" &&
            row.session === "ses_gc_wal" &&
            row.reason === "recency-grace",
        ),
      ).toBe(true);

      const applied = await applyGc(h, " --older-than 30");
      expect(applied).toContain("removed 1 of 1");
      expect(existsSync(h.sidecars.pathFor("ses_gc_wal"))).toBe(true);
      expect(existsSync(h.sidecars.pathFor("ses_gc_old"))).toBe(false);
    } finally {
      h.sidecars.close();
    }
  });

  it("gc docs state the grace, the refusal, and the force rule", async () => {
    const { readFileSync: read } = await import("node:fs");
    const { join: joinPath } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const doc = read(
      joinPath(
        fileURLToPath(new URL(".", import.meta.url)),
        "../../../apps/docs/content/_snippets/reference/command/opencode.mdx",
      ),
      "utf8",
    );
    expect(doc).toContain(
      "It only excludes sidecars open in this process, so against the shared global directory",
    );
    expect(doc).toContain("60 minutes");
    expect(doc).toContain("--older-than 0");
    expect(doc).toContain("--force");
    expect(doc).toContain("24 hours");
    expect(doc).toContain("Revisit these guards");
  });
});
