import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { test } from "vite-plus/test";

import { runCompaction } from "../src/compaction-engine.ts";
import { checkIntegrity } from "../src/integrity.ts";
import { LcmStore } from "../src/store.ts";
import type { LlmComplete } from "../src/summarize.ts";
import { passInProcess } from "./support/run-holder.ts";

const idOf = (n: number) => `m${n}`;
const textOf = (n: number) => `message ${n}. ${"x".repeat(400)}`;
const range = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, i) => first + i);

function storeOf(messages: number): LcmStore {
  const store = new LcmStore(":memory:");
  for (const n of range(1, messages)) {
    store.insertMessage({
      entryId: idOf(n),
      role: "user",
      text: textOf(n),
      tokens: 100,
      timestamp: 0,
    });
  }
  return store;
}

function leaf(store: Pick<LcmStore, "insertSummary">, held: number[]): number {
  return store.insertSummary({
    kind: "leaf",
    text: `leaf ${held.join()}`,
    tokens: 5,
    depth: 0,
    firstEntryId: idOf(held[0]!),
    lastEntryId: idOf(held.at(-1)!),
    messageIds: held,
  }).id;
}

function parent(store: LcmStore, children: number[], first: number, last: number): number {
  return store.insertSummary({
    kind: "condensed",
    text: `parent ${first}..${last}`,
    tokens: 5,
    depth: 1,
    firstEntryId: idOf(first),
    lastEntryId: idOf(last),
    childSummaryIds: children,
  }).id;
}

/** Answers with the numbers of the messages it was given, and of the summaries
 * those numbers are in, so that a text says what it is about. */
const summarizer = (seen = { calls: 0 }): LlmComplete =>
  Object.assign(
    async (_prompt: string, conversation: string) => {
      seen.calls++;
      return `about ${told(conversation).join()}`;
    },
    { metrics: () => undefined },
  );

function told(text: string): number[] {
  const numbers = [...text.matchAll(/message (\d+)\.|(?:about|leaf) ([\d,]+)/g)].flatMap((m) =>
    (m[1] ?? m[2]!).split(",").map(Number),
  );
  return [...new Set(numbers)].sort((a, b) => a - b);
}

interface PassOptions {
  target?: number;
  leaf?: number;
  from?: number;
  llm?: LlmComplete;
}

async function openPass(store: LcmStore, first: number, last: number, opts: PassOptions = {}) {
  const { token } = store.openRun();
  const outcome = await runCompaction(
    store.forRun(token),
    {
      span: range(first, last).map((n) => ({ entryId: idOf(n), role: "user", text: textOf(n) })),
      targetTokens: opts.target ?? 4_000,
      ...(opts.from === undefined ? {} : { frontierFrom: idOf(opts.from) }),
    },
    opts.llm ?? summarizer(),
    { leafChunkTokens: opts.leaf ?? 220 },
  );
  return { token, text: outcome.kind === "stored" ? outcome.summaryText : "" };
}

/** What the shown summaries hold, message by message. */
const shown = (store: LcmStore, last: number, first = 1) =>
  store
    .frontier(idOf(first), idOf(last))
    .flatMap((node) => store.coveredMessageIds(node.id))
    .sort((a, b) => a - b);
const once = (ids: number[]) => [...new Set(ids)];
const rows = (store: LcmStore) =>
  store.allSummaries().map((node) => [node.id, node.text, store.coveredMessageIds(node.id)]);

/** The shapes an older version left behind. */
const SHAPES: Record<string, { messages: number; build: (store: LcmStore) => void }> = {
  "a leaf around another leaf": {
    messages: 6,
    build: (store) => {
      leaf(store, [1, 2, 5, 6]);
      leaf(store, [3, 4]);
    },
  },
  "a leaf around another leaf, under a parent": {
    messages: 8,
    build: (store) => {
      leaf(store, [3, 4]);
      parent(store, [leaf(store, [1, 2, 5, 6]), leaf(store, [7, 8])], 1, 8);
    },
  },
  "a parent across a leaf it does not know": {
    messages: 6,
    build: (store) => {
      parent(store, [leaf(store, [1, 2]), leaf(store, [5, 6])], 1, 6);
      leaf(store, [3, 4]);
    },
  },
  "parents of parents": {
    messages: 12,
    build: (store) => {
      const inner = parent(store, [leaf(store, [1, 2]), leaf(store, [5, 6])], 1, 6);
      leaf(store, [3, 4]);
      const outer = parent(store, [inner, leaf(store, [7, 8])], 1, 8);
      parent(store, [outer, leaf(store, [9, 10, 11, 12])], 1, 12);
    },
  },
  "two leaves inside one, and one that shares a message": {
    messages: 9,
    build: (store) => {
      leaf(store, [1, 4, 7]);
      leaf(store, [2, 3]);
      leaf(store, [5, 6, 7, 8, 9]);
    },
  },
};

