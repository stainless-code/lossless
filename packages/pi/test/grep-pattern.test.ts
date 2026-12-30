import assert from "node:assert/strict";

import { redactSecrets } from "lossless-core";
import { grepView } from "lossless-core";
import { LcmStore } from "lossless-core";
import { ingestEntries } from "lossless-core";
import { PATTERN_ROW_CHARS } from "lossless-core";
import { test } from "vite-plus/test";

import { createGrepTool, type ToolResultShape } from "../src/tools/recall.ts";

function storeOf(texts: string[]): LcmStore {
  const s = new LcmStore(":memory:");
  ingestEntries(
    s,
    texts.map((text, i) => ({
      entryId: `e${String(i).padStart(2, "0")}`,
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text,
      timestamp: i,
    })),
  );
  return s;
}

function grepTool(s: LcmStore) {
  return createGrepTool({ store: () => s, session: () => "s1", redact: redactSecrets });
}

function textOf(r: ToolResultShape): string {
  return r.content[0]!.text;
}

test("grep pattern: punctuation matches where the token index cannot", async () => {
  const s = storeOf([
    "the header [lcm:summary #12 depth 0 span e1..e9] is in context",
    "call state.getCommitState() before the swap",
    "state.getCommitState is called without parentheses elsewhere",
  ]);
  const tool = grepTool(s);
  // The index cannot tell `getCommitState()` from `getCommitState`: it tokenizes
  // the punctuation away, so both rows answer the query and only the pattern can
  // demand the call, and the parentheses with it.
  const query = await tool.execute("t", { query: "getCommitState" });
  assert.equal(textOf(query).split("\n")[0], "Found 2 match(es):");
  const pattern = await tool.execute("t", { pattern: "getCommitState\\(\\)" });
  assert.equal(
    textOf(pattern).split("\n")[0],
    "Pattern match(es) 1..1 in 3 stored message(s) scanned:",
  );
  assert.match(textOf(pattern), /^\[e01 \(assistant\)\] call state\.getCommitState\(\)/m);

  // A pointer's punctuation is not a token at all, and a span's dots are not a
  // query the index can express.
  const pointer = await tool.execute("t", { pattern: "lcm:summary #12" });
  assert.match(textOf(pointer), /^\[e00 \(user\)\]/m);
  assert.equal(pointer.details.hits, 1);
  assert.equal(pointer.details.stopped, "end");
  const dots = await tool.execute("t", { pattern: "e1\\.\\.e9" });
  assert.equal(dots.details.hits, 1);
  s.close();
});

test("grep pattern: a needle past the 100,000-character index is found", async () => {
  const needle = "PAST_THE_PREFIX";
  const long = `${"x".repeat(150_000)}${needle}${"y".repeat(1_000)}`;
  const s = storeOf([long, "short row"]);
  const tool = grepTool(s);
  const indexed = await tool.execute("t", { query: "PAST_THE_PREFIX" });
  assert.equal(
    textOf(indexed).split("\n")[0],
    "The index has no match. Found 1 in the text itself, also inside longer words:",
  );
  const scanned = await tool.execute("t", { pattern: needle });
  assert.equal(
    textOf(scanned).split("\n")[0],
    "Pattern match(es) 1..1 in 2 stored message(s) scanned:",
  );
  assert.match(textOf(scanned), /^\[e00 \(user\)\] x+/m);
  assert.equal(scanned.details.hits, 1);
  s.close();
});

test("grep pattern: no hits says what was scanned, not nothing", async () => {
  const s = storeOf(["alpha", "beta", "gamma"]);
  const r = await grepTool(s).execute("t", { pattern: "delta" });
  assert.equal(textOf(r), 'No matches for pattern "delta" in 3 stored message(s) scanned.');
  assert.deepEqual(r.details, { hits: 0, offset: 0, stopped: "end" });
  s.close();
});

