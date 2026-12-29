import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  PARALLEL_SUMMARIES,
  runCompaction,
  type CompactionSpanEntry,
} from "../src/compaction-engine.ts";
import type { ModelAnswer, ModelHost, Usage } from "../src/host.ts";
import {
  SUMMARIZER_FAILURE_CAP,
  SummarizerFailure,
  makeLlm,
  resetSummarizerState,
  type SummarizerConfig,
} from "../src/llm.ts";
import type { MetricsSink } from "../src/metrics.ts";
import { LcmStore, type PassStore, type SummaryNode } from "../src/store.ts";
import type { LlmComplete } from "../src/summarize.ts";
import { storedPass } from "./support/pass-outcome.ts";

const LEAF_CHARS = 12_000;

function spanOf(leaves: number): CompactionSpanEntry[] {
  return Array.from({ length: leaves }, (_, i) => ({
    entryId: `e${i}`,
    role: "user" as const,
    text: `<<${i}>>${"x".repeat(LEAF_CHARS - 10)}`,
  }));
}

function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A summarizer that tracks how many calls overlap. `delay` decides who answers
 * first, so a test can make the oldest chunk the last one stored. */
function overlapping(answer: (body: string) => string, delay: (body: string) => number) {
  const seen = { active: 0, peak: 0, calls: 0 };
  const llm: LlmComplete = async (_prompt, body) => {
    seen.calls++;
    seen.active++;
    seen.peak = Math.max(seen.peak, seen.active);
    await tick(delay(body));
    seen.active--;
    return answer(body);
  };
  return { llm, seen };
}

const chunkOf = (body: string): number => Number(/<<(\d+)>>/.exec(body)?.[1] ?? -1);
const isLeaf = (body: string): boolean => body.includes("[user]");
/** Oldest chunk slowest: storage order is the reverse of conversation order. */
const oldestLast = (body: string): number => (isLeaf(body) ? 24 - (chunkOf(body) % 4) * 6 : 1);