for (const [name, { messages, build }] of Object.entries(SHAPES)) {
  test(`hidden: ${name}, and every message is shown without a call`, async () => {
    const store = storeOf(messages);
    build(store);
    const before = rows(store);
    assert.deepEqual(once(shown(store, messages)), range(1, messages));
    const seen = { calls: 0 };
    const pass = await openPass(store, 1, messages, { llm: summarizer(seen) });
    store.commitRun(pass.token);
    assert.equal(seen.calls, 0);
    assert.deepEqual(rows(store), before, "no summary is changed or dropped");
    assert.equal(checkIntegrity(store).findings.length, 0);
    store.close();
  });

  test(`hidden: ${name}, and condensed no message is lost`, async () => {
    const store = storeOf(messages + 4);
    build(store);
    const kept = rows(store);
    const pass = await openPass(store, 1, messages + 4, { target: 5 });
    store.commitRun(pass.token);
    assert.deepEqual(once(shown(store, messages + 4)), range(1, messages + 4));
    assert.deepEqual(rows(store).slice(0, kept.length), kept);
    assert.equal(checkIntegrity(store).findings.length, 0);
    store.close();
  });
}

test("hidden: a summary inside another one is left out when that one holds the same messages", () => {
  const store = storeOf(6);
  const around = leaf(store, [1, 2, 3, 4, 5]);
  leaf(store, [2, 3]);
  const over = leaf(store, [4, 5, 6]);
  const ids = (of: LcmStore) => of.frontier("m1", "m6").map((node) => node.id);
  assert.deepEqual(ids(store), [around, over]);

  const deeper = storeOf(6);
  const outer = leaf(deeper, [1, 4, 5, 6]);
  const inner = leaf(deeper, [2, 3]);
  leaf(deeper, [3]);
  leaf(deeper, [4, 5]);
  assert.deepEqual(ids(deeper), [outer, inner]);
  deeper.close();
  assert.deepEqual(
    [...store.holders(store.frontier("m1", "m6"))],
    [...range(1, 5).map((row) => [row, 0]), [6, 1]],
    "a message of two summaries counts for the first",
  );
  store.close();
});

test("hidden: a parent of summaries that lie in one another ends where the last of them does", async () => {
  const store = storeOf(6);
  const group = [leaf(store, [1, 2, 5, 6]), leaf(store, [3, 4])];
  store.commitRun((await openPass(store, 1, 6, { target: 5 })).token);
  const [top, ...others] = store.frontier("m1", "m6");
  assert.deepEqual(others, []);
  assert.deepEqual([top!.firstEntryId, top!.lastEntryId], ["m1", "m6"]);
  assert.deepEqual(store.childSummaryIds(top!.id), group);
  assert.deepEqual(told(top!.text), range(1, 6));
  store.close();
});

test("hidden: a parent around another one is not asked to be its own parent", async () => {
  const store = storeOf(6);
  parent(store, [leaf(store, [1, 2]), leaf(store, [5, 6])], 1, 6);
  parent(store, [leaf(store, [3]), leaf(store, [4])], 3, 4);
  const before = rows(store);
  const seen = { calls: 0 };
  store.commitRun((await openPass(store, 1, 6, { target: 5, llm: summarizer(seen) })).token);
  assert.equal(seen.calls, 0);
  assert.deepEqual(rows(store), before);
  store.close();
});

/** One pass over the whole store, where every summary has about 300 tokens and the
 * budget is 1,500. Says what the host gets to read. */
