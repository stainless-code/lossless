import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ingestEntries,
  LcmStore,
  SESSION_HITS_LIMIT,
  SESSION_SCAN_LIMIT,
  SESSION_SEARCH_DEADLINE_MS,
} from "lossless-core";
import { describe, expect, it } from "vite-plus/test";

import {
  CROSS_SESSION_PER_STORE_HITS,
  searchPastSessions as searchPastSessionsOf,
  type SessionProject,
  sessionsOfProject,
} from "../src/cross-session.ts";
import type { ToolExecuteContext } from "../src/host.ts";
import { Sidecars } from "../src/sidecars.ts";
import { expandAnswer, grepAnswer, searchAnswer } from "../src/tools.ts";

/** A search gives up after a time, and on a busy machine these tests met that limit. So
 * time stands still here, unless a test brings its own clock. The calls through the
 * tools below keep the real one. */
const searchPastSessions: typeof searchPastSessionsOf = (deps, ...rest) =>
  searchPastSessionsOf({ now: () => 0, ...deps }, ...rest);

const CURRENT = "ses_current";
const PAST = "ses_past";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "opencode-lossless-cross-"));
}

function seed(dir: string, sessionID: string, texts: readonly string[]): void {
  const store = new LcmStore(join(dir, `${sessionID}.sqlite`));
  try {
    ingestEntries(
      store,
      texts.map((text, index) => ({
        entryId: `${sessionID}:prompt:msg_${index + 1}`,
        role: "user" as const,
        text,
        timestamp: index + 1,
      })),
    );
  } finally {
    store.close();
  }
}

function identity(text: string): string {
  return text;
}

function deps(dir: string) {
  const sidecars = new Sidecars(dir);
  return {
    sidecars,
    recall: {
      store: () => undefined,
      redact: identity,
      pastSessions: { list: (excludeSessionId?: string) => sidecars.list(excludeSessionId) },
    },
  };
}

function contextOf(sessionID: string): ToolExecuteContext {
  return { sessionID };
}