test("grep pattern: a row longer than the cap is marked, and the footer counts it", async () => {
  const long = `${"z".repeat(PATTERN_ROW_CHARS + 5_000)}needle`;
  const s = storeOf([long]);
  const r = await grepTool(s).execute("t", { pattern: "zzz" });
  assert.match(
    textOf(r),
    new RegExp(`\\[lcm:scan-partial ${PATTERN_ROW_CHARS} of ${long.length} chars\\]`),
  );
  assert.equal(r.details.partialRows, 1);
  s.close();
});

test("grep pattern: pages, and the footer says more exist rather than counting them", async () => {
  const s = storeOf(Array.from({ length: 5 }, (_, i) => `hit ${i}`));
  const tool = grepTool(s);
  const first = await tool.execute("t", { pattern: "hit", limit: 2 });
  assert.deepEqual(
    textOf(first)
      .split("\n")
      .filter((l) => l.startsWith("["))
      .map((l) => l.slice(1, 4)),
    ["e00", "e01"],
  );
  assert.match(textOf(first), /… more matches exist; pass offset 2 for the next page\./);
  assert.equal(first.details.hits, 2);
  const second = await tool.execute("t", { pattern: "hit", limit: 2, offset: 2 });
  assert.deepEqual(
    textOf(second)
      .split("\n")
      .filter((l) => l.startsWith("["))
      .map((l) => l.slice(1, 4)),
    ["e02", "e03"],
  );
  const last = await tool.execute("t", { pattern: "hit", limit: 2, offset: 4 });
  assert.doesNotMatch(textOf(last), /more matches exist/);
  assert.equal(last.details.hits, 1);
  s.close();
});

