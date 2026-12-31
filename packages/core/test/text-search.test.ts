import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  formatSessionHits,
  grepView as grepViewOf,
  LcmStore,
  redactSecrets,
  searchSessions as searchSessionsOf,
  type SessionRef,
} from "../src/index.ts";
import { wordsOf } from "../src/text-search.ts";

type SessionRow = ["user" | "assistant" | "toolResult", string];

const same = (text: string): string => text;

/** A search gives up after a second, and on a busy machine these tests met that limit.
 * So time stands still here, unless a test brings its own clock. */
const grepView: typeof grepViewOf = (store, redact, params) =>
  grepViewOf(store, redact, { now: () => 0, ...params });
const searchSessions: typeof searchSessionsOf = (refs, query, opts) =>
  searchSessionsOf(refs, query, { now: () => 0, ...opts });

function storeOf(texts: readonly string[], path = ":memory:"): LcmStore {
  const store = new LcmStore(path);
  texts.forEach((text, i) =>
    store.insertMessage({ entryId: `e${i}`, role: "user", text, tokens: 1, timestamp: i }),
  );
  return store;
}

const idsIn = (text: string): string[] => [...text.matchAll(/^\[(e\d+)\]/gm)].map((m) => m[1]!);

const TEXTS = [
  "请把访问令牌保存在钥匙串里", // Chinese
  "トークンをキーチェーンに保存してください", // Japanese
  "액세스토큰을키체인에저장하세요", // Korean, written without spaces
  "บันทึกโทเค็นไว้ในพวงกุญแจ", // Thai
  "the tokenRefreshGuard failed",
  "nothing of interest",
];

const SPELLINGS = [
  ["ΟΔΟΣ", "ΟΔΟΣΤΡΩΜΑ"],
  ["οδος", "ΟΔΟΣΤΡΩΜΑ"],
  ["istanbul", "İstanbulda"],
  ["strasse", "Hauptstraße"],
  ["STRAßE", "hauptstrasse"],
  ["resume", "monrésumé"],
  ["résumé", "monresume"],
  ["résumé", "monrésumé".normalize("NFD")],
  ["バッグ", "ハンドバッグ".normalize("NFD")],
] as const;

