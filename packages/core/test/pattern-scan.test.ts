import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { test, vi } from "vite-plus/test";

import {
  canBeSlow,
  compilePattern,
  MAX_MATCHES_PER_ROW,
  PATTERN_ROW_CHARS,
  scanRows,
  type ScannedRow,
} from "../src/pattern-scan.ts";

function row(rowid: number, text: string, entryId = `e${rowid}`): ScannedRow {
  return { rowid, entryId, role: "user", text, removed: false };
}

const forever = () => 0;

function compiled(source: string, caseSensitive = false) {
  const result = compilePattern(source, caseSensitive);
  if (!result.ok) throw new Error(`pattern did not compile: ${result.reason}`);
  return result.pattern;
}

test("pattern scan: punctuation matches, which is what the FTS path cannot do", () => {
  const rows = [
    row(1, "the header [lcm:summary #12 depth 0 span e1..e9] is in context"),
    row(2, "call state.getCommitState() before the swap"),
    row(3, "nothing relevant here"),
  ];
  const outcome = scanRows(rows, {
    pattern: compiled("lcm:summary #12"),
    offset: 0,
    limit: 20,
    perRowChars: PATTERN_ROW_CHARS,
    deadlineAt: 1_000,
    now: forever,
  });
  assert.equal(outcome.hits.length, 1);
  assert.equal(outcome.hits[0]!.row.entryId, "e1");
  assert.equal(outcome.hits[0]!.at, 12);
  assert.equal(outcome.rows, 3);
  assert.equal(outcome.stopped, "end");

  const calls = scanRows(rows, {
    pattern: compiled("getCommitState\\("),
    offset: 0,
    limit: 20,
    perRowChars: PATTERN_ROW_CHARS,
    deadlineAt: 1_000,
    now: forever,
  });
  assert.deepEqual(
    calls.hits.map((h) => h.row.entryId),
    ["e2"],
  );
});

test("pattern scan: case is insensitive unless the caller says otherwise", () => {
  const rows = [row(1, "the SWAP threshold and the swap line")];
  const insensitive = scanRows(rows, {
    pattern: compiled("swap"),
    offset: 0,
    limit: 20,
    perRowChars: PATTERN_ROW_CHARS,
    deadlineAt: 1_000,
    now: forever,
  });
  assert.equal(insensitive.hits[0]!.matches, 2);
  const sensitive = scanRows(rows, {
    pattern: compiled("swap", true),
    offset: 0,
    limit: 20,
    perRowChars: PATTERN_ROW_CHARS,
    deadlineAt: 1_000,
    now: forever,
  });
  assert.equal(sensitive.hits[0]!.matches, 1);
});

test("pattern scan: a needle past the FTS prefix is found, and the row says it was cut", () => {
  const needle = "PAST_THE_PREFIX";
  const text = `${"x".repeat(150_000)}${needle}${"y".repeat(20_000)}`;
  const scan = (perRowChars: number) =>
    scanRows([row(1, text)], {
      pattern: compiled(needle),
      offset: 0,
      limit: 20,
      perRowChars,
      deadlineAt: 1_000,
      now: forever,
    });
  const found = scan(PATTERN_ROW_CHARS);
  assert.equal(found.hits.length, 1);
  assert.equal(found.hits[0]!.at, 150_000);
  assert.equal(found.hits[0]!.partial, false);
  assert.equal(found.partialRows, 0);
  const cut = scan(100_000);
  assert.equal(cut.hits.length, 0);
  assert.equal(cut.partialRows, 1);
});

test("pattern scan: a pattern with no hits says so rather than scanning nothing", () => {
  const outcome = scanRows([row(1, "alpha"), row(2, "beta")], {
    pattern: compiled("gamma"),
    offset: 0,
    limit: 20,
    perRowChars: PATTERN_ROW_CHARS,
    deadlineAt: 1_000,
    now: forever,
  });
  assert.deepEqual(outcome.hits, []);
  assert.equal(outcome.rows, 2, "every row was read");
  assert.equal(outcome.stopped, "end");
  assert.equal(outcome.more, false);
});

