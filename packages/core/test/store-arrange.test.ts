import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { test } from "vite-plus/test";

import { describeFile } from "../src/files.ts";
import { ingestEntries } from "../src/ingest.ts";
import { LcmStore } from "../src/store.ts";

function storeOf(ids: readonly string[]): LcmStore {
  const store = new LcmStore(":memory:");
  ingestEntries(
    store,
    ids.map((entryId) => ({ entryId, role: "user", text: `text of ${entryId}`, timestamp: 1 })),
  );
  return store;
}

function leaf(store: LcmStore, first: string, last: string): number {
  return store.insertSummary({
    kind: "leaf",
    text: `${first}..${last}`,
    tokens: 1,
    depth: 0,
    firstEntryId: first,
    lastEntryId: last,
    messageIds: store.messagesInSpan(first, last).map((m) => m.id),
  }).id;
}

const order = (store: LcmStore) => store.allMessages().map((m) => m.entryId);

test("arrange: rows follow the given order, and an unnamed row stays behind the one it follows", () => {
  const store = storeOf(["a", "e", "mark", "f", "b", "c", "d"]);
  const { moved, dropped } = store.arrange(["a", "b", "c", "d", "e", "f"])!;
  assert.deepEqual(order(store), ["a", "b", "c", "d", "e", "mark", "f"]);
  assert.ok(moved > 0);
  assert.equal(dropped, 0);
  assert.deepEqual(store.arrange(["a", "b", "c", "d", "e", "f"]), { moved: 0, dropped: 0 });
  store.close();
});

test("arrange: search, files and provenance follow their message", () => {
  const store = storeOf(["b", "a"]);
  const b = store.messageByEntryId("b")!;
  const file = describeFile("notes.md", "# title");
  store.insertFile(file, "b");
  store.linkMessageFile(b.id, file.fileId);
  const summary = leaf(store, "b", "b");
  store.arrange(["a", "b"]);
  const moved = store.messageByEntryId("b")!;
  assert.notEqual(moved.id, b.id);
  assert.deepEqual(store.coveredMessageIds(summary), [moved.id]);
  assert.deepEqual(
    store.filesForMessages([moved.id]).map((f) => f.path),
    ["notes.md"],
  );
  assert.deepEqual(
    store.grep('"text of b"').map((hit) => hit.entryId),
    ["b"],
  );
  const { ftsOk, foreignKeyViolations } = store.integritySnapshot();
  assert.deepEqual([ftsOk, foreignKeyViolations], [true, 0]);
  store.close();
});

test("arrange: a summary of one run stays, one that mixes two places goes with its parents", () => {
  const store = storeOf(["e", "f", "a", "b", "c", "d"]);
  const mixed = leaf(store, "f", "a");
  const whole = leaf(store, "b", "c");
  const parent = store.insertSummary({
    kind: "condensed",
    text: "both",
    tokens: 1,
    depth: 1,
    firstEntryId: "f",
    lastEntryId: "c",
    childSummaryIds: [mixed, whole],
  }).id;
  assert.equal(store.arrange(["a", "b", "c", "d", "e", "f"])!.dropped, 2);
  assert.equal(store.getSummary(mixed), undefined);
  assert.equal(store.getSummary(parent), undefined);
  assert.deepEqual(
    store.frontier("a", "f").map((node) => node.id),
    [whole],
  );
  store.close();
});

test("arrange: rows stay where they are while a pass is running", () => {
  const store = storeOf(["b", "a"]);
  const { token } = store.openRun();
  assert.equal(store.arrange(["a", "b"]), null);
  store.abandonRun(token);
  store.arrange(["a", "b"]);
  assert.deepEqual(order(store), ["a", "b"]);
  store.close();
});

