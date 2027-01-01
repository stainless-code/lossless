import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "vite-plus/test";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string): string => readFileSync(join(PACKAGE, path), "utf8");
const manifest = JSON.parse(read("package.json")) as {
  exports: Record<string, string | { types: string; default: string }>;
  files: string[];
  dependencies: Record<string, string>;
  peerDependencies?: object;
  engines: Record<string, string>;
  dsh: { bundle: { patch: string } };
};

test("the harness finds the bundle, and its patch only adds our row", () => {
  expect(manifest.dsh.bundle.patch).toBe("./cordis.patch.yml");
  expect(manifest.files).toContain("cordis.patch.yml");
  const rows = read("cordis.patch.yml")
    .split("\n")
    .filter((line) => !line.startsWith("#") && line.trim().length > 0);
  expect(rows).toEqual([
    "- insert:",
    "    - id: deepseek-lossless",
    "      name: deepseek-lossless",
  ]);
});

test("the package names the versions of the harness it was built for", () => {
  // The harness reads this range alone, so peers would only be a second truth.
  expect(manifest.engines["dsh"]).toBe(">=0.4.0-rc.2 <0.4.1-0");
  expect(manifest.peerDependencies).toBeUndefined();
});

/** Imports that are still there at run time. */
function valueImports(source: string): string[] {
  const statements = source.replace(/^import\s+type\s[^;]*;/gm, "");
  return [
    ...statements.matchAll(/^import\s[^"';]*["']([^"'.][^"']*)["'];/gm),
    ...statements.matchAll(/\bimport\(\s*["']([^"'.][^"']*)["']/g),
  ]
    .map((match) => match[1]!)
    .filter((name) => !name.startsWith("node:"));
}

test("nothing of the harness is imported at run time but its config schema", () => {
  const files = readdirSync(join(PACKAGE, "src")).map((name) => join("src", name));
  const names = new Set(files.flatMap((file) => valueImports(read(file))));
  expect([...names].toSorted()).toEqual(["@deepseek-ai/schemastery", "lossless-core"]);
  expect(Object.keys(manifest.dependencies)).toEqual(["@deepseek-ai/schemastery"]);
  if (!existsSync(join(PACKAGE, "dist"))) return;
  expect(valueImports(read("dist/index.mjs"))).toEqual(["@deepseek-ai/schemastery"]);
});

test("whoever wrote code that is in the bundle is named, with the license", () => {
  expect(manifest.files).toContain("THIRD-PARTY-NOTICES.txt");
  const notices = read("THIRD-PARTY-NOTICES.txt");
  expect(notices).toContain(read("../core/node_modules/typebox/license").trim());
  if (!existsSync(join(PACKAGE, "dist/index.mjs.map"))) return;
  const { sources } = JSON.parse(read("dist/index.mjs.map")) as { sources: string[] };
  const inside = sources.flatMap(
    (path) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)?.[1] ?? [],
  );
  for (const name of new Set(inside)) expect(notices).toContain(`== ${name} (`);
});