test("pattern scan: the deadline stops the scan and keeps what it found", () => {
  let clock = 0;
  const rows = [row(1, "alpha hit"), row(2, "alpha hit"), row(3, "alpha hit")];
  const outcome = scanRows(rows, {
    pattern: compiled("alpha"),
    offset: 0,
    limit: 20,
    perRowChars: PATTERN_ROW_CHARS,
    // What is left on this clock is also a real limit, so it has to be long enough.
    deadlineAt: 1_100,
    now: () => (clock += 200),
  });
  assert.equal(outcome.stopped, "deadline");
  assert.equal(outcome.hits.length, 2, "the hits before the cut stand");
  assert.equal(outcome.rows, 2, "a row the clock left no time for is not counted");
  assert.equal(outcome.lastEntryId, "e2", "the deadline names the last row it searched");
});

test("pattern scan: a page is one more hit than it holds, in offset steps", () => {
  const rows = [row(1, "hit a"), row(2, "hit b"), row(3, "hit c"), row(4, "hit d")];
  const page = (offset: number, limit: number) =>
    scanRows(rows, {
      pattern: compiled("hit"),
      offset,
      limit,
      perRowChars: PATTERN_ROW_CHARS,
      deadlineAt: 1_000,
      now: forever,
    });
  const first = page(0, 2);
  assert.deepEqual(
    first.hits.map((h) => h.row.entryId),
    ["e1", "e2"],
  );
  assert.equal(first.more, true, "a hit exists after the page");
  assert.equal(first.stopped, "page");
  const second = page(2, 2);
  assert.deepEqual(
    second.hits.map((h) => h.row.entryId),
    ["e3", "e4"],
  );
  assert.equal(second.more, false);
  assert.equal(second.stopped, "end");
});

test("pattern scan: one row is one hit however many times it matches", () => {
  const many = Array.from({ length: MAX_MATCHES_PER_ROW + 5 }, () => "x").join(" ");
  const outcome = scanRows([row(1, many)], {
    pattern: compiled("x"),
    offset: 0,
    limit: 20,
    perRowChars: PATTERN_ROW_CHARS,
    deadlineAt: 1_000,
    now: forever,
  });
  assert.equal(outcome.hits.length, 1);
  assert.equal(outcome.hits[0]!.matches, MAX_MATCHES_PER_ROW, "counting stops at the cap");
});

test("pattern scan: a pattern that matches the empty string is refused before any row", () => {
  assert.equal(compilePattern("a*", false).ok, false);
  assert.equal(compilePattern("", false).ok, false);
  assert.equal(compilePattern("(unclosed", false).ok, false);
  assert.equal(compilePattern("abc", false).ok, true);
});

// Bun gives up on `^(a+)+$` by itself after half a second and says that nothing matches,
// so there it never runs into the limit. "Bun is stopped too" has a pattern that does.
const givesUpItself = process.versions["bun"] !== undefined;

/** Doubles its work with every letter, and never matches. */
const SLOW = "^(a+)+$";
const VICTIM = `${"a".repeat(60)}!`;

// Without a deadline inside of a match, these would not end at all.
test("pattern scan: a pattern that would run for years ends at the deadline", () => {
  const rows = [row(1, "aaa"), row(2, VICTIM), row(3, "aaa")];
  const outcome = scanRows(rows, {
    pattern: compiled(SLOW),
    offset: 0,
    limit: 20,
    perRowChars: PATTERN_ROW_CHARS,
    // Bun gives up by itself after 500 ms.
    deadlineAt: Date.now() + 300,
    now: Date.now,
  });
  assert.equal(outcome.stopped, "deadline");
  assert.deepEqual(
    outcome.hits.map((hit) => hit.row.entryId),
    ["e1"],
    "what came before it stands",
  );
  assert.deepEqual([outcome.lastEntryId, outcome.cutEntryId], ["e1", "e2"]);
});

