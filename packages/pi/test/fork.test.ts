import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LcmStore } from "lossless-core";
import { test } from "vite-plus/test";

import { takeFromOrigin } from "../src/fork.ts";

const folder = (): string => mkdtempSync(join(tmpdir(), "lcm-fork-"));

function storeWith(path: string, texts: Readonly<Record<string, string>>): LcmStore {
  const store = new LcmStore(path);
  for (const [index, [entryId, text]] of Object.entries(texts).entries()) {
    store.insertMessage({ entryId, role: "user", text, tokens: 1, timestamp: index });
  }
  return store;
}

const SAID = { a: "one", b: "two", c: "three", d: "four" };

/** Two parts, #1 and #2, and #3 over both. */
function originAt(path: string): void {
  const store = storeWith(path, SAID);
  const more = { tokens: 1, childSummaryIds: [] as number[] };
  for (const [first, last] of [
    ["a", "b"],
    ["c", "d"],
  ] as const) {
    const messageIds = store.messagesInSpan(first, last).map((one) => one.id);
    const span = { firstEntryId: first, lastEntryId: last, messageIds };
    store.insertSummary({ ...more, ...span, kind: "leaf", depth: 0, text: `${first} to ${last}` });
  }
  const span = { firstEntryId: "a", lastEntryId: "d", messageIds: [], childSummaryIds: [1, 2] };
  store.insertSummary({ ...span, tokens: 1, kind: "condensed", depth: 1, text: "all" });
  store.setNote("pin", "of the origin");
  store.setNote("other", "stays there");
  store.close();
}

function forkWith(texts: Readonly<Record<string, string>>, change?: (store: LcmStore) => void) {
  const dir = folder();
  originAt(join(dir, "origin.db"));
  const store = storeWith(join(dir, "fork.db"), texts);
  change?.(store);
  const result = takeFromOrigin(store, join(dir, "origin.db"), ["pin"]);
  const ids = store.allSummaries().map((node) => node.id);
  return { store, result, ids };
}

test("fork: a copy of everything gets every summary, with its id, and the note", () => {
  const { store, result, ids } = forkWith({ ...SAID, e: "said in the fork" });
  assert.deepEqual(result, { taken: 3, available: 3 });
  assert.deepEqual(ids, [1, 2, 3]);
  assert.deepEqual(store.childSummaryIds(3), [1, 2]);
  assert.equal(store.note("pin"), "of the origin");
  assert.equal(store.note("other"), undefined);
  store.close();
});

test("fork: from an earlier message, only the summaries before it come along", () => {
  const { store, result, ids } = forkWith({ a: "one", b: "two", c: "three", x: "another way" });
  assert.deepEqual(result, { taken: 1, available: 3 });
  assert.deepEqual(ids, [1], "#2 and #3 tell of a message that the fork does not have");
  const messageIds = store.messagesInSpan("c", "x").map((one) => one.id);
  const { id } = store.insertSummary({
    kind: "leaf",
    text: "its own",
    tokens: 1,
    depth: 0,
    firstEntryId: "c",
    lastEntryId: "x",
    messageIds,
  });
  assert.equal(id, 4, "a copied compaction can name #2 and #3, which were others");
  store.close();
});

test("fork: a fork of a fork gives no id away that its origin has kept free", () => {
  const dir = folder();
  originAt(join(dir, "a.db"));
  const first = storeWith(join(dir, "b.db"), { a: "one", b: "two", x: "another way" });
  takeFromOrigin(first, join(dir, "a.db"), []);
  first.close();
  const second = storeWith(join(dir, "c.db"), { a: "one", b: "two", x: "another way" });
  takeFromOrigin(second, join(dir, "b.db"), []);
  const span = { firstEntryId: "x", lastEntryId: "x", messageIds: [3] };
  const { id } = second.insertSummary({ ...span, kind: "leaf", text: "own", tokens: 1, depth: 0 });
  assert.equal(id, 4, "a copied compaction can name #2 and #3 of the first session");
  second.close();
});

test("fork: no summary of a message that reads differently, or was left behind", () => {
  const edited = forkWith({ ...SAID, a: "not one" });
  assert.deepEqual(edited.ids, [2]);
  edited.store.close();
  const left = forkWith(SAID, (store) => store.setRemoved(["d"], 1));
  assert.deepEqual(left.ids, [1]);
  left.store.close();
});

test("fork: without a shared summary there is no note either", () => {
  const { store, result } = forkWith({ x: "something else" });
  assert.deepEqual(result, { taken: 0, available: 3 });
  assert.equal(store.note("pin"), undefined);
  store.close();
});

test("fork: a store with summaries of its own is left alone, and no origin is made", () => {
  const dir = folder();
  originAt(join(dir, "origin.db"));
  originAt(join(dir, "fork.db"));
  const store = new LcmStore(join(dir, "fork.db"));
  assert.equal(takeFromOrigin(store, join(dir, "origin.db"), ["pin"]), undefined);
  store.close();
  const empty = storeWith(join(dir, "empty.db"), SAID);
  assert.equal(takeFromOrigin(empty, join(dir, "gone.db"), ["pin"]), undefined);
  assert.equal(existsSync(join(dir, "gone.db")), false);
  empty.close();
});
