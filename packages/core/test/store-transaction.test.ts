import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("open: a store that another process has locked for a moment is waited for", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "lcm-open-")), "store.db");
  new LcmStore(path).close();
  const holder = spawn(process.execPath, [
    "-e",
    `const { DatabaseSync } = require("node:sqlite");
     const db = new DatabaseSync(process.argv[1]);
     db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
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
  // What a backup leaves that is killed: an empty file, or a part of the copy.
  const again = join(dir, "copies", "again");
  writeFileSync(again, "");
  writeFileSync(`${again}.part`, "half a copy");
  store.backup(again);
  assert.ok(statSync(again).size > 0);
  assert.deepEqual(
    readdirSync(join(dir, "copies")).filter((name) => name.endsWith(".part")),
    [],
  );
  copy.close();
  reader.close();
  store.close();
});