const BODY = "s".repeat(1_200);
async function budgeted(store: LcmStore, messages: number) {
  for (const { id } of store.allSummaries()) store.updateSummaryText(id, BODY, 300);
  let calls = 0;
  const refused: unknown[] = [];
  const llm: LlmComplete = Object.assign(async () => (calls++, BODY), {
    metrics: (row: object) => {
      if ("kind" in row && row.kind === "summary-skipped-existing") refused.push(row);
    },
  });
  const { text, token } = await openPass(store, 1, messages, { target: 1_500, leaf: 1_100, llm });
  store.commitRun(token);
  const named = [...text.matchAll(/summary #(\d+)/g)].flatMap((m) =>
    store.coveredMessageIds(Number(m[1])),
  );
  assert.deepEqual(
    once(named).sort((a, b) => a - b),
    range(1, messages),
    "every message is told",
  );
  assert.deepEqual(refused, [], "no summary is paid for and refused");
  for (const node of store.allSummaries()) {
    for (const id of store.childSummaryIds(node.id)) {
      assert.ok(store.getSummary(id)!.depth < node.depth, `#${node.id} is above #${id}`);
    }
  }
  assert.ok(text.length <= 1_500 * 4 * 2, `${text.length} characters`);
  return { calls, sent: store.frontier("m1", idOf(messages)).length };
}

test("hidden: summaries inside others do not keep their neighbours from merging", async () => {
  for (const count of [1, 2, 6, 11, 14, 60]) {
    const store = storeOf(6 * count + 10);
    for (let at = 1; at < 6 * count; at += 6) {
      leaf(store, [at + 2, at + 3]);
      parent(store, [leaf(store, [at, at + 1]), leaf(store, [at + 4, at + 5])], at, at + 5);
    }
    const { sent } = await budgeted(store, 6 * count + 10);
    assert.ok(sent <= 5, `${count} inside: ${sent} summaries are sent`);
    assert.equal((await budgeted(store, 6 * count + 10)).calls, 0, "a second pass is free");
    store.close();
  }
});

test("hidden: a parent whose span is taken is never asked for", async () => {
  // A leaf that begins where the parent does, and one that ends where it does.
  const store = storeOf(12);
  parent(store, [leaf(store, [1, 3]), leaf(store, [10, 12])], 1, 12);
  for (const held of [
    [1, 2],
    [4, 5],
    [6, 7],
    [8, 9],
    [11, 12],
  ])
    leaf(store, held);
  await budgeted(store, 12);
  assert.equal((await budgeted(store, 12)).calls, 0);
  store.close();
});

test("hidden: many summaries inside a single one merge with each other", async () => {
  const store = storeOf(40);
  parent(store, [leaf(store, [1, 2]), leaf(store, [39, 40])], 1, 40);
  for (let at = 3; at < 39; at += 3) leaf(store, [at, at + 1, at + 2]);
  const { sent } = await budgeted(store, 40);
  assert.ok(sent <= 5, `${sent} summaries are sent`);
  store.close();
});

test("hidden: however summaries lie in one another, what is sent stays within the budget", async () => {
  let seed = 7;
  const roll = (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit;
  for (let round = 0; round < 80; round++) {
    const messages = 40 + roll(160);
    const store = storeOf(messages);
    /** A summary over a range, with some of its messages in summaries inside it. */
    const fill = (first: number, last: number, depth: number): void => {
      const own: number[] = [];
      for (let n = first; n <= last; n++) {
        const size = 1 + roll(6);
        if (depth < 3 && n > first && n + size < last && roll(3) === 0) {
          fill(n, n + size, depth + 1);
          n += size;
        } else own.push(n);
      }
      // Outside they are all parents, which merge on their own.
      if (depth > 0 && roll(2) === 0) return void leaf(store, own);
      const half = 1 + roll(own.length);
      const parts = [own.slice(0, half), own.slice(half)].filter((part) => part.length > 0);
      parent(
        store,
        parts.map((part) => leaf(store, part)),
        first,
        last,
      );
    };
    for (let at = 1; at <= messages;) {
      const last = Math.min(messages, at + 1 + roll(24));
      if (roll(6) > 0) fill(at, last, 0);
      at = last + 1;
    }
    await budgeted(store, messages);
    assert.equal((await budgeted(store, messages)).calls, 0, `round ${round}`);
    store.close();
  }
});

test("hidden: a message in no summary inside an older one gets its own in the next pass", async () => {
  const store = storeOf(8);
  leaf(store, [1, 2, 4, 5]);
  const seen = { calls: 0 };
  // The host compacted after m5 long ago, so a pass starts at m6.
  const next = () => openPass(store, 6, 8, { from: 1, leaf: 600, llm: summarizer(seen) });
  const pass = await next();
  store.commitRun(pass.token);
  assert.equal(seen.calls, 2, "one for m3, one for m6 to m8");
  assert.deepEqual(told(pass.text), range(1, 8));
  assert.deepEqual(shown(store, 8), range(1, 8));
  store.commitRun((await next()).token);
  assert.equal(seen.calls, 2);
  store.close();
});

test("hidden: a dead summarizer costs no summary that is there", async () => {
  const store = storeOf(9);
  SHAPES["two leaves inside one, and one that shares a message"]!.build(store);
  const before = rows(store);
  const dead: LlmComplete = Object.assign(async () => Promise.reject(new Error("401")), {
    metrics: () => undefined,
  });
  store.commitRun((await openPass(store, 1, 9, { llm: dead })).token);
  assert.deepEqual(rows(store), before);
  store.close();
});

test("hidden: an answer covers its whole span when a summary reaches past the end", async () => {
  const store = storeOf(8);
  leaf(store, [1, 2, 3, 4, 5, 7]);
  leaf(store, [5, 6, 7, 8]);
  assert.deepEqual(told((await openPass(store, 1, 7)).text), range(1, 8), "m6 is in the second");

  const under = storeOf(8);
  parent(under, [leaf(under, [1, 2, 3, 4]), leaf(under, [5, 6, 7, 8])], 1, 8);
  assert.match((await openPass(under, 1, 6)).text, /parent 1\.\.8/);
  store.close();
  under.close();
});

test("hidden: a request takes a summary that reaches in, not one that reaches out", () => {
  const store = storeOf(10);
  const into = leaf(store, [1, 2, 3, 4]);
  const within = leaf(store, [5, 6]);
  const out = leaf(store, [7, 8, 9, 10]);
  const ids = (nodes: Array<{ id: number }>) => nodes.map((node) => node.id);
  assert.deepEqual(ids(store.frontier("m3", "m8")), [within]);
  assert.deepEqual(ids(store.readyFrontier("m3", "m8")), [into, within]);
  assert.deepEqual(ids(store.frontierAcross("m3", "m8")), [into, within, out]);
  assert.deepEqual(ids(store.readyFrontier("m5", "m8")), [within]);
  store.close();
});

test("hidden: a host that compacts next to a running pass gets every message", async () => {
  const store = storeOf(7);
  leaf(store, [1, 2, 5, 6]);
  leaf(store, [3, 4]);
  const other = store.openRun();
  leaf(store.forRun(other.token), [7]);
  const pass = await openPass(store, 1, 7);
  store.commitRun(pass.token);
  assert.deepEqual(told(pass.text), range(1, 7));
  // The other pass fails after the host has dropped the messages for good.
  store.abandonRun(other.token);
  assert.deepEqual(shown(store, 7), range(1, 7));
  store.close();
});

test("hidden: the text of a running pass is there once, whenever that one commits", async () => {
  const store = storeOf(4);
  const other = store.openRun();
  leaf(store.forRun(other.token), [1, 2]);
  const llm: LlmComplete = Object.assign(
    async (_prompt: string, conversation: string) => {
      if (told(conversation).includes(3)) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        store.commitRun(other.token);
      }
      return `about ${told(conversation).join()}`;
    },
    { metrics: () => undefined },
  );
  const pass = await openPass(store, 1, 4, { llm });
  store.commitRun(pass.token);
  assert.deepEqual(pass.text.match(/leaf 1,2|about 3,4/g), ["leaf 1,2", "about 3,4"]);
  assert.deepEqual(shown(store, 4), range(1, 4));
  store.close();
});

test("hidden: what another pass stores while the model runs leaves no message out", async () => {
  const store = storeOf(6);
  const between = [[3, 4], [2]];
  const llm: LlmComplete = Object.assign(
    async (_prompt: string, conversation: string) => {
      const held = between.shift();
      if (held) leaf(store, held);
      return `about ${told(conversation).join()}`;
    },
    { metrics: () => undefined },
  );
  const pass = await openPass(store, 1, 6, { leaf: 2_000, llm });
  store.commitRun(pass.token);
  assert.deepEqual(told(pass.text), range(1, 6));
  assert.deepEqual(shown(store, 6), range(1, 6));
  assert.ok(pass.text.includes("about 1,5,6"), "one leaf for what is left");
  store.close();
});

/** The checked-in store that the published 0.1.6 filled, 40 messages. */
function publishedStore(): string {
  const path = join(mkdtempSync(join(tmpdir(), "lcm-hidden-")), "store.db");
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL("./fixtures/store-0.1.6.sql", import.meta.url), "utf8"));
  db.close();
  return path;
}

