import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  ingestEntries,
  LcmStore,
  repairIntegrity,
  runCompaction,
  type SummaryNode,
} from "../src/index.ts";

const textOf = (i: number) => `mark${i}. ${"word ".repeat(300)}`;
const marksIn = (text: string) =>
  [...new Set(text.match(/mark\d+\b/g) ?? [])].map((mark) => Number(mark.slice(4)));
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A store of `count` messages, and a summarizer that repeats the marks it is given. */
function session(count: number, { targetTokens = 400, leafChunkTokens = 3_000 } = {}) {
  const store = new LcmStore(":memory:");
  const add = (from: number, to: number) =>
    ingestEntries(
      store,
      range(from, to).map((i) => ({
        entryId: `e${i}`,
        role: "user",
        text: textOf(i),
        timestamp: i,
      })),
    );
  add(0, count - 1);
  return {
    store,
    add,
    /** A pass over these messages. Answers which ones the summarizer was asked about. */
    async pass(...ids: number[]): Promise<number[]> {
      const asked: number[] = [];
      const span = ids.map((i) => ({ entryId: `e${i}`, role: "user" as const, text: textOf(i) }));
      const summarize = async (...request: unknown[]) => {
        const marks = marksIn(JSON.stringify(request));
        asked.push(...marks);
        return `about ${marks.map((mark) => `mark${mark}`).join(" ")}`;
      };
      const opts = { leafChunkTokens, maxChunks: 200 };
      await runCompaction(store, { span, targetTokens }, summarize, opts);
      return [...new Set(asked)].sort((a, b) => a - b);
    },
    undo: (...ids: number[]) =>
      store.setRemoved(
        ids.map((i) => `e${i}`),
        1,
      ),
    redo: (...ids: number[]) =>
      store.setRemoved(
        ids.map((i) => `e${i}`),
        null,
      ),
    /** The messages that the summaries for a request tell about. */
    told: (last: number) =>
      marksIn(
        store
          .readyFrontier("e0", `e${last}`)
          .map((node) => node.text)
          .join(" "),
      ).sort((a, b) => a - b),
    uncovered: (last: number) =>
      store.uncoveredMessagesInSpan("e0", `e${last}`).map((m) => Number(m.entryId.slice(1))),
  };
}

test("undone: a pass makes no summary of messages that were taken back", async () => {
  const s = session(12);
  s.undo(4, 5, 6, 7);
  assert.deepEqual(await s.pass(0, 1, 2, 3, 8, 9, 10, 11), [0, 1, 2, 3, 8, 9, 10, 11]);
  assert.deepEqual(s.told(11), [0, 1, 2, 3, 8, 9, 10, 11]);
  assert.deepEqual(s.uncovered(11), []);
  s.store.close();
});

test("undone: a summary of undone messages does not stand for anything, until they come back", async () => {
  const s = session(6);
  await s.pass(...range(0, 5));
  assert.deepEqual(s.told(5), range(0, 5));
  s.undo(...range(0, 5));
  assert.deepEqual(s.told(5), []);
  assert.deepEqual(s.uncovered(5), [], "what was undone needs no summary");
  s.redo(...range(0, 5));
  assert.deepEqual(s.told(5), range(0, 5));
  assert.deepEqual(await s.pass(...range(0, 5)), [], "and costs nothing when it is back");
  s.store.close();
});

test("undone: what is left of a mixed summary gets a new one", async () => {
  const s = session(8);
  await s.pass(...range(0, 5));
  s.undo(2, 3);
  assert.deepEqual(s.told(7), []);
  assert.deepEqual(s.uncovered(5), [0, 1, 4, 5], "nothing is lost: they are sent as they are");
  assert.deepEqual(await s.pass(0, 1, 4, 5), [0, 1, 4, 5]);
  assert.deepEqual(s.told(5), [0, 1, 4, 5]);
  assert.deepEqual(await s.pass(0, 1, 4, 5), [], "once is enough");
  // Back again, the old one stands for all of them, and the new ones say nothing more.
  s.redo(2, 3);
  assert.deepEqual(
    s.store.readyFrontier("e0", "e5").map((node) => marksIn(node.text)),
    [range(0, 5)],
  );
  assert.deepEqual(await s.pass(...range(0, 5)), []);
  s.store.close();
});

