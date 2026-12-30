import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, test, vi } from "vite-plus/test";

import { lcmFilePath, lcmHomePath, lcmStoreDirs } from "../src/home-paths.ts";

afterEach(() => vi.unstubAllEnvs());

test("home paths: the default folder", () => {
  const home = join(homedir(), ".pi", "agent");
  assert.equal(lcmHomePath("lcm"), join(home, "lcm"));
  assert.deepEqual(lcmStoreDirs(), [join(home, "lcm")]);
});

test("home paths: a moved agent folder, and what is still in the default one", () => {
  const home = mkdtempSync(join(tmpdir(), "lcm-home-"));
  const moved = join(home, "profile");
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", moved);
  const old = join(home, ".pi", "agent", "lcm");
  assert.deepEqual(lcmStoreDirs(), [join(moved, "lcm"), old]);
  assert.equal(lcmFilePath("lcm", "a.db"), join(moved, "lcm", "a.db"));

  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "a.db"), "");
  assert.equal(lcmFilePath("lcm", "a.db"), join(old, "a.db"), "an old store stays in use");
  assert.equal(lcmFilePath("lcm", "b.db"), join(moved, "lcm", "b.db"));

  mkdirSync(join(moved, "lcm"), { recursive: true });
  writeFileSync(join(moved, "lcm", "a.db"), "");
  assert.equal(lcmFilePath("lcm", "a.db"), join(moved, "lcm", "a.db"), "the new place wins");

  vi.stubEnv("PI_CODING_AGENT_DIR", "~/profile");
  assert.equal(lcmHomePath("sessions"), join(moved, "sessions"));
});