test("hidden: a store of the published 0.1.6 shows all it holds as soon as it is opened", async () => {
  const store = new LcmStore(publishedStore());
  const before = rows(store);
  // 0.1.6 hid m5, m6, m20 and m21. These have no summary yet.
  const missing = [13, 14, 15, 39, 40];
  assert.deepEqual(
    once(shown(store, 40)),
    range(1, 40).filter((n) => !missing.includes(n)),
  );
  const seen = { calls: 0 };
  const pass = () => openPass(store, 1, 40, { leaf: 3_000, llm: summarizer(seen) });
  store.commitRun((await pass()).token);
  assert.equal(seen.calls, 2);
  assert.deepEqual(once(shown(store, 40)), range(1, 40));
  assert.deepEqual(rows(store).slice(0, before.length), before);
  store.commitRun((await pass()).token);
  assert.equal(seen.calls, 2);
  store.close();
});

test("hidden: a second process that works on the same store, or dies there, hides nothing", async () => {
  const path = publishedStore();
  const store = new LcmStore(path);
  const before = rows(store);
  const killed = await passInProcess(path, 40);
  await killed.stop();
  assert.deepEqual(rows(store), before, "nobody sees a pass that did not commit");

  const other = await passInProcess(path, 40);
  store.commitRun((await openPass(store, 1, 40, { leaf: 3_000 })).token);
  assert.deepEqual(once(shown(store, 40)), range(1, 40), "the leaf of the other one is kept");
  await other.commit();
  assert.deepEqual(once(shown(store, 40)), range(1, 40));
  assert.equal(checkIntegrity(store).findings.length, 0);
  store.close();
});