test("pattern scan: a process of its own finds the same, and is ended just as well", () => {
  const long = `${"x".repeat(150)} hit`;
  const rows = [row(1, "a hit, a hut, a hat"), row(2, "nothing"), row(3, long), row(4, "HIT hit")];
  const scan = (source: string, list: ScannedRow[], ownProcess: boolean, offset = 0) =>
    scanRows(list, {
      pattern: compiled(source),
      offset,
      limit: 2,
      perRowChars: 160,
      deadlineAt: 1_000,
      now: forever,
      ownProcess,
    });
  for (const source of ["h.t", "h(i|u)t+", "^a+", "(?<=x )hit", "\\bhit$", "none.*"]) {
    for (const offset of [0, 1, 3]) {
      assert.deepEqual(scan(source, rows, true, offset), scan(source, rows, false, offset), source);
    }
  }
  if (!givesUpItself) {
    const cut = scan(SLOW, [row(1, "aaa"), row(2, VICTIM), row(3, "aaa")], true);
    assert.equal(cut.stopped, "deadline");
    assert.deepEqual([cut.hits.length, cut.rows, cut.lastEntryId], [1, 1, "e1"]);
    assert.equal(cut.cutEntryId, "e2");
  }
  // No time to begin: no row is to blame.
  const none = scanRows([row(1, "a hit")], {
    pattern: compiled("hit"),
    offset: 0,
    limit: 2,
    perRowChars: 160,
    deadlineAt: 1,
    now: forever,
    ownProcess: true,
  });
  assert.deepEqual([none.rows, none.stopped, none.cutEntryId], [0, "deadline", undefined]);
});

test("pattern scan: rows that took all the time to make ready are searched all the same", () => {
  let clock = 0;
  function* slowRows() {
    for (let i = 1; i <= 5; i++) {
      clock += 400;
      yield row(i, "a hit");
    }
  }
  const outcome = scanRows(slowRows(), {
    pattern: compiled("hi.*"),
    offset: 0,
    limit: 20,
    perRowChars: PATTERN_ROW_CHARS,
    deadlineAt: 1_000,
    now: () => clock,
    ownProcess: true,
  });
  assert.equal(outcome.stopped, "deadline");
  assert.deepEqual([outcome.rows, outcome.hits.length, outcome.lastEntryId], [3, 3, "e3"]);
});

test("pattern scan: only a pattern with a small bound on its work needs no guard", () => {
  for (const source of ["colou?r", "(?:a|b)c", "TODO|FIXME|HACK", "(?<=x )hit(?! y)", "^a.c$"]) {
    assert.equal(canBeSlow(source), false, source);
  }
  for (const source of [
    ".*.*.*b",
    "(a+)+$",
    "a{2}",
    "(a)\\1",
    "(?<n>a)\\k<n>",
    `${"([a]|a)".repeat(24)}$`,
    `${"a?".repeat(24)}b`,
  ]) {
    assert.equal(canBeSlow(source), true, source);
  }
});

