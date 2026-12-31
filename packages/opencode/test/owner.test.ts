import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { dbFootprint, LcmStore } from "lossless-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createOwnership, databaseFile } from "../src/owner.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { fakeHost } from "./support/opencode-fake.ts";

/** One OpenCode database: its sessions, and what it keeps for the plugin. */
interface Database {
  /** It cannot answer. */
  down?: boolean;
  readonly sessions: Set<string>;
  readonly kept: Map<string, unknown>;
}
const emptyDatabase = (): Database => ({ sessions: new Set(), kept: new Map() });
const copyOf = (db: Database): Database => ({
  sessions: new Set(db.sessions),
  kept: new Map(db.kept),
});

let home: string;
let folder: string;
let stores: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "opencode-lossless-owner-"));
  folder = join(home, "opencode");
  stores = join(home, "stores");
  mkdirSync(folder);
  vi.stubEnv("XDG_DATA_HOME", home);
  vi.stubEnv("OPENCODE_DB", undefined);
  vi.stubEnv("OPENCODE_DISABLE_CHANNEL_DB", undefined);
  writeFileSync(join(folder, "opencode.db"), "the first");
});
afterEach(() => vi.unstubAllEnvs());

type Storage = "works" | "missing" | "fails" | "forgets";

/** A server on one database. `use` works in a session, `gc` runs the command. */
async function serve(db: Database, storage: Storage = "works") {
  const host = fakeHost(
    { sidecarDir: stores, assembly: false },
    {
      session: {
        get: ({ sessionID }) =>
          db.sessions.has(sessionID)
            ? Promise.resolve({ id: sessionID })
            : Promise.reject(
                Object.assign(new Error("x"), {
                  name: db.down ? "ServiceUnavailableError" : "SessionNotFoundError",
                }),
              ),
      },
      ...(storage === "missing"
        ? {}
        : {
            storage: {
              get: (key) =>
                storage === "fails"
                  ? Promise.reject(new Error("the disk is full"))
                  : Promise.resolve(db.kept.get(key)),
              set: (key, value) => {
                if (storage !== "forgets") db.kept.set(key, value);
                return Promise.resolve();
              },
            },
          }),
    },
  );
  const cleanup = await setupOpencodeLossless(host.ctx, host.options);
  return {
    async use(sessionID: string) {
      db.sessions.add(sessionID);
      host.sessionHooks.prompt?.({ sessionID, messageID: "m", prompt: { text: "hello" } });
      await new Promise((done) => setTimeout(done, 5));
    },
    async gc(args = "--apply"): Promise<string> {
      const gc = host.commands.find((command) => command.name === "lossless-gc")!;
      // `--apply` takes only what a list has shown before.
      const looks = args === "--apply" ? ["", args] : [args];
      for (const text of looks) {
        await gc.execute({ sessionID: "ses_now", prompt: { text } } as never);
      }
      return (host.prompts.at(-1) as { text: string }).text;
    },
    stop: cleanup,
  };
}

/** Use a session once, then leave its sidecar alone for years. */
async function usedOnce(db: Database, sessionID: string, storage?: Storage) {
  const server = await serve(db, storage);
  await server.use(sessionID);
  await server.stop();
  age(sessionID);
}
function age(sessionID: string): void {
  for (const name of readdirSync(stores)) {
    if (name.startsWith(sessionID)) utimesSync(join(stores, name), new Date(0), new Date(0));
  }
}
const has = (sessionID: string): boolean => existsSync(join(stores, `${sessionID}.sqlite`));

/** What gc of this database does to a sidecar. */
async function gcOf(db: Database, args?: string): Promise<string> {
  const server = await serve(db);
  const text = await server.gc(args);
  await server.stop();
  return text;
}
const UNCLEAR = "ses_a: it does not carry the mark of this OpenCode database";