test("grep query: offset pages the ranked hits and the header reports the total", async () => {
  const s = storeOf(["hit a", "hit b", "hit c"]);
  const tool = grepTool(s);
  const all = await tool.execute("t", { query: "hit" });
  assert.equal(textOf(all).split("\n")[0], "Found 3 match(es):");
  assert.deepEqual(all.details, { hits: 3, offset: 0, total: 3 });
  const page = await tool.execute("t", { query: "hit", limit: 2, offset: 1 });
  assert.equal(textOf(page).split("\n")[0], "Match(es) 2..3 of 3:");
  assert.match(textOf(page), /^\[e01/m);
  assert.deepEqual(page.details, { hits: 2, offset: 1, total: 3 });
  s.close();
});

test("grep pattern: a deadline stop names where to resume, and after resumes there", () => {
  const s = storeOf(["alpha one", "alpha two", "alpha three"]);
  let clock = 0;
  const cut = grepView(s, redactSecrets, { pattern: "alpha", now: () => (clock += 200) });
  assert.ok(cut.ok);
  if (!cut.ok) return;
  assert.match(cut.text, /scanning stopped at 1000ms after 2 message\(s\)/);
  assert.equal(cut.details.hits, 2);
  assert.equal(cut.details.after, "e01");
  assert.match(cut.text, /pass after "e01" to continue/);

  const rest = grepView(s, redactSecrets, { pattern: "alpha", after: "e01" });
  assert.ok(rest.ok);
  if (!rest.ok) return;
  assert.equal(rest.details.hits, 1);
  assert.match(rest.text, /^\[e02/m);
  assert.equal(rest.details.stopped, "end");
  s.close();
});

// Bun gives up on `^(a+)+$` by itself after half a second and says that nothing matches,
// so there it never runs into the limit. The pattern tests of the core have one that does.
const givesUpItself = process.versions["bun"] !== undefined;
test.skipIf(givesUpItself)(
  "grep pattern: a slow pattern gives an answer about its limit after a second",
  async () => {
    const s = storeOf([`${"a".repeat(60)}!`, "aaa"]);
    const tool = grepTool(s);
    const cut = await tool.execute("t", { pattern: "^(a+)+$" });
    assert.match(
      textOf(cut),
      /message "e00" was not searched to its end.*pass after "e00" to go on/,
    );
    const rest = await tool.execute("t", { pattern: "^(a+)+$", after: "e00" });
    assert.equal(rest.details.hits, 1);
    s.close();
  },
);

test("grep pattern: following after finds every hit, wherever the time ran out", () => {
  const isHit = (i: number) => i % 97 === 0 || i === 200 || i === 201;
  const s = storeOf(
    Array.from({ length: 410 }, (_, i) => (isHit(i) ? `needle${i} needle${i}` : `row ${i}`)),
  );
  const hitsIn = (text: string) => [...text.matchAll(/^\[(e\d+) \(/gm)].map((m) => m[1]!);
  const all = grepView(s, redactSecrets, { pattern: "needle\\d+" });
  const every = hitsIn(all.text);
  assert.equal(every.length, 7);
  // The clock is read once for the call, for each page, each message and each match.
  // On Bun every call starts a process, so there not each number is tried.
  const step = process.versions["bun"] === undefined ? 1 : 31;
  for (let reads = 4; reads < 430; reads += step) {
    const found: string[] = [];
    let after: string | undefined;
    do {
      let left = reads;
      const page = grepView(s, redactSecrets, {
        pattern: "needle\\d+",
        now: () => (left-- > 0 ? 0 : 5_000),
        ...(after === undefined ? {} : { after }),
      });
      assert.ok(page.ok);
      found.push(...hitsIn(page.text));
      const next = page.details.after as string | undefined;
      assert.ok(next === undefined || next !== after, `no way forward with ${reads} reads`);
      after = next;
    } while (after !== undefined);
    assert.deepEqual(found, every, `with ${reads} reads`);
  }
  // No time at all is said as such, and nothing counts as searched.
  let left = 1;
  const none = grepView(s, redactSecrets, {
    pattern: "needle",
    now: () => (left-- > 0 ? 0 : 5_000),
  });
  assert.match(none.text, /nothing was searched.*run the same search again/);
  s.close();
});

test.skipIf(givesUpItself)(
  "grep pattern: a slow message behind a fast one is not passed over in silence",
  async () => {
    const s = storeOf(["aaa", `${"a".repeat(60)}!`, "aaaa"]);
    const tool = grepTool(s);
    const pattern = "^(a+)+$";
    const first = await tool.execute("t", { pattern });
    assert.match(textOf(first), /^\[e00 /m);
    assert.match(textOf(first), /after 1 message\(s\); pass after "e00" to continue/);
    const second = await tool.execute("t", { pattern, after: "e00" });
    assert.match(textOf(second), /message "e01" was not searched to its end/);
    const third = await tool.execute("t", { pattern, after: "e01" });
    assert.match(textOf(third), /^\[e02 /m);
    s.close();
  },
);

test("grep pattern: a later page that ran out of time says which offset is left", () => {
  const s = storeOf(Array.from({ length: 30 }, (_, i) => `hit ${i}`));
  const page = (reads: number, params: object) => {
    let left = reads;
    // Without a repeat in the pattern there is one read of the clock for each of these:
    // the call, the page, and then for each message and each match.
    const now = () => (left-- > 0 ? 0 : 5_000);
    return grepView(s, redactSecrets, { pattern: "hit", limit: 5, now, ...params }).text;
  };
  const seen: string[] = [];
  let rest: object = { offset: 10 };
  for (let calls = 0; calls < 20; calls++) {
    const text = page(9, rest);
    seen.push(...[...text.matchAll(/hit (\d+)/g)].map((m) => m[1]!));
    const [, after, offset] = /pass after "(e\d+)" and offset (\d+)/.exec(text) ?? [];
    if (after === undefined) break;
    rest = { after, offset: Number(offset) };
    if (offset === "0") break;
  }
  const { offset, ...others } = rest as { offset: number; after: string };
  assert.equal(offset, 0);
  seen.push(...[...page(1_000, others).matchAll(/hit (\d+)/g)].map((m) => m[1]!));
  assert.deepEqual(seen.slice(0, 5), ["10", "11", "12", "13", "14"]);
  s.close();
});

test("grep pattern: every hit is on exactly one page, over more rows than one read takes", async () => {
  const s = storeOf(Array.from({ length: 450 }, (_, i) => (i % 9 === 0 ? `hit ${i}` : `row ${i}`)));
  const tool = grepTool(s);
  const seen: string[] = [];
  for (let offset = 0; ; offset += 15) {
    const page = textOf(await tool.execute("t", { pattern: "hit", limit: 15, offset }));
    seen.push(...[...page.matchAll(/hit (\d+)/g)].map((m) => m[1]!));
    if (!page.includes("more matches exist")) break;
  }
  assert.deepEqual(
    seen,
    Array.from({ length: 50 }, (_, i) => String(i * 9)),
  );
  s.close();
});

test("grep: a search inside one summary finds its messages, wherever they are in the session", async () => {
  const s = storeOf(Array.from({ length: 600 }, (_, i) => `hit ${i}`));
  const inside = s.messagesInSpan("e500", "e509");
  const id = s.insertSummary({
    kind: "leaf",
    text: "ten messages near the end",
    tokens: 5,
    depth: 0,
    firstEntryId: "e500",
    lastEntryId: "e509",
    messageIds: inside.map((m) => m.id),
  }).id;
  const tool = grepTool(s);
  for (const search of [{ query: "hit" }, { pattern: "hit" }]) {
    const all = await tool.execute("t", { ...search, summary_id: id });
    assert.equal(all.details.hits, 10, JSON.stringify(search));
    const page = await tool.execute("t", { ...search, summary_id: id, limit: 4, offset: 8 });
    assert.equal(page.details.hits, 2, "the second page has the rest");
  }
  const counted = await tool.execute("t", { query: "hit", summary_id: id, limit: 4 });
  assert.equal(counted.details.total, 10);
  s.close();
});

test("grep query: pages of equal hits neither repeat nor skip one", async () => {
  const s = storeOf(Array.from({ length: 60 }, () => "the same words"));
  const tool = grepTool(s);
  const seen: string[] = [];
  for (let offset = 0; offset < 60; offset += 7) {
    const page = textOf(await tool.execute("t", { query: "words", limit: 7, offset }));
    seen.push(...[...page.matchAll(/^\[(e\d+)\]/gm)].map((m) => m[1]!));
  }
  assert.equal(seen.length, 60);
  assert.equal(new Set(seen).size, 60);
  s.close();
});

test("grep pattern: the parameter surface refuses what it cannot honor", async () => {
  const s = storeOf(["hit"]);
  const tool = grepTool(s);
  const both = await tool.execute("t", { query: "hit", pattern: "hit" });
  assert.equal(textOf(both), "Pass query or pattern, not both.");
  const neither = await tool.execute("t", {});
  assert.equal(neither.details.hits, undefined);
  assert.equal(textOf(neither), "Pass a query (FTS5) or a pattern (regular expression).");
  const bad = await tool.execute("t", { pattern: "(unclosed" });
  assert.match(textOf(bad), /^Invalid pattern/);
  const empty = await tool.execute("t", { pattern: "a*" });
  assert.match(textOf(empty), /matches the empty string/);
  const unknownAfter = await tool.execute("t", { pattern: "hit", after: "e99" });
  assert.equal(textOf(unknownAfter), "No stored message with entry id e99.");
  const afterWithQuery = await tool.execute("t", { query: "hit", after: "e00" });
  assert.match(textOf(afterWithQuery), /after resumes a pattern scan/);
  s.close();
});

test("grep pattern: a matched secret is masked before it is shown", async () => {
  const s = storeOf(["token ghp_0123456789012345678901234567890123ab here"]);
  const shown = textOf(await grepTool(s).execute("t", { pattern: "REDACTED" }));
  assert.match(shown, /\[REDACTED\]/);
  assert.doesNotMatch(shown, /ghp_0123/);
  // Whether a guess at a part of it is right is no answer either.
  for (const pattern of ["ghp_\\w+", "ghp_0", "ghp_9"]) {
    assert.match(textOf(await grepTool(s).execute("t", { pattern })), /^No matches for pattern/);
  }
  s.close();
});
