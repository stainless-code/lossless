import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  formatSessionHits,
  grepView,
  LcmStore,
  redactSecrets,
  searchSessions,
} from "../src/index.ts";
import { withoutNot } from "../src/text-search.ts";

/** Two sessions that differ only in their secrets look the same after masking. So
 * every search must answer the same in both: whatever differs tells about a secret. */
const SECRETS = [
  {
    password: "hunter2verylong",
    key: "sk-abcdef0123456789wxyz",
    url: "tiger7",
  },
  {
    password: "9f8walrus-x/zebra",
    key: "sk-zz_yyyyyyyy77777777-top",
    url: "walrus9otter",
  },
] as const;

type Secrets = (typeof SECRETS)[number];

/** Rows with a secret among rows that hold the same words, and pieces of both. */
const rowsWith = (s: Secrets): string[] => [
  "walrus walrus zebra plan, a short one",
  `deploy with password=${s.password} and then the walrus goes`,
  "zebra otter hunter2 were written down by hand",
  `export API_KEY=${s.key} zebra`,
  "walrus alone here with a longer text around it that says nothing else at all",
  `postgres://admin:${s.url}@db.example.com/otter`,
  `a printed line\\n${s.key} otter`,
  "sk-abc hunter2very 9f8 tiger7 otter otter",
  "zebra plan",
  `[tool:bash] {"args":["--token=${s.password}"]} walrus`,
  "otter plan walrus zebra",
];

function storeWith(rows: readonly string[], path = ":memory:"): LcmStore {
  const store = new LcmStore(path);
  rows.forEach((text, i) =>
    store.insertMessage({
      entryId: `e${i}`,
      role: text.startsWith("[tool:") ? "assistant" : "user",
      text,
      tokens: 1,
      timestamp: i,
    }),
  );
  return store;
}

/** Every beginning of a secret and of each of its words, right in one store only. */
const PIECES = [
  ...new Set(
    SECRETS.flatMap((s) => Object.values(s)).flatMap((secret) =>
      [secret, ...secret.split(/[^A-Za-z0-9]+/)].flatMap((word) =>
        Array.from(word, (_, i) => word.slice(0, i + 1)),
      ),
    ),
  ),
];

const SOME_PIECES = PIECES.filter((_, i) => i % 6 === 2);

const quoted = (text: string): string => `"${text}"`;

/** What a query can do with a guess. */
const SHAPES: ReadonlyArray<(guess: string) => string> = [
  (g) => quoted(g),
  (g) => `${quoted(g)}*`,
  (g) => `walrus ${quoted(g)}*`,
  (g) => `walrus OR ${quoted(g)}*`,
  (g) => `zebra OR otter OR ${quoted(g)}*`,
  (g) => `walrus NOT ${quoted(g)}`,
  (g) => `walrus NOT ${quoted(g)}*`,
  (g) => `walrus NOT${quoted(g)}*`,
  (g) => `(walrus)NOT(${quoted(g)}*)`,
  (g) => `zebra OR (otter NOT ${quoted(g)}*)`,
  (g) => `REDACTED OR ${quoted(g)}*`,
  (g) => `redacted ${quoted(g)}*`,
  (g) => `redacted NOT ${quoted(g)}*`,
  (g) => `n OR ${quoted(g)}*`,
  (g) => `"\ue000"* OR ${quoted(g)}*`,
  (g) => `"password and then" OR ${quoted(g)}*`,
  (g) => `NEAR(password then, 2) OR ${quoted(g)}*`,
  (g) => `NEAR("with password" ${quoted(g)}*, 3)`,
  (g) => `^${quoted(g)}* OR ^deploy`,
  (g) => quoted(`password=${g}`),
  (g) => quoted(`API_KEY=${g}`),
];

/** What the two stores answer differently, for every guess. */
function told(
  ask: (store: LcmStore, guess: string) => unknown,
  rows = rowsWith,
  pieces: readonly string[] = PIECES,
): string[] {
  const [first, second] = SECRETS.map((s) => rows(s).map(redactSecrets));
  expect(first).toEqual(second);
  const answers = SECRETS.map((s) => {
    const store = storeWith(rows(s));
    const all = pieces.map((guess) => JSON.stringify(ask(store, guess)));
    store.close();
    return all;
  });
  return pieces.filter((_, i) => answers[0]![i] !== answers[1]![i]);
}

const PAGES = [
  { limit: 1 },
  { limit: 2, offset: 1 },
  { limit: 3, offset: 3 },
  // Too much to read all of it, so that a part is ranked by the index.
  { readChars: 1 },
  { readChars: 60 },
  { readChars: 200 },
  { readChars: 60, limit: 2, offset: 2 },
];

