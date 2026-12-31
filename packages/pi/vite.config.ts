import { fileURLToPath } from "node:url";

import { defineConfig } from "vite-plus";

/** The engine read as source for the package-local test run; `pack` resolves it
 * through node_modules, so nothing here reaches the tarball. */
const engine = fileURLToPath(new URL("../core/src/index.ts", import.meta.url));

export default defineConfig({
  pack: {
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