test("undone: the intact children of a parent stand in for it", async () => {
  const s = session(4);
  const leaf = (from: number, to: number) =>
    s.store.insertSummary({
      kind: "leaf",
      text: `about ${range(from, to)
        .map((i) => `mark${i}`)
        .join(" ")}`,
      tokens: 5,
      depth: 0,
      firstEntryId: `e${from}`,
      lastEntryId: `e${to}`,
      messageIds: range(from, to).map((i) => s.store.messageByEntryId(`e${i}`)!.id),
    }).id;
  const children = [leaf(0, 1), leaf(2, 3)];
  const parent = {
    kind: "condensed" as const,
    text: "about mark0 mark1 mark2 mark3",
    tokens: 5,
    depth: 1,
    firstEntryId: "e0",
    lastEntryId: "e3",
    childSummaryIds: children,
  };
  s.store.insertSummary(parent);
  assert.equal(s.store.readyFrontier("e0", "e3").length, 1);
  s.undo(2, 3);
  assert.deepEqual(s.told(3), [0, 1]);
  assert.deepEqual(s.uncovered(3), []);
  s.redo(2, 3);
  assert.deepEqual(
    s.store.readyFrontier("e0", "e3").map((node) => node.kind),
    ["condensed"],
  );
  s.store.close();
});

test("undone: a summary that counts for nothing makes room for one with the same ends", () => {
  const s = session(4);
  const insert = (...ids: number[]) =>
    s.store.insertSummary({
      kind: "leaf",
      text: `about ${ids.map((i) => `mark${i}`).join(" ")}`,
      tokens: 5,
      depth: 0,
      firstEntryId: "e0",
      lastEntryId: "e3",
      messageIds: ids.map((i) => s.store.messageByEntryId(`e${i}`)!.id),
    });
  insert(0, 1, 2, 3);
  assert.equal(insert(0, 3).created, false, "one that counts stays");
  s.undo(1, 2);
  assert.equal(insert(0, 3).created, true);
  assert.deepEqual(s.told(3), [0, 3]);
  s.redo(1, 2);
  assert.deepEqual(s.uncovered(3), [1, 2]);
  s.store.close();
});

test("undone: an outdated summary takes along what is built on it, at any height", () => {
  const s = session(8);
  const row = (i: number) => s.store.messageByEntryId(`e${i}`)!.id;
  const about = (ids: readonly number[]) => `about ${ids.map((i) => `mark${i}`).join(" ")}`;
  const insert = (depth: number, ids: number[], children: number[] = [], run?: string) =>
    s.store.insertSummary({
      kind: depth === 0 ? "leaf" : "condensed",
      text: about(ids),
      tokens: 5,
      depth,
      firstEntryId: `e${ids[0]}`,
      lastEntryId: `e${ids.at(-1)}`,
      ...(depth === 0 ? { messageIds: ids.map(row) } : { childSummaryIds: children }),
      ...(run === undefined ? {} : { run }),
    }).id;
  const [a, b, c] = [insert(0, range(0, 3)), insert(0, [4, 5]), insert(0, [6, 7])];
  const lower = insert(1, range(0, 5), [a, b]);
  insert(2, range(0, 7), [lower, c]);
  assert.deepEqual(s.told(7), range(0, 7));

  s.undo(1, 2);
  assert.deepEqual(s.told(7), [4, 5, 6, 7]);
  const { token } = s.store.openRun({ session: "s" });
  insert(0, [0, 3], [], token);
  assert.deepEqual(s.told(7), [4, 5, 6, 7], "nor while the pass still runs");
  s.store.commitRun(token);
  const now = () => [s.told(7), s.uncovered(7)];
  assert.deepEqual(now(), [[0, 3, 4, 5, 6, 7], []]);
  s.redo(1, 2);
  assert.deepEqual(now(), [
    [0, 3, 4, 5, 6, 7],
    [1, 2],
  ]);
  s.undo(1, 2);
  assert.deepEqual(now(), [[0, 3, 4, 5, 6, 7], []]);
  repairIntegrity(s.store);
  assert.deepEqual(now(), [[0, 3, 4, 5, 6, 7], []]);
  assert.deepEqual(s.store.integritySnapshot().orphanChildParents, []);
  s.store.close();
});

