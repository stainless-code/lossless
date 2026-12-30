import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vite-plus/test";

import { writeWholeFile } from "../src/index.ts";

test("a file that is written whole: private, and never over another one", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-whole-"));
  const path = join(dir, "export.jsonl");
  writeWholeFile(path, "all of it");
  assert.equal(readFileSync(path, "utf8"), "all of it");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(() => writeWholeFile(path, "other"), /there is a file at .* already/);
  assert.equal(readFileSync(path, "utf8"), "all of it");
  assert.deepEqual(readdirSync(dir), ["export.jsonl"]);
});

test("a file that is written whole: a failure leaves nothing of it, and nothing else is touched", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-whole-"));
  // Written, but it cannot get its name: the name is too long with nothing to spare.
  const long = join(dir, "x".repeat(255 - ".part".length));
  assert.throws(() => writeWholeFile(join(dir, "gone", "a"), "text"), /ENOENT/);
  assert.throws(() => writeWholeFile(`${long}y`, "text"), /ENAMETOOLONG/);
  writeFileSync(join(dir, "b.part"), "somebody else's");
  assert.throws(() => writeWholeFile(join(dir, "b"), "text"), /EEXIST/);
  assert.equal(readFileSync(join(dir, "b.part"), "utf8"), "somebody else's");
  // A text that cannot be written fails after the file was made.
  assert.throws(() => writeWholeFile(join(dir, "c"), Symbol("no text") as never), TypeError);
  mkdirSync(join(dir, "kept"));
  assert.deepEqual(readdirSync(dir).sort(), ["b.part", "kept"]);
});