describe("a query that the index does not find", () => {
  it.each([
    ["钥匙串", ["e0"]],
    ["令牌", ["e0"]],
    ["保存", ["e1", "e0"]],
    ["キーチェーン", ["e1"]],
    ["키체인", ["e2"]],
    ["พวงกุญแจ", ["e3"]],
    ["RefreshGuard", ["e4"]],
    ["refreshguard", ["e4"]],
    ["令牌 钥匙串", ["e0"]],
    ["令牌 AND キーチェーン", []],
    ["令牌 OR キーチェーン", ["e1", "e0"]],
    ["RefreshGu*", ["e4"]],
    ['"Guard fail"', ["e4"]],
  ])("is looked up in the text: %s", (query, ids) => {
    const store = storeOf(TEXTS);
    const view = grepView(store, same, { query });
    expect(idsIn(view.text)).toEqual(ids);
    expect(view.text).toContain(ids.length > 0 ? "in the text itself" : "No matches");
    store.close();
  });

  it.each(SPELLINGS)("is the same word in another spelling: %s in %s", (query, text) => {
    const store = storeOf([text, "nothing"]);
    expect(idsIn(grepView(store, same, { query }).text)).toEqual(["e0"]);
    store.close();
  });

  it("takes no letter for simple that has several spellings", async () => {
    const { fold } = await import("../src/text-search.ts");
    const wrong: string[] = [];
    for (let code = 0; code < 0x10000; code++) {
      if (code >= 0xd800 && code < 0xe000) continue;
      const letter = String.fromCodePoint(code);
      // The accent forces the thorough way, and is gone afterwards.
      if (`${fold(letter)} e` !== fold(`${letter} é`)) wrong.push(code.toString(16));
    }
    expect(wrong.join(" ")).toEqual("");
  });

  it("is found behind a NUL character, where the index ends", () => {
    const store = storeOf(["HEADWORD\0TAILWORD more"]);
    for (const query of ["HEADWORD", "TAILWORD", "more"]) {
      expect(idsIn(grepView(store, same, { query }).text)).toEqual(["e0"]);
    }
    store.close();
  });

  it.each([
    ["ハッグ", "ハンドバッグ"],
    ["가", "각"],
  ])("is not another letter: %s in %s", (query, text) => {
    const store = storeOf([text]);
    expect(idsIn(grepView(store, same, { query }).text)).toEqual([]);
    store.close();
  });

  it("comes after what the index finds, with a tool too", () => {
    const store = storeOf(["token here", "tokenRefreshGuard"]);
    const both = grepView(store, same, { query: "token" });
    expect(idsIn(both.text)).toEqual(["e0", "e1"]);
    expect(both.text).toMatch(/^Found 1 match\(es\):\n.*\nFound 1 more in the text itself/);
    expect(both.ok && both.details).toMatchObject({ hits: 2, total: 1, inText: 1 });
    for (const [entryId, text] of [
      ["e2", "[tool:read] token"],
      ["e3", "[tool:read] tokenRefreshGuard"],
    ] as const) {
      store.insertMessage({ entryId, role: "assistant", text, tokens: 1, timestamp: 1 });
    }
    const tool = { query: "token", toolName: "read" };
    expect(idsIn(grepView(store, same, tool).text)).toEqual(["e2", "e3"]);
    expect(idsIn(grepView(store, same, { ...tool, offset: 1 }).text)).toEqual(["e3"]);
    store.close();
  });

  it("is still found after a search or a question has named the word", () => {
    const store = storeOf(["class tokenRefreshGuard", "Where do we use RefreshGuard?"]);
    store.insertMessage({
      entryId: "e2",
      role: "assistant",
      text: '[tool:lcm_grep] {"query":"RefreshGuard"}',
      tokens: 1,
      timestamp: 2,
    });
    const found = idsIn(grepView(store, same, { query: "RefreshGuard" }).text);
    expect(found).toHaveLength(3);
    expect(found.at(-1)).toBe("e0");
    store.close();
  });

  it("does not read the text while the index fills the page", () => {
    const store = storeOf([...Array.from({ length: 5 }, () => "token"), "tokenRefreshGuard"]);
    const read = vi.spyOn(store, "messagePage");
    const first = grepView(store, same, { query: "token", limit: 5 });
    expect(idsIn(first.text)).toHaveLength(5);
    expect(read).not.toHaveBeenCalled();
    expect(first.text).toContain("pass offset 5 to look in the text itself");
    expect(idsIn(grepView(store, same, { query: "token", limit: 5, offset: 5 }).text)).toEqual([
      "e5",
    ]);
    const behind = grepView(store, same, { query: "token", limit: 5, offset: 6 }).text;
    expect(behind).toBe('No more matches for "token" in session history.');
    store.close();
  });

  it("keeps to the filters, one summary, and a tool", () => {
    const store = storeOf([]);
    const add = (entryId: string, role: "user" | "assistant" | "toolResult", text: string) =>
      store.insertMessage({ entryId, role, text, tokens: 1, timestamp: Number(entryId.slice(1)) });
    const first = add("e1", "user", "访问令牌一");
    add("e2", "assistant", "[tool:read] {}");
    add("e3", "toolResult", "访问令牌二");
    add("e4", "user", "访问令牌三");
    store.insertSummary({
      kind: "leaf",
      depth: 0,
      text: "s",
      tokens: 1,
      firstEntryId: "e1",
      lastEntryId: "e1",
      messageIds: [first],
    });
    const ids = (params: object) => idsIn(grepView(store, same, { query: "令牌", ...params }).text);
    expect(ids({})).toEqual(["e4", "e3", "e1"]);
    expect(ids({ summaryId: 1 })).toEqual(["e1"]);
    expect(ids({ role: "toolResult" })).toEqual(["e3"]);
    expect(ids({ dateStart: 4 })).toEqual(["e4"]);
    expect(ids({ toolName: "read" })).toEqual(["e3"]);
    expect(grepView(store, same, { query: "令牌" }).text).toContain("(user) #1 访问");
    store.close();
  });

  it("is told apart when only removed messages have it", () => {
    const store = storeOf(["访问令牌"]);
    store.insertMessage({
      entryId: "e1",
      role: "assistant",
      text: "[tool:read] 访问钥匙串",
      tokens: 1,
      timestamp: 1,
    });
    store.setRemoved(["e0", "e1"], 1);
    const hidden = "exist on a branch that left the active path";
    expect(grepView(store, same, { query: "令牌" }).text).toContain(hidden);
    expect(grepView(store, same, { query: "钥匙", toolName: "read" }).text).toContain(hidden);
    const all = grepView(store, same, { query: "令牌", includeRemoved: true }).text;
    expect(all).toContain("[e0] (user) [removed]");
    store.close();
  });

  it.each([1, 2, 3, 7])("is answered in pages of %s that neither repeat nor skip", (limit) => {
    const texts = Array.from({ length: 450 }, (_, i) =>
      i % 60 === 7 ? `token ${i}` : i % 50 === 3 ? `tokenRefresh${i}` : `row ${i}`,
    );
    const store = storeOf(texts);
    const all = idsIn(grepView(store, same, { query: "token", limit: 50 }).text);
    expect(all).toHaveLength(17);
    const seen: string[] = [];
    let offset = 0;
    for (let page = 0; page < 30; page++) {
      const { text } = grepView(store, same, { query: "token", limit, offset });
      seen.push(...idsIn(text));
      const next = /pass offset (\d+)/.exec(text)?.[1];
      if (next === undefined) break;
      offset = Number(next);
    }
    expect(seen).toEqual(all);
    store.close();
  });

  it("does not tell whether a guess at a part of a secret is right", () => {
    const store = storeOf(["访问令牌 sk-secret-9f8e7d", "plain secretary"]);
    const redact = (text: string) => text.replaceAll("sk-secret-9f8e7d", "[REDACTED]");
    expect(grepView(store, redact, { query: "令牌" }).text).toContain("访问令牌 [REDACTED]");
    for (const query of ["9f8e", "9f8x", "k-secret-9"]) {
      expect(grepView(store, redact, { query }).text).toMatch(/^No matches for/);
    }
    expect(idsIn(grepView(store, redact, { query: "secreta" }).text)).toEqual(["e1"]);
    expect(idsIn(grepView(store, redact, { query: "REDACT" }).text)).toEqual([]);
    store.close();
  });

  describe("with a masked secret in a message", () => {
    const SECRET = "sk-live-9f8e7d6c";
    const redact = (text: string) => text.replaceAll(SECRET, "[REDACTED]");
    const texts = ["walrus one", `walrus ${SECRET}`, "walrus two", "nothing here"];
    const answer = (params: object, store = storeOf(texts)) => {
      const view = grepView(store, redact, params);
      store.close();
      return view;
    };

    it.each([
      ["9f8*", "9f9*"],
      ["9f8e7d6c", "9f8e7d6d"],
      ['"live 9f8"*', '"live 9f9"*'],
      ["walrus 9f8*", "walrus 9f9*"],
      ["walrus OR 9f8*", "walrus OR 9f9*"],
      ["walrus NOT 9f8*", "walrus NOT 9f9*"],
      ['walrus NOT "9f8" *', 'walrus NOT "9f9" *'],
      ["walrus AND (two OR 9f8*)", "walrus AND (two OR 9f9*)"],
      ["NEAR(walrus 9f8*)", "NEAR(walrus 9f9*)"],
    ])("a query does not tell a right guess from a wrong one: %s", (right, wrong) => {
      const plain = (query: string) =>
        JSON.stringify(answer({ query })).replaceAll(/9f[89]\w*/g, "?");
      expect(plain(right)).toBe(plain(wrong));
    });

    it.each([
      ["9f8", "9f9"],
      ["live-9f8|two", "live-9f9|two"],
      ["^(?!.*9f8)", "^(?!.*9f9)."],
      ["walrus (?!sk-live-9f8)", "walrus (?!sk-live-9f9)"],
    ])("nor does a pattern: %s", (right, wrong) => {
      const plain = (pattern: string) => {
        const view = answer({ pattern: pattern.endsWith(")") ? `${pattern}.` : pattern });
        return JSON.stringify(view)
          .replaceAll(/9f[89]/g, "?")
          .replaceAll("..", ".");
      };
      expect(plain(right)).toBe(plain(wrong));
    });

    it("is still found by its other words, and counted once", () => {
      const all = answer({ query: "walrus" });
      expect(all.text).toMatch(/^Found 3 match\(es\):/);
      expect(all.text).toContain("walrus [REDACTED]");
      expect(all.ok && all.details).toMatchObject({ hits: 3, total: 3 });
      // The word is in the secret and beside it.
      const both = storeOf([`live ${SECRET}`]);
      expect(answer({ query: "live" }, both).text).toMatch(/^Found 1 match/);
      const inside = storeOf([`alive ${SECRET}`]);
      expect(answer({ query: "live" }, inside).text).toMatch(/^The index has no match\. Found 1/);
    });

    it("leaves no gap in the pages", () => {
      const many = Array.from({ length: 130 }, (_, i) =>
        i % 3 === 0 ? `row ${SECRET}` : `row live ${i}`,
      );
      const store = storeOf(many);
      const seen: string[] = [];
      for (let offset = 0; offset < 87; offset += 10) {
        const page = grepView(store, redact, { query: "live", limit: 10, offset });
        expect(page.ok && page.details.total).toBe(86);
        seen.push(...idsIn(page.text));
      }
      expect(new Set(seen).size).toBe(86);
      expect(seen).toHaveLength(86);
      store.close();
    });

    it("counts no further than is quick, and says so", () => {
      const store = storeOf(Array.from({ length: 60 }, () => `walrus ${"x".repeat(200_000)}`));
      const page = grepView(store, redact, { query: "walrus", limit: 5, offset: 5 });
      expect(page.text).toMatch(/^Match\(es\) 6\.\.10 of more than 10:/);
      expect(page.text).toContain("more matches exist; pass offset 10 for the next page");
      expect(page.ok && page.details).not.toHaveProperty("total");
      store.close();
    });
  });

  it("points at an undone branch that has the exact word", () => {
    const store = storeOf(["concatenate", "the cat"]);
    store.setRemoved(["e1"], 1);
    const { text } = grepView(store, same, { query: "cat" });
    expect(idsIn(text)).toEqual(["e0"]);
    expect(text).toContain("exist on a branch that left the active path");
    store.close();
  });

  it("reads a long list of ids in pieces", () => {
    const store = storeOf(
      Array.from({ length: 1_000 }, (_, i) => ([3, 500, 990].includes(i) ? "访问令牌" : `r${i}`)),
    );
    const within = store.allMessages().map((message) => message.id);
    store.insertSummary({
      kind: "leaf",
      depth: 0,
      text: "s",
      tokens: 1,
      firstEntryId: "e0",
      lastEntryId: "e999",
      messageIds: within,
    });
    const read = vi.spyOn(store, "messagePage");
    expect(idsIn(grepView(store, same, { query: "令牌", summaryId: 1 }).text)).toEqual([
      "e990",
      "e500",
      "e3",
    ]);
    expect(read).toHaveBeenCalledTimes(5);
    for (const [, , filter] of read.mock.calls) expect(filter?.withinMessageIds?.size).toBe(200);
    store.close();
  });

  it("stops when the time is over, and says so", () => {
    const store = storeOf(TEXTS);
    let clock = 0;
    const now = () => (clock += 400);
    const cut = grepView(store, same, { query: "钥匙串", now });
    expect(cut.text).toMatch(/No matches.*time.*of the text/);
    expect(idsIn(cut.text)).toEqual([]);
    clock = 0;
    const some = grepView(store, same, { query: "RefreshGuard", now });
    expect(idsIn(some.text)).toEqual(["e4"]);
    expect(some.text).toContain("after the newest 2 message(s) of the text, so older ones can");
    // What it says to pass reaches the rest.
    const dateEnd = Number(/pass date_end (\d+) to go on/.exec(some.text)?.[1]);
    expect(dateEnd).toBe(3);
    expect(idsIn(grepView(store, same, { query: "令牌", dateEnd }).text)).toEqual(["e0"]);
    clock = 0;
    expect(grepView(store, same, { query: "absent", now }).text).toContain(`date_end ${dateEnd}`);
    store.close();
  });

  it.each([
    ["in order", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], true],
    ["out of order", [1, 2, 3, 4, 5, 6, 7, 2, 9, 10], true],
    ["backwards", [10, 9, 8, 7, 6, 5, 4, 3, 2, 1], false],
    ["all the same", Array.from({ length: 10 }, () => 5), false],
    ["the same from the middle on", [1, 2, 3, 4, 5, 5, 5, 5, 5, 5], false],
  ])("goes on by date only where that leads to all of it, dates %s", (_, dates, leads) => {
    const store = new LcmStore(":memory:");
    dates.forEach((timestamp, i) =>
      store.insertMessage({
        entryId: `e${i}`,
        role: "user",
        text: "xneedle",
        tokens: 1,
        timestamp,
      }),
    );
    // Whatever was read when the time ended: the advice ends, and then all is found or
    // the answer still says that more can be there.
    for (let rows = 1; rows < 10; rows++) {
      const found = new Set<string>();
      let filter = {};
      let text = "";
      for (let calls = 0; calls < 12; calls++) {
        let reads = 0;
        const now = () => (reads++ <= rows ? 0 : 5_000);
        ({ text } = grepView(store, same, { query: "needle", now, ...filter }));
        for (const id of idsIn(text)) found.add(id);
        const date = /pass date_end (\d+) to go on/.exec(text)?.[1];
        if (date === undefined) break;
        filter = { dateEnd: Number(date) };
      }
      const isOpen = text.includes("so older ones can hold more");
      expect(isOpen || found.size === 10, `${rows} rows: ${found.size} found`).toBe(true);
      expect(text).not.toContain("pass date_end");
      if (leads) expect(found.size).toBeGreaterThan(rows);
    }
    store.close();
  });

  it("says when it holds something that only the index knows", () => {
    const store = storeOf(TEXTS);
    for (const query of ["令牌 NOT 钥匙串", "(令牌 OR 保存) AND 里"]) {
      expect(wordsOf(query)).toBeUndefined();
      expect(grepView(store, same, { query }).text).toMatch(/No matches.*only whole words/);
    }
    store.close();
  });
});

