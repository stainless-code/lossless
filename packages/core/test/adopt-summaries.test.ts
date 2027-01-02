import { expect, test } from "vite-plus/test";

import { type AdoptedSummary, LcmStore } from "../src/store.ts";

function storeWith(entryIds: readonly string[]): LcmStore {
  const store = new LcmStore(":memory:");
  for (const [index, entryId] of entryIds.entries()) {
    store.insertMessage({ entryId, role: "user", text: entryId, tokens: 1, timestamp: index });
  }
  return store;
}

const leaf = (id: number, from: string, to: string, ids: string[]): AdoptedSummary => ({
  id,
  kind: "leaf",
  text: `leaf ${id}`,
  tokens: 2,
  depth: 0,
  firstEntryId: from,
  lastEntryId: to,
  quality: "clean",
  messageEntryIds: ids,
  childSummaryIds: [],
});

test("adopted summaries keep their ids, their messages and their children", () => {
  const store = storeWith(["a", "b", "c", "d"]);
  store.adoptSummaries([
    {
      ...leaf(12, "a", "d", []),
      kind: "condensed",
      depth: 1,
      thoroughText: "more of it",
      childSummaryIds: [3, 7],
    },
    leaf(7, "c", "d", ["c", "d"]),
    leaf(3, "a", "b", ["a", "b"]),
  ]);
  expect(store.allSummaries().map((node) => node.id)).toEqual([3, 7, 12]);
  expect(store.frontierAcross("a", "d").map((node) => node.id)).toEqual([12]);
  expect(store.childSummaryIds(12)).toEqual([3, 7]);
  expect(store.getSummary(12)?.thoroughText).toBe("more of it");
  expect(store.uncoveredMessagesInSpan("a", "d")).toEqual([]);
  const next = store.insertSummary({
    kind: "leaf",
    text: "own",
    tokens: 1,
    depth: 0,
    firstEntryId: "d",
    lastEntryId: "d",
    messageIds: [],
  });
  expect(next.id).toBe(13);
  store.close();
});

test("adopted summaries lead to the files of their messages", () => {
  const store = storeWith(["a", "b"]);
  const file = { fileId: "f1", path: "a.txt", bytes: 1, sha256: "f1", kind: "text", preview: "" };
  store.insertFile(file as never, "a");
  store.linkMessageFile(1, "f1");
  store.adoptSummaries([
    leaf(1, "a", "b", ["a", "b"]),
    { ...leaf(2, "a", "b", []), kind: "condensed", depth: 1, childSummaryIds: [1] },
  ]);
  expect(store.fileIdsForSummaries([1])).toEqual(["f1"]);
  expect(store.fileIdsForSummaries([2])).toEqual(["f1"]);
  store.close();
});

test("nothing is adopted when a part is missing, or beside summaries of its own", () => {
  const store = storeWith(["a", "b"]);
  expect(() =>
    store.adoptSummaries([leaf(1, "a", "b", ["a", "b"]), leaf(2, "b", "c", ["b", "c"])]),
  ).toThrow("#2 tells of something that is missing");
  expect(store.allSummaries()).toEqual([]);
  store.adoptSummaries([leaf(5, "a", "b", ["a", "b"])]);
  expect(() => store.adoptSummaries([leaf(6, "a", "a", ["a"])])).toThrow("cannot adopt");
  expect(store.allSummaries()).toHaveLength(1);
  store.close();
});

test("reserved ids are not given out", () => {
  const store = storeWith(["a"]);
  store.reserveSummaryIds(40);
  store.reserveSummaryIds(4);
  const { id } = store.insertSummary({
    kind: "leaf",
    text: "x",
    tokens: 1,
    depth: 0,
    firstEntryId: "a",
    lastEntryId: "a",
    messageIds: [1],
  });
  expect(id).toBe(41);
  store.close();
});
