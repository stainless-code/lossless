import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import { ingestEntries, LcmStore, runCompaction } from "../src/index.ts";

const textOf = (i: number) => `mark${i}. ${"word ".repeat(300)}`;
const marksIn = (text: string) =>
  [...new Set(text.match(/mark\d+\b/g) ?? [])].map((mark) => Number(mark.slice(4)));
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A store of `count` messages, and a summarizer that repeats the marks it is given. */
function session(count: number) {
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
      await runCompaction(store, { span, targetTokens: 400 }, async (...request) => {
        const marks = marksIn(JSON.stringify(request));
        asked.push(...marks);
        return `about ${marks.map((mark) => `mark${mark}`).join(" ")}`;
      });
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