function spans(nodes: readonly SummaryNode[]): string[] {
  return nodes
    .map((n) => `${n.depth}:${n.firstEntryId}..${n.lastEntryId}`)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

test("engine: leaves are summarized side by side, up to the limit", async () => {
  const store = new LcmStore(":memory:");
  const { llm, seen } = overlapping((body) => `leaf <<${chunkOf(body)}>>`, oldestLast);
  const outcome = await storedPass(store, { span: spanOf(10), targetTokens: 100_000 }, llm);
  assert.equal(seen.peak, PARALLEL_SUMMARIES);
  assert.equal(seen.calls, 10, "one call per leaf");
  assert.deepEqual(
    outcome.leafSummaryIds.map((id) => store.getSummary(id)?.firstEntryId),
    ["e0", "e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9"],
  );
  assert.deepEqual(
    [...outcome.summaryText.matchAll(/<<(\d+)>>/g)].map((m) => Number(m[1])),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    "the memory reads in conversation order",
  );
  store.close();
});

test("engine: a summary's children read in conversation order whichever answered first", async () => {
  const store = new LcmStore(":memory:");
  const { llm } = overlapping(
    (body) => (isLeaf(body) ? `leaf <<${chunkOf(body)}>> ${"y".repeat(400)}` : "parent"),
    oldestLast,
  );
  const outcome = await storedPass(store, { span: spanOf(8), targetTokens: 300 }, llm);
  const parent = outcome.condensedSummaryIds[0];
  assert.ok(parent !== undefined);
  const children = store.childSummaryIds(parent);
  assert.notDeepEqual(
    children,
    [...children].sort((a, b) => a - b),
    "the fixture stores children out of order, so the claim below is not incidental",
  );
  assert.deepEqual(
    children.map((id) => store.getSummary(id)?.firstEntryId),
    ["e0", "e1", "e2", "e3", "e4", "e5", "e6", "e7"],
  );
  store.close();
});

for (const targetTokens of [200, 20]) {
  test(`engine: groups of one level condense side by side into the serial tree, target ${targetTokens}`, async () => {
    const store = new LcmStore(":memory:");
    const parents = { active: 0, peak: 0 };
    const llm: LlmComplete = async (_prompt, body) => {
      if (isLeaf(body)) return `leaf <<${chunkOf(body)}>> ${"y".repeat(400)}`;
      parents.active++;
      parents.peak = Math.max(parents.peak, parents.active);
      await tick(body.includes("<<0>>") ? 20 : 5);
      parents.active--;
      return `parent ${"z".repeat(400)}`;
    };
    const outcome = await storedPass(store, { span: spanOf(19), targetTokens }, llm);
    assert.equal(parents.peak, 3, "two full groups and the remainder of nineteen leaves");
    const condensed = store.allSummaries().filter((n) => n.depth > 0);
    assert.deepEqual(spans(condensed), ["1:e0..e7", "1:e8..e15", "1:e16..e18", "2:e0..e18"]);
    assert.deepEqual(
      outcome.condensedSummaryIds.map((id) => store.getSummary(id)?.firstEntryId),
      ["e0", "e8", "e16", "e0"],
      "ids come back in conversation order, though the oldest group answered last",
    );
    const top = condensed.find((n) => n.depth === 2);
    assert.ok(top);
    assert.deepEqual(
      store.childSummaryIds(top.id).map((id) => store.getSummary(id)?.depth),
      [1, 1, 1],
      "the top node waits for the text of the three it covers",
    );
    store.close();
  });
}

test("engine: a group the first one makes unnecessary is not condensed", async () => {
  const store = new LcmStore(":memory:");
  const { llm } = overlapping(
    (body) => (isLeaf(body) ? `leaf ${"y".repeat(1200)}` : "parent"),
    () => 1,
  );
  const outcome = await storedPass(store, { span: spanOf(16), targetTokens: 3_500 }, llm);
  assert.deepEqual(spans(store.allSummaries().filter((n) => n.depth > 0)), ["1:e0..e7"]);
  assert.equal(outcome.condensedSummaryIds.length, 1);
  store.close();
});

test("engine: a group another live run is writing ends the pass instead of repeating it", async () => {
  const store = new LcmStore(":memory:");
  const span = spanOf(4);
  const leaf: LlmComplete = async (_prompt, body) => `leaf <<${chunkOf(body)}>> ${"y".repeat(400)}`;
  await storedPass(store, { span, targetTokens: 100_000 }, leaf);
  const leaves = store.frontier("e0", "e3");
  assert.equal(leaves.length, 4);
  const other = store.openRun({ session: "other" });
  store.forRun(other.token).insertSummary({
    kind: "condensed",
    text: "the other run's parent",
    tokens: 6,
    depth: 1,
    firstEntryId: "e0",
    lastEntryId: "e3",
    childSummaryIds: leaves.map((n) => n.id),
  });
  const ours = store.openRun({ session: "ours" });
  const rows: Array<Record<string, unknown>> = [];
  let calls = 0;
  const llm: LlmComplete = Object.assign(
    async () => {
      // A pass that repeats the group would never end; closing the store ends it.
      if (++calls > 5) store.close();
      return "parent";
    },
    { metrics: (row: object) => void rows.push({ ...row }) },
  );
  const outcome = await runCompaction(store.forRun(ours.token), { span, targetTokens: 200 }, llm);
  assert.equal(calls, 1);
  assert.equal(outcome.kind, "stored");
  assert.equal(rows.find((r) => r.kind === "condensation-stalled")?.reason, "claimed");
  store.close();
});

test("engine: a failed store write waits for the calls in flight and starts no more", async () => {
  const store = new LcmStore(":memory:");
  const { llm, seen } = overlapping(
    (body) => `leaf <<${chunkOf(body)}>>`,
    (body) => (chunkOf(body) === 0 ? 1 : 20),
  );
  let writes = 0;
  const failing: PassStore = new Proxy(store as PassStore, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      if (key !== "insertSummary") return value.bind(target) as unknown;
      return (row: { firstEntryId: string }) => {
        writes++;
        if (row.firstEntryId === "e0") throw new Error("disk full");
        return Reflect.apply(value, target, [row]) as unknown;
      };
    },
  });
  await assert.rejects(
    runCompaction(failing, { span: spanOf(12), targetTokens: 100_000 }, llm),
    /disk full/,
  );
  assert.equal(seen.active, 0, "no call outlives the pass");
  assert.equal(seen.calls, PARALLEL_SUMMARIES, "nothing started after the failure");
  const settled = writes;
  await tick(40);
  assert.equal(writes, settled, "nothing is written once the pass has thrown");
  store.close();
});

