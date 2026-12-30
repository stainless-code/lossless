import { fileURLToPath } from "node:url";

import { defineConfig } from "vite-plus";

const coreSourceForTests = fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url));

export default defineConfig({
  fmt: {
    sortImports: true,
    sortPackageJson: true,
    ignorePatterns: ["apps/docs/content/**", "**/*.astro"],
    // The site shares files with the other tools of Stainless Code, and its pages print the examples.
    overrides: [
      { files: ["apps/**"], options: { printWidth: 80 } },
      // As wide as the box on a page.
      { files: ["apps/examples/engine/**"], options: { printWidth: 68 } },
    ],
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
    ignorePatterns: ["apps/docs/content/**"],
  },
  staged: {
    "*.{js,ts,md,json,yml,yaml}": "vp check --fix",
  },
  resolve: {
    alias: { "lossless-core": coreSourceForTests },
  },
  test: {
    globalSetup: ["./packages/core/test/fresh-dist.ts"],
    setupFiles: ["./packages/core/test/setup.ts"],
    include: ["packages/*/test/**/*.test.ts"],
  },
});