describe("a search does not depend on a masked secret", () => {
  it("in two sessions that look the same when masked", () => {
    const masked = SECRETS.map((s) => rowsWith(s).map(redactSecrets));
    expect(masked[0]).toEqual(masked[1]);
    expect(masked[0]!.filter((text) => text.includes("[REDACTED]"))).toHaveLength(5);
  });

  it.each(SHAPES.map((shape) => [shape("…"), shape] as const))("query: %s", (_, shape) => {
    const ask = (store: LcmStore, guess: string) =>
      [{}, PAGES[guess.length % PAGES.length]].map((page) =>
        grepView(store, redactSecrets, { query: shape(guess), ...page }),
      );
    expect(told(ask)).toEqual([]);
  });

  it.each<[string, (guess: string) => string]>([
    ["alone", (g) => g],
    ["beside a word", (g) => `walrus|${g}`],
    ["as what is missing", (g) => `^(?!.*${g}).`],
  ])("pattern: %s", (_, shape) => {
    const ask = (store: LcmStore, guess: string) =>
      grepView(store, redactSecrets, { pattern: shape(guess.replace(/[/-]/g, "\\$&")) });
    expect(told(ask)).toEqual([]);
  });

  it("the name of a tool", () => {
    const ask = (store: LcmStore, guess: string) =>
      grepView(store, redactSecrets, {
        query: "walrus",
        toolName: `bash] {"args":["--token=${guess}"`,
      });
    expect(told(ask)).toEqual([]);
  });

  // The index has a text up to its limit or a NUL character. A masked one is shorter,
  // so its words lie further ahead.
  const long = (s: Secrets) =>
    `password=${s.password.padEnd(5_000, "0")} ${"x ".repeat(47_500)}zebra`;
  it.each<[string, (s: Secrets) => string]>([
    ["behind the limit", long],
    // These are shorter than their mask, which makes up for the long one.
    ["and with many short secrets", (s) => `${long(s)} ${"x://u:p@h ".repeat(700)}`],
    // Its beginning is a word that the index does not have.
    [
      "cut in two",
      (s) => `password=${s.password.padEnd(5_000, "0")} ${"x ".repeat(47_488)}zebracrossing road`,
    ],
    ["behind a NUL character", (s) => `password=${s.password} \0zebra`],
  ])("a word %s", (_, row) => {
    const rows = (s: Secrets) => [row(s), "zebra"];
    const ask = (store: LcmStore, guess: string) =>
      grepView(store, redactSecrets, { query: `zebra OR zebr OR "${guess}"*` });
    expect(told(ask, rows, SOME_PIECES)).toEqual([]);
  });

  it("nor on how long the secret is, where only a part is read", () => {
    const rows = (s: Secrets) => [
      `walrus password=${s.password}`,
      "walrus walrus zebra",
      `walrus zebra password=${s.password.padEnd(s === SECRETS[0] ? 20 : 900, "0")}`,
      "walrus otter",
    ];
    const ask = (store: LcmStore, guess: string) =>
      [40, 60, 100].map((readChars) =>
        grepView(store, redactSecrets, { query: `walrus OR "${guess}"*`, readChars }),
      );
    expect(told(ask, rows, SOME_PIECES)).toEqual([]);
  });

  it("past sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "lcm-guess-"));
    const refs = SECRETS.map((s, i) => {
      const storePath = join(dir, `${i}.db`);
      storeWith(rowsWith(s), storePath).close();
      return { hash: "h", sessionFile: "f", storePath, cwd: "/p", sessionId: "s", when: 1 };
    });
    for (const shape of [SHAPES[0]!, SHAPES[3]!, SHAPES[7]!, SHAPES[10]!]) {
      for (const guess of SOME_PIECES) {
        const [first, second] = refs.map((ref) =>
          formatSessionHits(
            searchSessions([ref], shape(guess), { redact: redactSecrets }),
            redactSecrets,
          ),
        );
        expect(first, shape(guess)).toBe(second);
      }
    }
  });
});

describe("a message with a masked secret", () => {
  const ids = (query: string): string[] => {
    const store = storeWith(rowsWith(SECRETS[0]));
    const { text } = grepView(store, redactSecrets, { query });
    store.close();
    return [...text.matchAll(/^\[(e\d+)\]/gm)].map((match) => match[1]!);
  };

  it("is found by its other words, and ranked like any other", () => {
    expect(ids("walrus")).toEqual(["e0", "e10", "e9", "e1", "e4"]);
    expect(ids('"deploy with"')).toEqual(["e1"]);
    expect(ids("walrus NOT zebra").toSorted()).toEqual(["e1", "e4", "e9"]);
    // Also when the word behind NOT is only in its secret.
    expect(ids("deploy NOT hunter2verylong")).toEqual(["e1"]);
    expect(ids("walrus NOT hunt*").toSorted()).toEqual(["e0", "e1", "e10", "e4", "e9"]);
  });

  it("does not have the word REDACTED", () => {
    expect(ids("REDACTED")).toEqual([]);
  });
});

describe("a query without its NOTs", () => {
  it.each([
    ["a b", "a b"],
    ["a NOT b", "a "],
    ["a NOT b c", "a "],
    ["a NOT b OR c", "a OR c"],
    ["a OR b NOT c NOT d OR e*", "a OR b OR e*"],
    ['a "NOT" NOT "b OR c"', 'a "NOT" '],
    ['a NOT"b"* OR c', "a OR c"],
    ["(a NOT b) c", "(a OR b) c"],
    ["a NOT (b OR c)", "a OR (b OR c)"],
    ["cannot NOTE", "cannot NOTE"],
  ])("%s", (query, wider) => {
    expect(withoutNot(query)).toBe(wider);
  });
});
