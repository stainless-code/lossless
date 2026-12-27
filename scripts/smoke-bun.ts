/** Loads the packed bundles under Bun and round-trips a store on disk. The suite
 * runs on Node, where a builtin export Bun lacks still links, so only a native
 * import here catches it. Run `bun run pack` first. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

assert.ok(process.versions["bun"], "run this under Bun: bun run smoke:bun");

const bundle = (name: string): string =>
  new URL(`../packages/${name}/dist/index.mjs`, import.meta.url).href;

const engine = (await import(bundle("core"))) as typeof import("../packages/core/src/index.ts");
for (const adapter of ["pi", "opencode"]) {
  const loaded = (await import(bundle(adapter))) as { default?: unknown };
  assert.ok(loaded.default, `${adapter}: the bundle has no default export`);
}

const dir = mkdtempSync(join(tmpdir(), "lcm-smoke-bun-"));
try {
  const path = join(dir, "store.db");
  const writer = new engine.LcmStore(path);
  engine.ingestEntries(writer, [
    { entryId: "e0", role: "user", text: "a needle in the store", timestamp: 1 },
  ]);
  assert.equal(writer.hasEntry("e0"), true);
  assert.equal(writer.hasEntry("missing"), false);
  writer.close();

  const reader = new engine.LcmStore(path, { queryOnly: true });
  assert.equal(reader.stats().messages, 1);
  assert.deepEqual(
    reader.grep("needle", { limit: 5 }).map((hit) => hit.entryId),
    ["e0"],
  );
  reader.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`Bun ${process.versions["bun"]}: three bundles load, and a store round-trips.`);
