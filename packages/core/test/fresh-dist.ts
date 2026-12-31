import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The tests that start a real host load the engine from `dist`, as a user does. One that
 * is older than the source would test yesterday's engine and stay green. */
export default function setup(): void {
  const core = dirname(dirname(fileURLToPath(import.meta.url)));
  const dist = join(core, "dist", "index.mjs");
  const changedAt = (path: string): number => statSync(path).mtimeMs;
  const newest = Math.max(
    ...(readdirSync(join(core, "src"), { recursive: true }) as string[]).map((name) =>
      changedAt(join(core, "src", name)),
    ),
  );
  if (existsSync(dist) && changedAt(dist) >= newest) return;
  const vp = join(dirname(dirname(core)), "node_modules", ".bin", "vp");
  const built = spawnSync(process.execPath, [vp, "pack"], { cwd: core, encoding: "utf8" });
  if (!existsSync(dist) || changedAt(dist) < newest) {
    throw new Error(
      `engine pack failed (${built.status ?? built.error?.message}): ${built.stdout}${built.stderr}`,
    );
  }
}
