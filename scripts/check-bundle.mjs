/** Runs after each build, so also before each publish, in the folder of a package. Loads the
 * bundle as somebody does who has just installed it: in a folder where nothing is but what
 * its package.json names. A bundler only warns about an import that it cannot find, and
 * leaves it in. That is how opencode-lossless 0.1.11 went out without the engine. */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const named = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });
const dir = mkdtempSync(join(tmpdir(), "check-bundle-"));
try {
  cpSync("dist", join(dir, "dist"), { recursive: true });
  cpSync("package.json", join(dir, "package.json"));
  for (const name of named) {
    const link = join(dir, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(realpathSync(join("node_modules", name)), link, "junction");
  }
  // What the manifest leads to has to be in the package, or a host cannot find it.
  const pathsIn = (value) =>
    typeof value === "string" ? [value] : Object.values(value ?? {}).flatMap(pathsIn);
  const led = [manifest.main, manifest.types, manifest.exports, manifest.dsh?.bundle?.patch];
  for (const path of led.flatMap(pathsIn)) {
    const top = path.replace(/^\.\//, "").split("/")[0];
    const isPacked = top === "package.json" || manifest.files.includes(top);
    if (!isPacked || !existsSync(path)) throw new Error(`${path} would not be in the package`);
  }
  const isKnown = (from) =>
    from.startsWith(".") ||
    isBuiltin(from) ||
    named.some((name) => from === name || from.startsWith(`${name}/`));
  for (const file of ["index.mjs", "index.d.mts"]) {
    // A plugin that nobody imports names no types, and has none.
    if (file.endsWith(".d.mts") && !JSON.stringify(manifest).includes(`dist/${file}`)) continue;
    const text = readFileSync(join(dir, "dist", file), "utf8");
    const imports = [
      ...text.matchAll(/^(?:import|export)\b[^"'`;=]*\bfrom\s*["']([^"']+)["']/gm),
      ...text.matchAll(/^import\s*["']([^"']+)["']/gm),
    ];
    const missing = [...new Set(imports.map((match) => match[1]))].filter((from) => !isKnown(from));
    if (missing.length > 0) {
      throw new Error(`dist/${file} needs ${missing.join(", ")}, which package.json does not name`);
    }
  }
  const loaded = await import(pathToFileURL(join(dir, "dist", "index.mjs")).href);
  if (Object.keys(loaded).length === 0) throw new Error("dist/index.mjs exports nothing");
  console.log(`${manifest.name}: the bundle loads with nothing but ${named.join(", ") || "Node"}`);
} catch (error) {
  console.error(`${manifest.name} must not be published: ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
// What a bundle starts when it is loaded must not keep this open.
process.exit();
