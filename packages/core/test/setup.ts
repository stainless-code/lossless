/** Nothing in a test run may touch the real ~/.pi/agent: metrics, stores and
 * lcm.json all resolve through os.homedir(). HOME moves to a per-run temp dir
 * before any test file loads, and LCM_TEST_GUARD makes a write outside that dir
 * that does not read that config leaves HOME where it was. */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vite-plus/test";

import { isUnderTempDir, lcmHomePath } from "../src/home-paths.ts";

// Bun answers `homedir()` with the home the process began with, so the tests of every
// file would write into one folder. Here it answers as Node does.
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  if (process.versions["bun"] === undefined) return os;
  const homedir = (): string => process.env["HOME"] ?? os.homedir();
  return { ...os, default: { ...os, homedir }, homedir };
});

// A test waits for its result. The limit is there to end one that hangs, and must
// not fail a slow one: a busy machine can take many times as long.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const home = mkdtempSync(join(tmpdir(), "lcm-test-home-"));
process.env.HOME = home;
// Set when the tests run from inside a Pi session.
delete process.env.PI_CODING_AGENT_DIR;
process.env.LCM_TEST_GUARD = "1";

// The path the extension would write, not the env var: a driver that caches
// os.homedir() would make an env-only check pass while writes went elsewhere.
if (!isUnderTempDir(lcmHomePath("lcm.json"))) {
  throw new Error(
    `LCM test setup failed: home paths resolve outside ${tmpdir()}. A test run would write to the real ~/.pi/agent.`,
  );
}
