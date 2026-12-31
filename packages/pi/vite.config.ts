import { fileURLToPath } from "node:url";

import { defineConfig } from "vite-plus";

/** The engine, always from its source. Its build can be missing, or be made anew at the same
 * moment: a release packs all packages side by side. */
const engine = fileURLToPath(new URL("../core/src/index.ts", import.meta.url));

export default defineConfig({
  pack: {
    alias: { "lossless-core": engine },
    deps: {
      resolveDepSubpath: true,
    },
    entry: ["src/index.ts"],
    format: ["esm"],
    dts: true,
    sourcemap: true,
    outDir: "dist",
    target: "node22.19.0",
    tsconfig: "tsconfig.build.json",
  },
  test: {
    alias: { "lossless-core": engine },
    // The real Pi loads the engine from `dist`. `npm publish` runs the tests from here,
    // before anything is built.
    globalSetup: ["../core/test/fresh-dist.ts"],
    setupFiles: ["../core/test/setup.ts"],
  },
});