test("arrange: a pass taken for a dead one stores nothing after the rows have moved", () => {
  const path = join(mkdtempSync(join(tmpdir(), "lcm-arrange-")), "store.db");
  const store = new LcmStore(path);
  const other = new LcmStore(path);
  const add = (ids: string[]) =>
    ingestEntries(
      store,
      ids.map((entryId) => ({ entryId, role: "user", text: entryId, timestamp: 1 })),
    );
  add(["m1", "m2", "m3"]);
  const { token } = store.openRun();
  const view = store.forRun(token);
  const leafOver = (entryId: string) =>
    view.insertSummary({
      kind: "leaf",
      text: `about ${entryId}`,
      tokens: 1,
      depth: 0,
      firstEntryId: entryId,
      lastEntryId: entryId,
      messageIds: view.uncoveredMessagesInSpan(entryId, entryId).map((m) => m.id),
    });
  leafOver("m1");
  // As after a night in standby, with the call still open.
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE runs SET started_at = started_at - 7 * 3600000");
  raw.close();
  add(["m0"]);
  assert.equal(other.arrange(["m0", "m1", "m2", "m3"])!.moved, 4);
  assert.throws(() => leafOver("m2"), /taken for a dead one/);
  assert.deepEqual(store.commitRun(token), { committed: 0, dropped: 0 });
  assert.deepEqual(other.allSummaries(), []);
  store.close();
  other.close();
});

/** Two handles of one file, and what the other does between the look at the order
 * and the write lock of `arrange`. */
function withOther(meanwhile: (other: LcmStore) => void) {
  const path = join(mkdtempSync(join(tmpdir(), "lcm-arrange-")), "store.db");
  const store = new LcmStore(path);
  const other = new LcmStore(path);
  ingestEntries(
    store,
    ["c", "b", "a", "d"].map((entryId) => ({ entryId, role: "user", text: entryId, timestamp: 1 })),
  );
  const locked = store.transaction.bind(store);
  store.transaction = (work) => {
    store.transaction = locked;
    meanwhile(other);
    return locked(work);
  };
  return { store, other, result: store.arrange(["a", "b", "c", "d"]) };
}

test("arrange: a second process that arranged first leaves nothing to move", () => {
  const { store, other, result } = withOther((o) => o.arrange(["a", "b", "c", "d"]));
  assert.deepEqual(result, { moved: 0, dropped: 0 });
  assert.deepEqual(order(store), ["a", "b", "c", "d"]);
  store.close();
  other.close();
});

test("arrange: a pass that opens at the last moment keeps the rows where it read them", () => {
  let read: string[] = [];
  const { store, other, result } = withOther((o) => {
    o.openRun();
    read = order(o);
  });
  assert.equal(result, null);
  assert.deepEqual(order(other), read);
  store.close();
  other.close();
});

test("arrange: whatever the order was, every row lands in place and every kept summary reads as before", () => {
  let seed = 7;
  const roll = (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit;
  for (let round = 0; round < 40; round++) {
    const wanted = Array.from({ length: 5 + roll(30) }, (_, i) => `m${i}`);
    const stored = [...wanted];
    for (let swaps = roll(6); swaps > 0; swaps--) {
      const taken = stored.splice(roll(stored.length), 1 + roll(5));
      stored.splice(roll(stored.length + 1), 0, ...taken);
    }
    const store = storeOf(stored);
    const texts = new Map<number, string[]>();
    const covered = (id: number) =>
      store.messagesByIds(store.coveredMessageIds(id)).map((m) => m.entryId);
    for (let at = 0; at < stored.length;) {
      const end = Math.min(stored.length - 1, at + roll(5));
      const id = leaf(store, stored[at]!, stored[end]!);
      texts.set(id, covered(id));
      at = end + 1 + roll(2);
    }
    store.arrange(wanted);
    assert.deepEqual(order(store), wanted);
    const kept = store.allSummaries();
    for (const node of kept) {
      const read = texts.get(node.id)!;
      assert.deepEqual(covered(node.id), read);
      const from = wanted.indexOf(read[0]!);
      assert.deepEqual(wanted.slice(from, from + read.length), read, "one place, in order");
      assert.deepEqual([node.firstEntryId, node.lastEntryId], [read[0], read.at(-1)]);
    }
    const whole = [...texts.values()].filter((read) => {
      const from = wanted.indexOf(read[0]!);
      return read.every((id, i) => wanted[from + i] === id);
    });
    assert.equal(kept.length, whole.length, "no summary is dropped without a reason");
    assert.equal(store.integritySnapshot().ftsOk, true);
    store.close();
  }
});
