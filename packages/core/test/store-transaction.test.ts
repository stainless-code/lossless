import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { test } from "vite-plus/test";

import { LcmStore } from "../src/store.ts";

function leaf(overrides: { firstEntryId?: string; lastEntryId?: string; fileIds?: string[] } = {}) {
  return {
    kind: "leaf" as const,
    text: "leaf text",
    tokens: 3,
    depth: 0,
    firstEntryId: overrides.firstEntryId ?? "e0",
    lastEntryId: overrides.lastEntryId ?? "e3",
    fileIds: overrides.fileIds ?? [],
  };
}

test("store: a summary whose file link is rejected leaves no node behind", () => {
  const store = new LcmStore(":memory:");
  // `summary_files.file_id` references `files(file_id)` and foreign keys are
  // on, so an id with no descriptor is rejected after the node row is written.
  // `OR IGNORE` does not cover foreign keys, so this is a real failure path.
  assert.throws(() => store.insertSummary(leaf({ fileIds: ["missing-file"] })));
  assert.equal(store.stats().summaries, 0, "the node rolled back with its rejected link");
  store.close();
});

test("store: a committed summary is visible through a second handle", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-tx-"));
  const path = join(dir, "session.db");
  const first = new LcmStore(path);
  first.insertFile(
    { fileId: "f1", path: "/tmp/big.json", bytes: 12, sha256: "abc", kind: "json", preview: "{}" },
    "e0",
  );
  const result = first.insertSummary(leaf({ fileIds: ["f1"] }));
  assert.equal(result.created, true);
  const second = new LcmStore(path);
  assert.equal(second.stats().summaries, 1, "the commit is durable, not handle-local");
  first.close();
  second.close();
  rmSync(dir, { recursive: true, force: true });
});

test("store: a nested transaction joins the open one, and a throw inside rolls the outer back", () => {
  const store = new LcmStore(":memory:");
  const result = store.transaction(() => store.insertSummary(leaf()));
  assert.equal(result.created, true);
  assert.equal(store.stats().summaries, 1);

  assert.throws(
    () =>
      store.transaction(() => {
        store.insertSummary(leaf({ firstEntryId: "x0", lastEntryId: "x3" }));
        store.transaction(() => {
          throw new Error("nested failure");
        });
      }),
    /nested failure/,
  );
  assert.equal(store.stats().summaries, 1, "the nested throw rolled back the outer write");
  store.close();
});

// On a new store SQLite reads first, and does not wait when it then cannot write.
test.each([
  ["existing", "PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE"],
  ["new", "BEGIN IMMEDIATE"],
])("open: %s store that another process has locked is waited for", async (kind, lock) => {
  const path = join(mkdtempSync(join(tmpdir(), "lcm-open-")), "store.db");
  if (kind === "existing") new LcmStore(path).close();
  const holder = spawn(process.execPath, [
    "-e",
    `const { DatabaseSync } = require("node:sqlite");
     const db = new DatabaseSync(process.argv[1]);
     db.exec("${lock}");
     console.log("locked");
     setTimeout(() => db.close(), 200);`,
    path,
  ]);
  const gone = once(holder, "exit");
  await once(holder.stdout, "data");
  new LcmStore(path).close();
  await gone;
});

test("backup: it is complete while another connection reads, and private from the start", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-backup-"));
  const path = join(dir, "store.db");
  const store = new LcmStore(path);
  const add = (n: number) =>
    store.insertMessage({
      entryId: `e${n}`,
      role: "user",
      text: `walrus ${n}`,
      tokens: 1,
      timestamp: n,
    });
  add(1);
  const reader = new DatabaseSync(path);
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM messages").get();
  add(2);
  const copyPath = join(dir, "copies", "store.db.backup-1");
  store.backup(copyPath);
  assert.equal(statSync(copyPath).mode & 0o777, 0o600);
  const copy = new LcmStore(copyPath);
  assert.deepEqual(
    copy.allMessages().map((m) => m.entryId),
    ["e1", "e2"],
  );
  assert.equal(copy.grep("walrus").length, 2, "the search works in the copy");
  assert.throws(() => store.backup(copyPath), /is a file at .* already.*name another one/);
  assert.throws(() => store.backup(join(dir, "copies")), /is a folder at .*name a file/);
  // An older version could leave an empty file when it was killed.
  const again = join(dir, "copies", "again");
  writeFileSync(again, "");
  writeFileSync(`${again}.part`, "a file of somebody else");
  store.backup(again);
  assert.ok(statSync(again).size > 0);
  assert.deepEqual(
    readdirSync(join(dir, "copies"))
      .filter((name) => name.startsWith("again"))
      .sort(),
    ["again", "again.part"],
  );
  copy.close();
  reader.close();
  store.close();
});

/** Run `step` when this store's backup is about to write its copy. */
function duringBackup(store: LcmStore, step: (part: string) => void): void {
  const { db } = store as unknown as { db: DatabaseSync };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (!sql.startsWith("VACUUM INTO")) return prepare(sql);
    return { run: (part: string) => (step(part), prepare(sql).run(part)) } as never;
  };
}

test("backup: two at the same moment to one path leave one whole copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-backup-"));
  const [first, second] = ["a", "b"].map((name) => {
    const store = new LcmStore(join(dir, `${name}.db`));
    store.insertMessage({ entryId: name, role: "user", text: name, tokens: 1, timestamp: 1 });
    return store;
  }) as [LcmStore, LcmStore];
  const out = join(dir, "copies", "out");
  duringBackup(second, (copy) => {
    const parts = readdirSync(join(dir, "copies")).filter((name) => name.endsWith(".part"));
    assert.equal(parts.length, 2, "each has a folder of its own");
    assert.equal(statSync(dirname(copy)).mode & 0o777, 0o700, "nobody else gets in");
    assert.equal(existsSync(copy), false, "Apple's SQLite refuses a file that is there");
  });
  duringBackup(first, () => second.backup(out));
  assert.throws(() => first.backup(out), /is a file at .* already/);
  const copy = new LcmStore(out);
  assert.deepEqual(
    copy.allMessages().map((m) => m.entryId),
    ["b"],
  );
  for (const store of [copy, first, second]) store.close();
  assert.deepEqual(readdirSync(join(dir, "copies")), ["out"]);
});

test("backup: one that fails leaves nothing behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-backup-"));
  const store = new LcmStore(join(dir, "store.db"));
  duringBackup(store, (copy) => {
    writeFileSync(copy, "half of it");
    writeFileSync(`${copy}-journal`, "");
    throw new Error("disk full");
  });
  assert.throws(() => store.backup(join(dir, "copies", "out")), /disk full/);
  assert.deepEqual(readdirSync(join(dir, "copies")), []);
  store.close();
});

test("many rows at once: more than SQLite takes as single values", () => {
  const store = new LcmStore(":memory:");
  const first = store.insertMessage({
    entryId: "e0",
    role: "user",
    text: "a",
    tokens: 1,
    timestamp: 1,
  });
  const numbers = Array.from({ length: 40_000 }, (_, i) => i + first);
  const ids = numbers.map((i) => `e${i - first}`);
  assert.equal(store.messagesByIds(numbers).length, 1);
  assert.equal(store.setRemoved(ids, 7), 1);
  assert.equal(store.setRemoved(ids, 8), 0, "what has the mark keeps it");
  assert.equal(store.messageByEntryId("e0")?.removedAt, 7);
  assert.equal(store.setRemoved(ids, null), 1);
  assert.equal(store.setRemoved(ids, null), 0);
  assert.equal(store.messageByEntryId("e0")?.removedAt, undefined);
  store.close();
});
