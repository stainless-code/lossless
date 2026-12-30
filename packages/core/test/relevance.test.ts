import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { grepView, LcmStore, redactSecrets, searchSessions } from "../src/index.ts";

/** Sessions made of words as common as in real text, with short decisions planted in
 * them. A search for the words of a decision has to bring it on its first page, among
 * the messages that only mention them. Every number is fixed by the seed. */
function madeUp(seed: number, messages: number, facts: number) {
  let state = seed;
  const next = (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
  const vocabulary = Array.from({ length: 4_000 }, (_, i) => `w${i.toString(36)}q`);
  const word = () => vocabulary[Math.floor(4_000 ** next()) - 1]!;
  const some = (count: number) => Array.from({ length: count }, word).join(" ");
  const texts = Array.from({ length: messages }, () => some(20 + Math.floor(next() ** 2 * 400)));
  const planted = Array.from({ length: facts }, (_, i) => {
    const at = Math.floor(((i + next()) * messages) / facts);
    // Words of middle frequency: a topic that other messages touch too.
    const [a, b, c] = Array.from({ length: 3 }, () => vocabulary[60 + Math.floor(next() * 500)]!);
    const secret = i % 4 === 0 ? `\nexport API_KEY=sk-a1b2c3d4a1b2c3d4${1000 + i}` : "";
    texts[at] =
      `Decision about ${a} and ${b}: keep ${c}, since ${a} ${b} depends on it. ${some(20)}${secret}`;
    return { id: `e${at}`, words: [a!, b!, c!] as const, isMasked: secret !== "" };
  });
  return { texts, planted, frequent: vocabulary[5]! };
}

function storeOf(texts: readonly string[]): LcmStore {
  const store = new LcmStore(":memory:");
  texts.forEach((text, i) =>
    store.insertMessage({ entryId: `e${i}`, role: "assistant", text, tokens: 1, timestamp: i }),
  );
  return store;
}

const idsIn = (text: string): string[] => [...text.matchAll(/^\[(e\d+)\]/gm)].map((m) => m[1]!);

describe("the first page of a query", () => {
  const { texts, planted, frequent } = madeUp(7, 3_000, 80);
  const store = storeOf(texts);

  it.each<[string, (words: readonly [string, string, string]) => string]>([
    ["one word", ([a]) => a],
    ["two words", ([a, b]) => `${a} ${b}`],
    ["three words", (words) => words.join(" ")],
    ["any of three words", (words) => words.join(" OR ")],
    ["a frequent word or a word of the topic", ([a]) => `${frequent} OR ${a}`],
  ])("has the message that is about it: %s", (_, queryOf) => {
    const share = (isMasked: boolean): number => {
      const facts = planted.filter((fact) => fact.isMasked === isMasked);
      const found = facts.filter(({ id, words }) =>
        idsIn(grepView(store, redactSecrets, { query: queryOf(words) }).text).includes(id),
      );
      return found.length / facts.length;
    };
    expect(share(false)).toBeGreaterThanOrEqual(0.95);
    expect(share(true)).toBeGreaterThanOrEqual(0.9);
  });

  it("is about a word, not only the newest that has it", () => {
    const places = planted.map(({ id, words }) =>
      idsIn(grepView(store, redactSecrets, { query: words[0] }).text).indexOf(id),
    );
    expect(places.toSorted((a, b) => a - b)[places.length >> 1]).toBeLessThan(3);
  });
});

it("a search over past sessions returns the message that is about it", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-rank-"));
  const sessions = Array.from({ length: 6 }, (_, i) => madeUp(100 + i, 250, 5));
  const refs = sessions.map(({ texts }, i) => {
    const storePath = join(dir, `${i}.db`);
    // One copy is much faster than one write for each message.
    const store = storeOf(texts);
    store.backup(storePath);
    store.close();
    return { hash: `h${i}`, sessionFile: "f", storePath, cwd: "/p", sessionId: `s${i}`, when: -i };
  });
  const share = (count: number): number => {
    const found = sessions.flatMap(({ planted }, i) =>
      planted.map(({ id, words }) =>
        searchSessions(refs, words.slice(0, count).join(" "), {
          redact: redactSecrets,
        }).hits.some((hit) => hit.sessionId === `s${i}` && hit.entryId === id),
      ),
    );
    return found.filter(Boolean).length / found.length;
  };
  expect(share(3)).toBeGreaterThanOrEqual(0.95);
  expect(share(2)).toBeGreaterThanOrEqual(0.95);
  // Ten hits in all, so a word that every session has fills them early.
  expect(share(1)).toBeGreaterThanOrEqual(0.5);
});

describe("more matches than are read to rank them", () => {
  const texts = [
    "walrus walrus", // the best, and the oldest
    `walrus walrus password=hunter2verylong`,
    ...Array.from({ length: 40 }, (_, i) => `walrus and ${"some other words ".repeat(5)}${i}`),
  ];
  const search = (query: string, more: object = {}) => {
    const store = storeOf(texts);
    const view = grepView(store, redactSecrets, { query, limit: 5, readChars: 1_000, ...more });
    store.close();
    return view;
  };

  it("are ranked all the same, and the answer says what was read", () => {
    const { text } = search("walrus");
    expect(idsIn(text)[0]).toBe("e0");
    expect(text).toMatch(/^Match\(es\) 1\.\.5 of more than 5:/);
    expect(text).toContain(
      "… ranked by the newest 11 matches; older ones with a masked secret can come last.",
    );
  });

  it("have an old one with a secret at the end, and in no page twice", () => {
    const seen: string[] = [];
    for (let offset = 0; offset < 45; offset += 5) {
      seen.push(...idsIn(search("walrus", { offset }).text));
    }
    expect(seen).toHaveLength(42);
    expect(new Set(seen).size).toBe(42);
    expect(seen.at(-1)).toBe("e1");
  });

  it("have it in its place when all are read, or when a rare word leads to it", () => {
    expect(idsIn(search("walrus", { readChars: undefined }).text).slice(0, 2)).toEqual([
      "e0",
      "e1",
    ]);
    expect(idsIn(search("walrus OR password").text)[0]).toBe("e1");
  });
});
