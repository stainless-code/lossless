import { defineConfig } from "vite-plus";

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
    // The tests with the real Pi can read it while a release packs this package beside them.
    clean: false,
    target: "node22.19.0",
  },
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