test("undone: an outdated parent does not keep a pass from making a new one", async () => {
  const s = session(8, { targetTokens: 8, leafChunkTokens: 800 });
  await s.pass(...range(0, 7));
  const parents = () => s.store.readyFrontier("e0", "e7").map((node) => node.kind);
  assert.deepEqual(parents(), ["condensed"]);
  s.undo(3);
  await s.pass(0, 1, 2, 4, 5, 6, 7);
  assert.deepEqual(parents(), ["condensed"]);
  assert.deepEqual(s.told(7), [0, 1, 2, 4, 5, 6, 7]);
  assert.deepEqual(s.uncovered(7), []);
  s.store.close();
});

test.each([1, 2, 3, 4])(
  "undone: after any row of steps, nothing undone is told and nothing is lost (%s)",
  async (seed) => {
    let state = seed;
    const next = (below: number): number => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (state >> 8) % below;
    };
    let count = 120;
    // Small pieces and a low target make a high tree of summaries.
    const s = session(count, { targetTokens: 60, leafChunkTokens: 800 });
    const { store } = s;
    const gone = new Set<number>();
    const live = (ids: readonly number[]) => ids.filter((i) => !gone.has(i));
    const covered = (node: SummaryNode) => store.coveredMessageIds(node.id).map((id) => id - 1);
    const isOutdated = (node: SummaryNode) => covered(node).some((i) => gone.has(i));

    /** Another pass at the same time, or a caller of the store, writes one again. */
    const writeAgain = (): void => {
      const all = store.allSummaries();
      const hasItsEnds = (node: SummaryNode) =>
        [node.firstEntryId, node.lastEntryId].every((id) => !gone.has(Number(id.slice(1))));
      const old = all.filter((node) => isOutdated(node) && hasItsEnds(node));
      const node = old[next(Math.max(1, old.length))];
      if (node === undefined) return;
      const own = live(covered(node));
      const children = store
        .childSummaryIds(node.id)
        .flatMap((id) => all.find((other) => other.id === id) ?? [])
        .filter((child) => !isOutdated(child));
      const told = node.kind === "leaf" ? own : children.flatMap((child) => marksIn(child.text));
      if (told.length === 0) return;
      store.insertSummary({
        kind: node.kind,
        text: `about ${told.map((i) => `mark${i}`).join(" ")}`,
        tokens: 5,
        depth: node.depth,
        firstEntryId: node.firstEntryId,
        lastEntryId: node.lastEntryId,
        ...(node.kind === "leaf"
          ? { messageIds: own.map((i) => i + 1) }
          : { childSummaryIds: children.map((child) => child.id) }),
      });
      again++;
    };
    let again = 0;
    let height = 0;

    for (let step = 0; step < 60; step++) {
      const what = next(10);
      const some = live(range(0, count - 1))
        .slice(next(count))
        .slice(0, 1 + next(12));
      if (what < 3) {
        s.undo(...some);
        for (const i of some) gone.add(i);
      } else if (what === 3) {
        const back = [...gone].filter(() => next(2) === 0);
        s.redo(...back);
        for (const i of back) gone.delete(i);
      } else if (what < 6) {
        await s.pass(...live(range(0, next(3) === 0 ? next(count) : count - 1)));
      } else if (what === 6) {
        s.add(count, count + 9);
        count += 10;
      } else if (what === 7) repairIntegrity(store);
      else writeAgain();

      const told = new Set(s.told(count - 1));
      assert.deepEqual(
        [...told].filter((i) => gone.has(i)),
        [],
        `step ${step} tells what was undone`,
      );
      const open = new Set(s.uncovered(count - 1));
      assert.deepEqual(
        live(range(0, count - 1)).filter((i) => !told.has(i) && !open.has(i)),
        [],
        `step ${step} loses a message`,
      );
      assert.deepEqual(store.integritySnapshot().orphanChildParents, []);
      height = Math.max(height, ...store.allSummaries().map((node) => node.depth));
    }
    assert.ok(again > 0 && height > 2, `wrote ${again} again, in a tree of ${height}`);
    store.close();
  },
);