describe("cross-session recall", () => {
  it("gives what the indexes have, then what only the text has", () => {
    const dir = tempDir();
    seed(dir, "ses_a", ["the tokenRefreshGuard failed", "请把令牌保存在钥匙串里"]);
    seed(dir, "ses_b", ["a token"]);
    const { sidecars } = deps(dir);
    const past = { list: () => sidecars.list() };
    const search = (query: string, now?: () => number) =>
      searchPastSessions({ past, redact: identity }, undefined, query, now ? { now } : {});
    expect(search("token")).toMatchObject({ hits: 2, scanned: 2 });
    expect(search("token").text).toMatch(
      /\[lcm:session ses_b\].*\nIn the text itself, also inside longer words:\n\[lcm:session ses_a\]/,
    );
    expect(search("failed").text).not.toContain("In the text itself");
    for (const query of ["钥匙串", "refreshguard"]) {
      const found = search(query);
      expect(found).toMatchObject({ hits: 1, scanned: 2 });
      expect(found.text).toContain("In the text itself");
      expect(found.text).toContain("[lcm:session ses_a] [ses_a:prompt:");
    }
    // Two looks at the index and one at the text, then the time is over.
    let clock = 0;
    const cut = search("absent", () => (clock += 400));
    expect(cut).toMatchObject({ scanned: 2, textStopped: "deadline", readInFull: 0 });
    expect(cut).not.toHaveProperty("stopped");
    expect(cut.text).toContain("The text itself was read in 0 of 2 session(s)");
    expect(search("absent")).not.toHaveProperty("textStopped");
    // The same when it ends inside the last session.
    clock = 0;
    const last = { list: () => sidecars.list().filter((ref) => ref.id === "ses_a") };
    const within = { past: last, redact: identity, now: () => (clock += 400) };
    expect(searchPastSessions(within, undefined, "absent").textStopped).toBe("deadline");
    // What is wrong with the question itself is said, not taken for no match.
    const wrong = { dateStart: -1 };
    const refused = searchPastSessions({ past, redact: identity }, undefined, "token", wrong);
    expect(refused).toMatchObject({ hits: 0, scanned: 0 });
    expect(refused.text).toContain("must be a non-negative timestamp");
    expect(refused.text).not.toMatch(/No matches|not searched/);
    // One session gets its share once, not once for each place.
    seed(dir, "ses_many", [
      ...Array.from({ length: 6 }, () => "one zebra"),
      ...Array.from({ length: 9 }, () => "two zebras"),
    ]);
    expect(search("zebra")).toMatchObject({ hits: CROSS_SESSION_PER_STORE_HITS, sessions: 1 });
  });

  it("reads the text of all sessions only when the index has no more than earlier searches", () => {
    const dir = tempDir();
    seed(dir, "ses_plain", ["hello"]);
    seed(dir, "ses_place", ["class tokenRefreshGuard"]);
    const add = (sessionID: string, role: "user" | "toolResult", text: string) => {
      const store = new LcmStore(join(dir, `${sessionID}.sqlite`));
      store.insertMessage({ entryId: "x", role, text, tokens: 1, timestamp: 1 });
      store.close();
    };
    add("ses_search", "toolResult", 'tool lcm_expand_query {"prompt":"RefreshGuard"}\nnot there');
    add("ses_question", "user", "where is RefreshGuard?");
    const at = (id: string, file = id) => ({ id, path: join(dir, `${file}.sqlite`) });
    const listOf = (newest: string) => [
      at(newest),
      ...Array.from({ length: 22 }, (_, i) => at(`ses_${i}`, "ses_plain")),
      at("ses_place"),
    ];
    const search = (newest: string, query = "RefreshGuard") =>
      searchPastSessions(
        { past: { list: () => listOf(newest) }, redact: identity },
        undefined,
        query,
      );
    const all = search("ses_search");
    expect(all).toMatchObject({ hits: 2, sessions: 2, scanned: 24, readInFull: 24 });
    expect(all.text).not.toContain("by index only");
    const newest = search("ses_question");
    expect(newest).toMatchObject({ hits: 1, scanned: 24, readInFull: 20, textStopped: "enough" });
    expect(newest.text).toContain("The text itself was read in 20 of 24 session(s)");
    expect(newest.text).toContain("a piece of each word that is not a word by itself");
    expect(search("ses_question", "efreshGuard")).toMatchObject({ hits: 2, readInFull: 24 });
    const words = search("ses_question", "RefreshGuard NOT absent");
    expect(words).toMatchObject({ hits: 1, readInFull: 0 });
  });

  describe("in the scope of this project", () => {
    const projects: Record<string, SessionProject | undefined> = {
      [CURRENT]: { id: "p1", directory: "/work/app" },
      ses_same: { id: "p1", directory: "/work/app/sub" },
      ses_folder: { id: "older", directory: "/work/app" },
      ses_other: { id: "p2", directory: "/work/client" },
      ses_empty: {},
    };
    const scoped = (
      projectOf = (id: string) =>
        id === "ses_gone"
          ? Promise.reject(new Error("no such session"))
          : Promise.resolve(projects[id]),
    ) => {
      const dir = tempDir();
      for (const id of ["ses_same", "ses_folder", "ses_other", "ses_empty", "ses_gone"]) {
        seed(dir, id, [`the walrus of ${id}`]);
      }
      const { recall, sidecars } = deps(dir);
      const pastSessions = { ...recall.pastSessions, projectOf };
      return {
        ask: (scope: string) =>
          searchAnswer({ ...recall, pastSessions }, contextOf(CURRENT), { query: "walrus", scope }),
        sidecars,
      };
    };
    const found = (text: string) =>
      [...text.matchAll(/^\[lcm:session (\w+)\]/gm)].map((m) => m[1]!).sort();

    it("finds only sessions of the same repository or folder, and counts the unknown ones", async () => {
      const { ask, sidecars } = scoped();
      const text = await ask("sessions");
      expect(found(text)).toEqual(["ses_folder", "ses_same"]);
      expect(text).not.toContain("ses_other");
      expect(text).toContain(
        "2 sessions of an unknown project were not searched; scope all_sessions includes them.",
      );
      const all = await ask("all_sessions");
      expect(found(all)).toHaveLength(5);
      expect(all).not.toContain("unknown project");
      sidecars.close();
    });

    it("searches nothing when the project of this session is not known", async () => {
      const { ask, sidecars } = scoped(() => Promise.resolve(undefined));
      const text = await ask("sessions");
      expect(text).toContain("does not tell the project of this session");
      expect(text).not.toContain("walrus");
      sidecars.close();
    });

    it("does not wait for a host that does not answer", async () => {
      const past = {
        list: () => [{ id: "ses_same", path: "x" }],
        projectOf: (id: string) =>
          id === CURRENT ? Promise.resolve(projects[id]) : new Promise<undefined>(() => {}),
      };
      expect(await sessionsOfProject(past, CURRENT, 20)).toEqual({ refs: [], unknown: 1 });
    });
  });

  it("finds undone messages of a past session only when asked for them", () => {
    const dir = tempDir();
    seed(dir, PAST, ["the ORCHID plan", "another plan"]);
    const store = new LcmStore(join(dir, `${PAST}.sqlite`));
    store.setRemoved([`${PAST}:prompt:msg_1`], 1);
    store.close();
    const { sidecars, recall } = deps(dir);
    const ask = (more: object) =>
      grepAnswer(recall, contextOf(CURRENT), { query: "ORCHID", scope: "all_sessions", ...more });
    expect(ask({})).toContain("No matches in 1 past session(s)");
    expect(ask({ include_removed: true })).toMatch(/\[removed\] the ORCHID plan/);
    sidecars.close();
  });

  it("labels a hit from another sidecar and never reads the calling session", () => {
    const dir = tempDir();
    seed(dir, CURRENT, ["the passphrase is MARIGOLD-4421"]);
    seed(dir, PAST, ["the passphrase is ORCHID-7319"]);
    const { sidecars, recall } = deps(dir);
    try {
      const found = grepAnswer(recall, contextOf(CURRENT), {
        query: "ORCHID",
        scope: "all_sessions",
      });
      expect(found).toContain("ORCHID-7319");
      expect(found).toContain(`[lcm:session ${PAST}]`);
      expect(found).toContain("lcm_expand({session, entry_id})");

      // The calling session is excluded by sidecar path, so its own token is
      // reachable only through the default scope, where this deps has no store.
      const own = grepAnswer(recall, contextOf(CURRENT), {
        query: "MARIGOLD",
        scope: "all_sessions",
      });
      expect(own).not.toContain("MARIGOLD-4421");
      expect(own).toContain("No matches");
    } finally {
      sidecars.close();
    }
  });

  it("reads a past entry through lcm_expand and refuses a missing session or entry", () => {
    const dir = tempDir();
    seed(dir, PAST, ["the passphrase is ORCHID-7319"]);
    const { sidecars, recall } = deps(dir);
    try {
      const entryId = `${PAST}:prompt:msg_1`;
      const read = expandAnswer(recall, contextOf(CURRENT), {
        session: PAST,
        entry_id: entryId,
      });
      expect(read).toContain(`[lcm:session ${PAST}]`);
      expect(read).toContain("past session's history");
      expect(read).toContain("ORCHID-7319");

      const ghost = expandAnswer(recall, contextOf(CURRENT), {
        session: "ses_ghost",
        entry_id: "ses_ghost:prompt:msg_1",
      });
      expect(ghost).toContain("no stored session with id ses_ghost");
      expect(existsSync(join(dir, "ses_ghost.sqlite"))).toBe(false);

      const missing = expandAnswer(recall, contextOf(CURRENT), {
        session: PAST,
        entry_id: `${PAST}:prompt:msg_404`,
      });
      expect(missing).toContain("No stored message with entry id");
      expect(missing).not.toContain("ORCHID-7319");

      const empty = expandAnswer(recall, contextOf(CURRENT), {
        session: "   ",
        entry_id: entryId,
      });
      expect(empty).toContain("session must be a non-empty session id");
    } finally {
      sidecars.close();
    }
  });

  it("skips a store it cannot open and counts it", () => {
    const dir = tempDir();
    seed(dir, PAST, ["the passphrase is ORCHID-7319"]);
    writeFileSync(join(dir, "ses_broken.sqlite"), "this is not a database");
    const { sidecars, recall } = deps(dir);
    try {
      const found = grepAnswer(recall, contextOf(CURRENT), {
        query: "ORCHID",
        scope: "all_sessions",
      });
      expect(found).toContain("ORCHID-7319");
      expect(found).toContain("skipped 1 unreadable");
    } finally {
      sidecars.close();
    }
  });

  it("does not say that a session was read in full when it has more matches", () => {
    const dir = tempDir();
    seed(dir, PAST, Array(15).fill("class tokenRefreshGuard"));
    const { sidecars, recall } = deps(dir);
    try {
      const past = { past: recall.pastSessions, redact: identity };
      const cut = searchPastSessions(past, CURRENT, "RefreshGuard");
      expect(cut).toMatchObject({ hits: 10, readInFull: 0, readInPart: 1 });
      expect(cut.text).toContain("1 session(s) can have more matches in the text");
    } finally {
      sidecars.close();
    }
  });

  it("stops at the wall-clock deadline", () => {
    const dir = tempDir();
    seed(dir, PAST, ["walrus sighted"]);
    const { sidecars, recall } = deps(dir);
    try {
      let calls = 0;
      const result = searchPastSessions(
        {
          past: recall.pastSessions,
          redact: identity,
          now: () => (calls++ === 0 ? 0 : SESSION_SEARCH_DEADLINE_MS + 1),
        },
        CURRENT,
        "walrus",
      );
      expect(result.stopped).toEqual({ by: "deadline", notReached: 1 });
      expect(result.text).toContain("The time was over; 1 older session was not searched.");
    } finally {
      sidecars.close();
    }
  });

  it("searches the newest sessions up to the limit, and names what is left", () => {
    const list = Array.from({ length: SESSION_SCAN_LIMIT + 2 }, (_, index) => ({
      id: `ses_${index}`,
      path: join(tmpdir(), "no-such-folder", `${index}.sqlite`),
    }));
    const dir = tempDir();
    seed(dir, "ses_last", ["walrus sighted"]);
    list[SESSION_SCAN_LIMIT - 1] = { id: "ses_last", path: join(dir, "ses_last.sqlite") };
    const result = searchPastSessions(
      { past: { list: () => list }, redact: identity, now: () => 0 },
      CURRENT,
      "walrus",
    );
    expect(result.hits).toBe(1);
    expect(result.stopped).toEqual({ by: "sessions", notReached: 2 });
    expect(result.text).toContain(
      `This covers the newest ${SESSION_SCAN_LIMIT} sessions; 2 older sessions were not searched.`,
    );
  });

  it("stops at the limit of hits", () => {
    const hitsDir = tempDir();
    for (let index = 0; index < 5; index++) {
      seed(
        hitsDir,
        `ses_hits_${index}`,
        Array.from({ length: 12 }, () => "narwhal sighted"),
      );
    }
    const chatty = new Sidecars(hitsDir);
    try {
      const hitCapped = searchPastSessions(
        {
          past: { list: (exclude?: string) => chatty.list(exclude) },
          redact: identity,
          now: () => 0,
        },
        CURRENT,
        "narwhal",
      );
      expect(hitCapped.hits).toBe(SESSION_HITS_LIMIT);
      expect(hitCapped.stopped).toEqual({ by: "hits", notReached: 1 });
      expect(hitCapped.text).toContain("Stopped at the limit of matches; 1 older session was not");
    } finally {
      chatty.close();
    }
  });

  it("does not modify a past store", () => {
    const dir = tempDir();
    seed(dir, PAST, ["the passphrase is ORCHID-7319"]);
    const path = join(dir, `${PAST}.sqlite`);
    const before = {
      bytes: readFileSync(path),
      mtimeMs: statSync(path).mtimeMs,
    };
    const { sidecars, recall } = deps(dir);
    try {
      expect(
        grepAnswer(recall, contextOf(CURRENT), { query: "ORCHID", scope: "all_sessions" }),
      ).toContain("ORCHID-7319");
      expect(
        expandAnswer(recall, contextOf(CURRENT), {
          session: PAST,
          entry_id: `${PAST}:prompt:msg_1`,
        }),
      ).toContain("ORCHID-7319");
    } finally {
      sidecars.close();
    }
    expect(readFileSync(path).equals(before.bytes)).toBe(true);
    expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
    expect(existsSync(join(dir, `${CURRENT}.sqlite`))).toBe(false);
  });
});