describe("gc with several databases", () => {
  it("deletes the sidecar of a session its own database had, and only that", async () => {
    const db = emptyDatabase();
    await usedOnce(db, "ses_a");
    await usedOnce(db, "ses_b");
    // A later server on the same database is the same owner.
    await usedOnce(db, "ses_a");
    db.sessions.delete("ses_a");
    db.down = true;
    expect(await gcOf(db)).toContain("ses_a: OpenCode could not say");
    db.down = false;
    expect(await gcOf(db)).toContain("removed 1 of 1");
    expect([has("ses_a"), has("ses_b")]).toEqual([false, true]);
  });

  it("deletes after a dry run, also where SQLite keeps the files beside a sidecar", async () => {
    const db = emptyDatabase();
    await usedOnce(db, "ses_a");
    db.sessions.clear();
    // Some builds do, and touch them whenever somebody looks.
    const path = join(stores, "ses_a.sqlite");
    const touch = () => {
      writeFileSync(`${path}-wal`, "");
      writeFileSync(`${path}-shm`, "an index of the log");
    };
    touch();
    expect(await gcOf(db, "")).toContain("1 sidecar(s) removable");
    touch();
    expect(await gcOf(db)).toContain("removed 1 of 1");
    expect(readdirSync(stores).filter((name) => name.startsWith("ses_a"))).toEqual([]);
  });

  it("does not make a sidecar look used by asking whose it is", async () => {
    const path = join(stores, "ses_a.sqlite");
    mkdirSync(stores);
    const open = new LcmStore(path);
    open.addOwner("somebody");
    const [data, log] = [readFileSync(path), readFileSync(`${path}-wal`)];
    open.close();
    writeFileSync(path, data);
    writeFileSync(`${path}-wal`, log);
    age("ses_a");
    const ownership = createOwnership({
      sidecars: { pathFor: () => path } as never,
      storage: { get: () => Promise.resolve("x"), set: () => Promise.resolve() },
      channel: undefined,
    });
    expect(await ownership.owns("ses_a")).toBe(false);
    expect(dbFootprint(path)?.modifiedAt).toBe(0);
  });

  it("deletes after a dry run, also when a crash left the log behind", async () => {
    const db = emptyDatabase();
    await usedOnce(db, "ses_a");
    const path = join(stores, "ses_a.sqlite");
    const open = new LcmStore(path);
    open.insertMessage({ entryId: "x", role: "user", text: "x", tokens: 1, timestamp: 1 });
    const [data, log] = [readFileSync(path), readFileSync(`${path}-wal`)];
    open.close();
    writeFileSync(path, data);
    writeFileSync(`${path}-wal`, log);
    age("ses_a");
    db.sessions.clear();
    expect(await gcOf(db, "")).toContain("1 sidecar(s) removable");
    expect(await gcOf(db)).toContain("removed 1 of 1");
  });

  it("keeps the sidecar of another database in the same folder", async () => {
    await usedOnce(emptyDatabase(), "ses_a");
    writeFileSync(join(folder, "other.db"), "the second");
    vi.stubEnv("OPENCODE_DB", "other.db");
    const other = emptyDatabase();
    await usedOnce(other, "ses_b");
    const dry = await gcOf(other, "");
    expect(dry).toContain(UNCLEAR);
    expect(dry).toContain("--session <id> --force --apply");
    await gcOf(other);
    expect(has("ses_a")).toBe(true);
    expect(await gcOf(other, "--session ses_a --force --apply")).toContain("removed 1 of 1");
    expect(has("ses_a")).toBe(false);
  });

  it("keeps a sidecar without a mark, and marks it when its session is used", async () => {
    const db = emptyDatabase();
    await usedOnce(db, "ses_a", "missing");
    await usedOnce(db, "ses_b", "fails");
    await usedOnce(db, "ses_c", "forgets");
    db.sessions.clear();
    expect(await gcOf(db)).toContain(UNCLEAR);
    expect([has("ses_a"), has("ses_b"), has("ses_c")]).toEqual([true, true, true]);
    await usedOnce(db, "ses_a");
    db.sessions.clear();
    expect(await gcOf(db)).toContain("removed 1 of 1");
    expect([has("ses_a"), has("ses_b")]).toEqual([false, true]);
  });

  it("keeps a sidecar without a mark, although the database knows the session", async () => {
    const db = emptyDatabase();
    await usedOnce(db, "ses_a");
    const raw = new DatabaseSync(join(stores, "ses_a.sqlite"));
    raw.exec("DELETE FROM owner");
    raw.close();
    age("ses_a");
    db.sessions.clear();
    expect(await gcOf(db)).toContain(UNCLEAR);
    expect(has("ses_a")).toBe(true);
  });

  it("keeps a sidecar when the database was moved, renamed, copied or replaced", async () => {
    const db = emptyDatabase();
    await usedOnce(db, "ses_a");
    db.sessions.delete("ses_a");
    const first = join(folder, "opencode.db");
    const second = join(folder, "renamed.db");
    renameSync(first, second);
    expect(await gcOf(db), "no database at the place").toContain(UNCLEAR);
    vi.stubEnv("OPENCODE_DB", "renamed.db");
    expect(await gcOf(db), "renamed").toContain(UNCLEAR);
    vi.stubEnv("OPENCODE_DB", undefined);
    copyFileSync(second, first);
    expect(await gcOf(copyOf(db)), "a copy in its place").toContain(UNCLEAR);
    expect(has("ses_a")).toBe(true);
  });

  it("keeps a sidecar that is newer than the backup put back", async () => {
    const db = emptyDatabase();
    const backup = copyOf(db);
    await usedOnce(db, "ses_a");
    // The same file with older content.
    expect(await gcOf(backup)).toContain(UNCLEAR);
    expect(has("ses_a")).toBe(true);
  });

  it("keeps a sidecar that two databases have worked with", async () => {
    const db = emptyDatabase();
    await usedOnce(db, "ses_a");
    writeFileSync(join(folder, "other.db"), "the second");
    vi.stubEnv("OPENCODE_DB", "other.db");
    const other = emptyDatabase();
    await usedOnce(other, "ses_a");
    other.sessions.clear();
    expect(await gcOf(other)).toContain(UNCLEAR);
    expect(has("ses_a")).toBe(true);
    const store = new LcmStore(join(stores, "ses_a.sqlite"), { queryOnly: true });
    expect(store.owners()).toHaveLength(2);
    store.close();
  });

  it("keeps a sidecar when another database was written into the same file", async () => {
    await usedOnce(emptyDatabase(), "ses_a");
    const other = emptyDatabase();
    await usedOnce(other, "ses_a");
    other.sessions.clear();
    expect(await gcOf(other)).toContain(UNCLEAR);
    expect(has("ses_a")).toBe(true);
  });

  it("keeps the sidecar of a living session whose id the file name cannot hold", async () => {
    const db = emptyDatabase();
    for (const id of ["ses_a.b", "ses_c:d", "ses_e f"]) await usedOnce(db, id);
    age("ses_");
    expect(readdirSync(stores).filter((name) => name.endsWith(".sqlite"))).toHaveLength(3);
    expect(await gcOf(db)).toContain("nothing eligible");
    expect(readdirSync(stores).filter((name) => name.endsWith(".sqlite"))).toHaveLength(3);
  });

  it("knows the file by the release channel, like OpenCode", () => {
    writeFileSync(join(folder, "opencode-my-build.db"), "");
    const nameOf = (channel?: string) => databaseFile(channel)?.split("\n")[0]?.split("/").at(-1);
    expect(["latest", "beta", undefined].map(nameOf)).toEqual(Array(3).fill("opencode.db"));
    expect(nameOf("my/build")).toBe("opencode-my-build.db");
    expect(nameOf("nothing")).toBeUndefined();
    vi.stubEnv("OPENCODE_DISABLE_CHANNEL_DB", "1");
    expect(nameOf("my/build")).toBe("opencode.db");
    vi.stubEnv("OPENCODE_DB", ":memory:");
    expect(nameOf("latest")).toBeUndefined();
  });

  it("says once when a sidecar cannot be marked, with the reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const server = await serve(emptyDatabase(), "fails");
      await server.use("ses_a");
      await server.use("ses_a");
      await server.use("ses_b");
      await server.stop();
      const said = warn.mock.calls.map(([text]) => String(text)).filter((t) => /marked/.test(t));
      expect(said).toEqual([
        "LCM: sidecars cannot be marked, so /lossless-gc will keep them: the disk is full",
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
