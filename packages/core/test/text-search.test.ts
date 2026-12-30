import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  formatSessionHits,
  grepView,
  LcmStore,
  searchSessions,
  type SessionRef,
} from "../src/index.ts";
import { wordsOf } from "../src/text-search.ts";

const same = (text: string): string => text;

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
    expect(search("refreshguard")).toMatchObject({ scanned: 3, truncated: false, textCut: false });
    expect(formatSessionHits(search("hello"), same)).not.toContain("In the text itself");
    expect(search("absent")).toMatchObject({ hits: [], truncated: false, textCut: false });
    expect(search("token", { limit: 1 }).hits).toHaveLength(1);
  });

  it("gives one session no more than its share, over both places", () => {
    const many = refOf("many", [...Array(4).fill("token"), ...Array(9).fill("tokenRefresh")]);
    const found = search("token", { perSession: 6 }, [many, refs[1]!]);
    expect(found.hits.map((hit) => hit.session)).toEqual([...Array(6).fill("many"), "b"]);
  });

  it("searches only the index for a caller that masks nothing", () => {
    expect(searchSessions(refs, "refreshguard").hits).toEqual([]);
  });

  it("is not a complete answer when the time ended before the text was read", () => {
    let clock = 0;
    const cut = search("refreshguard", { now: () => (clock += 250) });
    expect(cut).toMatchObject({ hits: [], scanned: 3, truncated: false, textCut: true });
    expect(formatSessionHits(cut, same)).toContain("not a complete answer");
    // The same when it ends inside the last session.
    clock = 0;
    const long = [refOf("d", [...TEXTS, "tokenRefreshGuard"])];
    const within = search("absent", { now: () => (clock += 250) }, long);
    expect(within).toMatchObject({ hits: [], scanned: 1, textCut: true });
    clock = 0;
    const some = search("nothing", { now: () => (clock += 250) }, long);
    expect(some.hits).toHaveLength(1);
    expect(formatSessionHits(some, same)).toContain("before the text of every session was read");
  });
});