test("hidden: whatever two passes do next to each other, each answer has every message", async () => {
  let seed = 11;
  const roll = (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit;
  let whole = 0;
  for (let round = 0; round < 60; round++) {
    const messages = 6 + roll(20);
    const store = storeOf(messages);
    const open: string[] = [];
    for (let step = 0; step < 8; step++) {
      if (open.length > 0 && roll(2) === 0) {
        const [token] = open.splice(roll(open.length), 1);
        if (roll(4) === 0) store.abandonRun(token!);
        else store.commitRun(token!);
        continue;
      }
      const first = 1 + roll(messages);
      const last = first + roll(messages - first + 1);
      const pass = await openPass(store, first, last, {
        target: [5, 60, 4_000][roll(3)]!,
        leaf: 110 * (1 + roll(4)),
      });
      open.push(pass.token);
      if (!pass.text.includes("[…truncated…]")) {
        whole++;
        const about = told(pass.text);
        const left = range(first, last).filter((n) => !about.includes(n));
        assert.deepEqual(left, [], `round ${round}, step ${step}, m${first}..m${last}`);
      }
    }
    for (const token of open) store.commitRun(token);
    store.commitRun((await openPass(store, 1, messages)).token);
    assert.deepEqual(once(shown(store, messages)), range(1, messages), `round ${round}`);
    store.close();
  }
  assert.ok(whole > 100, `${whole} answers`);
});