const bun = spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;
test.skipIf(!bun)("pattern scan: Bun is stopped too, where its own limit does not work", () => {
  const module = JSON.stringify(fileURLToPath(new URL("../src/pattern-scan.ts", import.meta.url)));
  const script = `
    const { compilePattern, scanRows } = await import(${module});
    const row = (rowid, text) => ({ rowid, entryId: "e" + rowid, role: "user", text, removed: false });
    const scan = (source, texts) => {
      const outcome = scanRows(texts.map((text, i) => row(i + 1, text)), {
        pattern: compilePattern(source, false).pattern, offset: 0, limit: 20,
        perRowChars: 200_000, deadlineAt: Date.now() + 900, now: Date.now,
      });
      console.log(outcome.stopped, outcome.hits.length, outcome.lastEntryId, outcome.cutEntryId);
    };
    scan(".*.*.*b", ["a b", "a".repeat(50_000)]);
    // The match in front of the place where it gets stuck counts.
    scan("hit|.*.*.*b", ["nothing", "hit " + "a".repeat(50_000)]);`;
  const { stdout } = spawnSync("bun", ["-e", script], {
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  assert.equal(stdout.trim(), "deadline 1 e1 e2\ndeadline 1 e2 undefined");
});

test.skipIf(!bun)(
  "pattern scan: the process ends itself when nobody is left to end it",
  async () => {
    const module = JSON.stringify(
      fileURLToPath(new URL("../src/pattern-scan.ts", import.meta.url)),
    );
    const script = `
    const { compilePattern, scanRows } = await import(${module});
    scanRows([{ rowid: 1, entryId: "e1", role: "user", text: "a".repeat(100_000), removed: false }], {
      pattern: compilePattern(".*.*.*b", false).pattern, offset: 0, limit: 20,
      perRowChars: 200_000, deadlineAt: Date.now() + 900, now: Date.now,
    });`;
    const parent = spawn("bun", ["-e", script], { stdio: "ignore" });
    const childOf = () =>
      spawnSync("pgrep", ["-P", String(parent.pid)], { encoding: "utf8" }).stdout.trim();
    await vi.waitFor(() => assert.notEqual(childOf(), ""), { timeout: 10_000, interval: 20 });
    const child = Number(childOf().split("\n")[0]);
    // Past its start, so that the pattern runs.
    await new Promise((done) => setTimeout(done, 300));
    parent.kill("SIGKILL");
    const isAlive = () => {
      try {
        return process.kill(child, 0);
      } catch {
        return false;
      }
    };
    assert.ok(isAlive());
    await vi.waitFor(() => assert.equal(isAlive(), false), { timeout: 8_000, interval: 50 });
  },
);

test("pattern: letters of any language, and an emoji as one character", () => {
  const texts = ["12 34", "p{L}", "é", "钥匙", "I like 😀😀", "foo-bar_baz"];
  const found = (source: string, ownProcess: boolean) =>
    scanRows(
      texts.map((text, i) => row(i, text)),
      {
        pattern: compiled(source),
        offset: 0,
        limit: 20,
        perRowChars: PATTERN_ROW_CHARS,
        deadlineAt: 1_000,
        now: forever,
        ownProcess,
      },
    ).hits.map((hit) => `${hit.row.rowid}:${hit.matches}`);
  for (const ownProcess of [false, true]) {
    const all = (source: string) => found(source, ownProcess);
    assert.deepEqual(all("^\\p{L}+$"), ["2:1", "3:1"]);
    assert.deepEqual(all("\\p{Script=Han}"), ["3:2"]);
    assert.deepEqual(all("\\u{1F600}"), ["4:2"]);
    assert.deepEqual(all("^.{9}$"), ["4:1"], "an emoji is one character");
    // Empty matches: in front of each emoji once, not twice at one place.
    assert.deepEqual(all("(?=\\u{1F600})"), ["4:2"]);
    assert.deepEqual(all("(?=.)(?<=like .*)"), ["4:2"]);
    // Escapes that only the older reading takes.
    assert.deepEqual(all("foo\\-bar\\_baz"), ["5:1"]);
    // Without the flag an emoji stays two characters, as it always was.
    assert.deepEqual(all("(?=[\\s\\S])|foo\\-bar")[4], "4:11");
    assert.deepEqual(all("p{L}"), ["1:1"]);
    assert.deepEqual(all("\\\\p{L}\\-|foo"), ["5:1"], "an escaped backslash in front");
  }
  // Both at once: said, not read as the text "p{L}".
  const mixed = compilePattern("\\p{L}\\-x", false);
  assert.match(mixed.ok ? "" : mixed.reason, /^Invalid pattern/);
});
