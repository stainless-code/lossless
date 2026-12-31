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
    // The harness loads the plugin by name from a config row. Nobody imports its types.
    dts: false,
    sourcemap: true,
    outDir: "dist",
    target: "node24.22.3",
    tsconfig: "tsconfig.build.json",
  },
  test: {
    alias: { "lossless-core": engine },
    setupFiles: ["../core/test/setup.ts"],
  },
});