describe("a query over past sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-text-"));
  const refOf = (name: string, texts: readonly string[]): SessionRef => {
    const storePath = join(dir, `${name}.db`);
    storeOf(texts, storePath).close();
    return { hash: name, sessionFile: name, storePath, cwd: "/p", sessionId: name, when: 1 };
  };
  const refs = [refOf("a", ["hello"]), refOf("b", ["tokenRefreshGuard"]), refOf("c", ["token"])];

  const search = (query: string, more: object = {}, list = refs) =>
    searchSessions(list, query, { redact: same, ...more });

  it("gives what the indexes have, then what only the text has", () => {
    const both = search("token");
    expect(both.hits.map((hit) => [hit.session, hit.inText === true])).toEqual([
      ["c", false],
      ["b", true],
    ]);
    expect(formatSessionHits(both, same)).toMatch(
      /\[lcm:session c .*\nIn the text itself, also inside longer words:\n\[lcm:session b /,
    );
    expect(search("refreshguard")).toMatchObject({ scanned: 3 });
    expect(formatSessionHits(search("hello"), same)).not.toContain("In the text itself");
    expect(search("absent")).not.toHaveProperty("textStopped");
    expect(search("absent")).not.toHaveProperty("stopped");
    expect(search("token", { limit: 1 }).hits).toHaveLength(1);
  });

  it("finds undone messages only when asked for them, in both places", () => {
    const undone = refOf("undone", ["a RefreshGuard", "tokenRefreshGuard"]);
    const store = new LcmStore(undone.storePath);
    store.setRemoved(["e0", "e1"], 1);
    store.close();
    expect(search("RefreshGuard", {}, [undone]).hits).toEqual([]);
    const { hits } = search("RefreshGuard", { includeRemoved: true }, [undone]);
    expect(hits.map((hit) => [hit.entryId, hit.removed])).toEqual([
      ["e0", true],
      ["e1", true],
    ]);
  });

  it("gives one session no more than its share, over both places", () => {
    const many = refOf("many", [...Array(4).fill("token"), ...Array(9).fill("tokenRefresh")]);
    const found = search("token", { perSession: 6 }, [many, refs[1]!]);
    expect(found.hits.map((hit) => hit.session)).toEqual([...Array(6).fill("many"), "b"]);
  });

  it("searches only the index for a caller that masks nothing", () => {
    expect(searchSessions(refs, "refreshguard").hits).toEqual([]);
  });

  it("is not read in full where one session has more matches than it may show", () => {
    const many = refOf("twelve", Array(12).fill("tokenRefreshGuard"));
    const cut = search("RefreshGuard", {}, [many]);
    expect(cut).toMatchObject({ readInFull: 0, readInPart: 1 });
    expect(cut.hits).toHaveLength(10);
    expect(formatSessionHits(cut, same)).toContain(
      "1 session(s) can have more matches in the text than one session may show here.",
    );
    const all = search("RefreshGuard", { limit: 20, perSession: 12 }, [many]);
    expect(all).toMatchObject({ readInFull: 1 });
    expect(all).not.toHaveProperty("readInPart");
  });

  it("does not go further because of what a secret holds", () => {
    const answers = ["an ordinary line of text", "[tool:lcm_grep] an ordinary"].map((hidden, i) => {
      const block = `-----BEGIN PRIVATE KEY-----\n${hidden}\n-----END PRIVATE KEY-----`;
      const store = storeOf([]);
      store.insertMessage({
        entryId: "e0",
        role: "assistant",
        text: `RefreshGuard ${block}`,
        tokens: 1,
        timestamp: 1,
      });
      const storePath = join(dir, `hidden${i}.db`);
      store.backup(storePath);
      store.close();
      const list = [{ ...refs[0]!, storePath }, ...Array(24).fill(refs[1]!)] as SessionRef[];
      return formatSessionHits(
        searchSessions(list, "RefreshGuard", { redact: redactSecrets }),
        (text) => redactSecrets(text),
      );
    });
    expect(answers[0]).toBe(answers[1]);
  });

  it("is not a complete answer when the time ended before the text was read", () => {
    let clock = 0;
    const cut = search("refreshguard", { now: () => (clock += 250) });
    expect(cut).toMatchObject({
      hits: [],
      scanned: 3,
      textStopped: "deadline",
      readInFull: 1,
    });
    expect(cut).not.toHaveProperty("stopped");
    expect(formatSessionHits(cut, same)).toContain("The text itself was read in 1 of 3 session(s)");
    // The same when it ends inside the last session.
    clock = 0;
    const long = [refOf("d", [...TEXTS, "tokenRefreshGuard"])];
    const within = search("absent", { now: () => (clock += 250) }, long);
    expect(within).toMatchObject({ hits: [], scanned: 1, textStopped: "deadline", readInFull: 0 });
    clock = 0;
    const some = search("nothing", { now: () => (clock += 250) }, long);
    expect(some.hits).toHaveLength(1);
    expect(formatSessionHits(some, same)).toContain(
      "The text itself was read in 0 of 1 session(s)",
    );
  });

  /** Many sessions, the newest first. Those without rows of their own share a store. */
  const past = (name: string, count: number, own: Record<number, SessionRow[]>): SessionRef[] => {
    const plain = refOf(`${name}-plain`, ["hello", "nothing here"]);
    return Array.from({ length: count }, (_, i) => {
      const rows = own[i];
      if (rows === undefined) return { ...plain, hash: `${name}${i}`, sessionId: `${name}${i}` };
      const ref = refOf(`${name}${i}`, []);
      const store = new LcmStore(ref.storePath);
      rows.forEach(([role, text], at) =>
        store.insertMessage({ entryId: `e${at}`, role, text, tokens: 1, timestamp: at }),
      );
      store.close();
      return ref;
    });
  };
  const sessionsOf = (found: { hits: ReadonlyArray<{ session: string }> }) => [
    ...new Set(found.hits.map((hit) => hit.session)),
  ];
  const PLACE: SessionRow[] = [["user", "class tokenRefreshGuard"]];

  it.each<[string, SessionRow[]]>([
    [
      "a search in Pi",
      [
        ["assistant", 'Let me look.\n[tool:lcm_grep] {"query":"RefreshGuard"}'],
        ["toolResult", 'No matches for "RefreshGuard" in session history.'],
      ],
    ],
    [
      "a question in Pi, with another call beside it",
      [
        ["assistant", '[tool:bash] {}\n[tool:lcm_expand_query] {"prompt":"RefreshGuard?"}'],
        ["toolResult", "file.txt"],
        ["toolResult", "RefreshGuard is not in the history."],
      ],
    ],
    [
      "a search in OpenCode",
      [["toolResult", 'tool lcm_grep {"query":"RefreshGuard"}\nNo matches']],
    ],
    ["reading in OpenCode", [["toolResult", 'tool lcm_expand {"id":4}\nuser: RefreshGuard']]],
  ])("does not take %s of yesterday for a match", (name, rows) => {
    const found = search("RefreshGuard", {}, past(name, 25, { 0: rows, 24: PLACE }));
    expect(sessionsOf(found)).toEqual([`${name}0`, `${name}24`]);
    expect(found).toMatchObject({ scanned: 25, readInFull: 25 });
    expect(formatSessionHits(found, same)).not.toContain("by index only");
  });

  it.each<[string, SessionRow[]]>([
    ["a question", [["user", "where do we use RefreshGuard?"]]],
    [
      "another tool in Pi",
      [
        ["assistant", '[tool:bash] {"command":"ls"}'],
        ["toolResult", "RefreshGuard and more"],
      ],
    ],
    ["another tool in OpenCode", [["toolResult", "tool bash {}\ntool lcm_grep RefreshGuard"]]],
  ])("ends with the newest sessions when %s has the word, and says so", (name, rows) => {
    const refs = past(name, 25, { 3: rows, 19: PLACE, 20: PLACE });
    const found = search("RefreshGuard", {}, refs);
    expect(sessionsOf(found)).toEqual([`${name}3`, `${name}19`]);
    expect(found).toMatchObject({ scanned: 25, readInFull: 20, textStopped: "enough" });
    const answer = formatSessionHits(found, same);
    expect(answer).toContain(
      "The text itself was read in 20 of 25 session(s), from the newest on.",
    );
    // What it says to do reaches the rest.
    expect(answer).toContain("search for a piece of each word that is not a word by itself");
    expect(sessionsOf(search("efreshGuard", {}, refs))).toEqual([3, 19, 20].map((i) => name + i));
  });

  it("gives advice for each word, and none where it would not help", () => {
    const list = past("advice", 25, {
      0: [["user", "refresh, AI, a"]],
      24: [["user", "tokenrefreshguard, MAIN"]],
    });
    const either = search("refresh OR guard", {}, list);
    expect(formatSessionHits(either, same)).toContain("a piece of each word");
    expect(sessionsOf(search("efresh OR uard", {}, list))).toEqual(["advice0", "advice24"]);
    for (const query of ["AI", "a", "refresh OR AI"]) {
      const answer = formatSessionHits(search(query, {}, list), same);
      expect(answer).toContain("read in 20 of 25 session(s)");
      expect(answer).not.toContain("a piece of");
    }
  });

  it.each([
    ["Japanese", "鍵", "合鍵を引き出しに保存した"],
    ["Thai", "กุญแจ", "เก็บไว้ในพวงกุญแจ"],
    ["Korean", "키체인", "액세스 토큰을 키체인에 저장"],
  ])("reads on in %s, where the index has a word only by chance", (name, word, sentence) => {
    const found = search(
      word,
      {},
      past(name, 25, { 0: [["user", word]], 24: [["user", sentence]] }),
    );
    expect(sessionsOf(found)).toEqual([`${name}0`, `${name}24`]);
    expect(found.readInFull).toBe(25);
  });

  it("counts the newest that can be read, and gives no advice that does not help", () => {
    const broken = Array.from({ length: 30 }, (_, i) => ({
      ...refs[0]!,
      hash: `broken${i}`,
      storePath: join(dir, "no-such-store.db"),
    }));
    const list = [
      ...broken,
      ...past("behind", 25, { 0: [["user", "RefreshGuard"]], 19: PLACE, 20: PLACE }),
    ];
    const found = search("RefreshGuard", {}, list);
    expect(sessionsOf(found)).toEqual(["behind0", "behind19"]);
    expect(found).toMatchObject({ scanned: 25, readInFull: 20 });
    // Only the index knows NOT, so no text is read for it, however it is asked.
    const words = formatSessionHits(search("RefreshGuard NOT absent", {}, list), same);
    expect(words).toContain("read in 0 of 25 session(s)");
    expect(words).not.toContain("a piece of");
  });

  it("takes little time when the index has a match, and the time that is there when not", () => {
    // Each look at the clock is a millisecond: one for a session, one for a message.
    const rows = Array.from({ length: 20 }, (): SessionRow => ["user", "a line"]);
    const ref = past("long", 1, { 0: rows })[0]!;
    const refs = Array.from({ length: 200 }, (_, i) => ({ ...ref, hash: `long${i}` }));
    refs[0] = past("hit", 1, { 0: [["user", "RefreshGuard"]] })[0]!;
    const timeOf = (query: string) => {
      let clock = 0;
      return search(query, { now: () => ++clock }, refs);
    };
    const short = timeOf("RefreshGuard");
    expect(short).toMatchObject({ scanned: 200, readInFull: 20 });
    expect(short.elapsedMs).toBeLessThan(700);
    const long = timeOf("absent");
    expect(long).toMatchObject({ scanned: 200, textStopped: "deadline" });
    expect(long.elapsedMs).toBeGreaterThan(1_500);
    expect(formatSessionHits(long, same)).toMatch(
      /^No matches in 200 past session\(s\)\. The text itself was read in \d\d of 200 session\(s\).* The time was over\.$/,
    );
  });

  it("reaches further back with a date when the time was over", () => {
    const at = (i: number, text: string) => {
      const ref = refOf(`dated${i}`, []);
      const store = new LcmStore(ref.storePath);
      for (let row = 0; row < 20; row++) {
        store.insertMessage({
          entryId: `e${row}`,
          role: "user",
          text: row === 7 ? text : "a line",
          tokens: 1,
          timestamp: 1_000 - i,
        });
      }
      store.close();
      return ref;
    };
    const refs = Array.from({ length: 8 }, (_, i) => at(i, i === 7 ? "tokenRefreshGuard" : "x"));
    const timed = (more: object) => {
      let clock = 0;
      return search("RefreshGuard", { now: () => ++clock, deadlineMs: 80, ...more }, refs);
    };
    expect(timed({})).toMatchObject({ hits: [], scanned: 8, textStopped: "deadline" });
    expect(sessionsOf(timed({ dateEnd: 994 }))).toEqual(["dated7"]);
  });
});

it("a search without a clock goes by the real one", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-clock-"));
  const storePath = join(dir, "a.db");
  const store = storeOf(["tokenRefreshGuard"], storePath);
  const ref = { hash: "a", storePath, sessionFile: "", cwd: "", sessionId: "", when: 0 };
  const search = () => [
    grepViewOf(store, same, { query: "absent" }).text,
    formatSessionHits(searchSessionsOf([ref], "absent"), same),
  ];
  const clock = vi.spyOn(Date, "now");
  search();
  expect(clock).toHaveBeenCalled();
  // Whatever a clock says that is always two seconds later: both have to stop.
  let time = 0;
  clock.mockImplementation(() => (time += 2_000));
  for (const text of search()) expect(text).toMatch(/time ended|time was over|not searched/);
  clock.mockRestore();
  store.close();
});