interface GateHost {
  readonly host: ModelHost<string>;
  readonly seen: { active: number; peak: number; calls: number; order: string[] };
}

function gateHost(
  reply: (active: number, call: number) => ModelAnswer | Error,
  reasoning = false,
): GateHost {
  const seen: GateHost["seen"] = { active: 0, peak: 0, calls: 0, order: [] };
  const ref = { key: "s/session", reasoning, model: "s/session" };
  return {
    seen,
    host: {
      notices: { kind: "none" },
      session: () => ref,
      find: () => undefined,
      async complete(_ref, request) {
        const call = ++seen.calls;
        seen.order.push(/<conversation>\n(.*?)-/.exec(request.prompt)?.[1] ?? "");
        seen.active++;
        seen.peak = Math.max(seen.peak, seen.active);
        await tick(2);
        const answer = reply(seen.active, call);
        await tick(2);
        seen.active--;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
}

function usage(input: number): Usage {
  return {
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

const answered = (input = 0): ModelAnswer => ({
  outcome: "answer",
  text: "summary",
  stop: "stop",
  usage: usage(input),
});

function completer(host: ModelHost<string>, config: SummarizerConfig = {}, sink?: MetricsSink) {
  resetSummarizerState();
  const llm = makeLlm(host, config, {
    session: "sess-gate",
    span: { firstEntryId: "g0", lastEntryId: "g9" },
    sink: sink ?? (() => {}),
  });
  assert.ok(llm);
  return llm;
}

const body = (name: string, tokens = 1_000): string => `${name}-${"x".repeat(tokens * 4)}`;

test("llm: calls that might not fit the pass budget together wait instead of being refused", async () => {
  const { host, seen } = gateHost(() => answered(500));
  const llm = completer(host, { summarizerTokensPerPass: 3_000 });
  const results = await Promise.allSettled(["a", "b", "c", "d"].map((n) => llm("s", body(n), 100)));
  assert.deepEqual(
    results.map((r) => r.status),
    ["fulfilled", "fulfilled", "fulfilled", "fulfilled"],
    "four calls that one at a time all fit",
  );
  assert.equal(seen.peak, 2, "only two estimates fit the budget at once");
  assert.deepEqual(seen.order, ["a", "b", "c", "d"], "a waiting call keeps its place");
});

test("llm: a large waiting call is not overtaken by a small one", async () => {
  const { host, seen } = gateHost(() => answered(100));
  const llm = completer(host, { summarizerTokensPerPass: 5_000 });
  await Promise.all([
    llm("s", body("a", 3_000), 100),
    llm("s", body("big", 3_000), 100),
    llm("s", body("c", 500), 100),
  ]);
  assert.deepEqual(seen.order, ["a", "big", "c"]);
});

test("llm: calls in flight hold room for the thinking a reasoning model is allowed", async () => {
  const { host, seen } = gateHost(() => answered(4_500), true);
  const llm = completer(host, { summarizerTokensPerPass: 5_000 });
  const results = await Promise.allSettled(["a", "b", "c"].map((n) => llm("s", body(n), 100)));
  assert.deepEqual(
    results.map((r) => r.status),
    ["fulfilled", "rejected", "rejected"],
  );
  assert.equal(seen.calls, 1, "one at a time the first call spends the budget");
});

for (const odd of [Number.NaN, Number.POSITIVE_INFINITY]) {
  test(`llm: an output cap of ${odd} does not leave the pass serial`, async () => {
    const { host, seen } = gateHost(() => answered());
    const llm = completer(host, {
      summarizerTokensPerCall: Number.POSITIVE_INFINITY,
      summarizerTokensPerPass: Number.POSITIVE_INFINITY,
    });
    await llm("s", body("a"), odd);
    await Promise.all([llm("s", body("b"), 100), llm("s", body("c"), 100)]);
    assert.equal(seen.peak, 2);
  });
}

test("llm: a call refused for its size is not company for the one in flight", async () => {
  const { host, seen } = gateHost(() => new Error("429 too many requests"));
  const rows: Array<Record<string, unknown>> = [];
  const llm = completer(host, { summarizerTokensPerCall: 2_000 }, (row) => rows.push({ ...row }));
  const results = await Promise.allSettled([
    llm("s", body("a"), 100),
    llm("s", body("huge", 5_000), 100),
  ]);
  assert.ok(results.every((r) => r.status === "rejected"));
  assert.equal(seen.calls, 1);
  assert.equal(rows.filter((r) => r.kind === "summarizer-serialized").length, 0);
});

test("llm: spend from calls in flight still refuses the call that cannot fit", async () => {
  const { host, seen } = gateHost(() => answered(1_500));
  const llm = completer(host, { summarizerTokensPerPass: 3_000 });
  const results = await Promise.allSettled(["a", "b", "c"].map((n) => llm("s", body(n), 100)));
  assert.deepEqual(
    results.map((r) => r.status),
    ["fulfilled", "fulfilled", "rejected"],
  );
  assert.equal(seen.calls, 2);
});

for (const reason of ["429 too many requests", "503 unavailable", "timed out", "odd failure"]) {
  test(`llm: "${reason}" from overlapping calls is asked again alone, and the pass turns serial`, async () => {
    const { host, seen } = gateHost((active) => (active > 1 ? new Error(reason) : answered()));
    const rows: Array<Record<string, unknown>> = [];
    const llm = completer(host, {}, (row) => rows.push({ ...row }));
    const first = await Promise.all(["a", "b", "c", "d"].map((n) => llm("s", body(n), 100)));
    assert.deepEqual(first, ["summary", "summary", "summary", "summary"]);
    seen.peak = 0;
    await Promise.all(["e", "f", "g"].map((n) => llm("s", body(n), 100)));
    assert.equal(seen.peak, 1, "the rest of the pass runs one call at a time");
    assert.equal(rows.filter((r) => r.kind === "summarizer-serialized").length, 1);
    assert.equal(rows.filter((r) => r.kind === "summarizer-capped").length, 0);
  });
}

test("llm: a limit the pass brought on itself does not move it to the fallback model", async () => {
  resetSummarizerState();
  const asked: string[] = [];
  let active = 0;
  const ref = (key: string) => ({ key, reasoning: false, model: key });
  const llm = makeLlm(
    {
      notices: { kind: "none" },
      session: () => ref("costly/session"),
      find: (wanted) => ref(`${wanted.provider}/${wanted.id}`),
      async complete(model) {
        asked.push(model.key);
        active++;
        await tick(2);
        const crowded = active > 1;
        await tick(2);
        active--;
        if (crowded) throw new Error("429 too many requests");
        return answered();
      },
    },
    { summarizer: "cheap/one" },
    { session: "sess-gate", span: { firstEntryId: "g0", lastEntryId: "g9" }, sink: () => {} },
  );
  assert.ok(llm);
  await Promise.all(["a", "b", "c", "d"].map((n) => llm("s", body(n), 100)));
  assert.deepEqual([...new Set(asked)], ["cheap/one"]);
});

test("llm: a failure that overlap cannot explain is not asked again", async () => {
  const { host, seen } = gateHost(() => new Error("401 unauthorized"));
  const llm = completer(host);
  const results = await Promise.allSettled(["a", "b"].map((n) => llm("s", body(n), 100)));
  assert.deepEqual(
    results.map((r) => r.status),
    ["rejected", "rejected"],
  );
  assert.equal(seen.calls, 2);
});

test("llm: a dead provider costs one overlapping round more than the failure cap", async () => {
  const { host, seen } = gateHost(() => new Error("Free usage limit reached"));
  const llm = completer(host);
  const results = await Promise.allSettled(
    Array.from({ length: PARALLEL_SUMMARIES }, (_, i) => llm("s", body(`c${i}`), 100)),
  );
  assert.ok(results.every((r) => r.status === "rejected"));
  assert.equal(seen.calls, PARALLEL_SUMMARIES + SUMMARIZER_FAILURE_CAP);
  await assert.rejects(llm("s", body("late"), 100), (error: unknown) => {
    assert.ok(error instanceof SummarizerFailure);
    return error.category === "capped";
  });
  assert.equal(seen.calls, PARALLEL_SUMMARIES + SUMMARIZER_FAILURE_CAP);
});
