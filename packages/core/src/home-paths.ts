import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const GUARD_FLAG = "LCM_TEST_GUARD";
/** Escape hatch for a live session that carries a test signal for another
 * reason, so the guard can never brick one. */
export const ALLOW_REAL_HOME_FLAG = "LCM_ALLOW_REAL_HOME";

/** Why this process looks like a test run, or undefined when it does not. A
 * runner that skips `test/setup.ts` still sets `NODE_ENV`, which is what makes
 * the guard independent of which runner started the process. */
function testRunSignal(): string | undefined {
  if (process.env[GUARD_FLAG] === "1") return `${GUARD_FLAG}=1`;
  if (process.env.VITEST !== undefined) return "VITEST";
  if (process.env.NODE_ENV === "test") return "NODE_ENV=test";
  return undefined;
}

function contains(dir: string, path: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

export function isUnderTempDir(path: string): boolean {
  const bases = [tmpdir()];
  try {
    // macOS hands out /var/folders while realpath answers /private/var/folders.
    bases.push(realpathSync(tmpdir()));
  } catch {}
  return bases.some((base) => contains(base, path));
}

/** Pi's own folder, which `--agent-dir` and `PI_CODING_AGENT_DIR` move. Read on
 * every call, because Pi sets the variable while it starts. */
function agentDir(): string {
  const moved = process.env.PI_CODING_AGENT_DIR;
  if (!moved) return defaultAgentDir();
  return moved === "~" || moved.startsWith("~/") ? join(homedir(), moved.slice(1)) : resolve(moved);
}

function defaultAgentDir(): string {
  return join(homedir(), ".pi", "agent");
}

/** Every path this extension touches under the user's home resolves here, so one
 * guard covers them all instead of one per call site. A test run refuses a path
 * outside its temp home rather than touching the real config. */
export function lcmHomePath(...segments: string[]): string {
  return guarded(join(agentDir(), ...segments));
}

/** Where a file is, for one that an older version may have written: those used
 * the default folder even when Pi's was moved. A file that is only there stays
 * in use. */
export function lcmFilePath(...segments: string[]): string {
  const path = lcmHomePath(...segments);
  const old = join(defaultAgentDir(), ...segments);
  return old !== path && !existsSync(path) && existsSync(old) ? guarded(old) : path;
}

/** The folders that hold stores: Pi's own, and the default one when Pi's was
 * moved. */
export function lcmStoreDirs(): string[] {
  return [...new Set([lcmHomePath("lcm"), guarded(join(defaultAgentDir(), "lcm"))])];
}

function guarded(path: string): string {
  const signal = testRunSignal();
  if (signal === undefined || process.env[ALLOW_REAL_HOME_FLAG] === "1") return path;
  if (isUnderTempDir(path)) return path;
  throw new Error(
    `LCM refused ${path}: this looks like a test run (${signal}) and the path is outside ${tmpdir()}. Set ${ALLOW_REAL_HOME_FLAG}=1 to use it anyway.`,
  );
}
