/** `node --import` this: `lossless-core` is then the engine that was built in this checkout. */
import { registerHooks } from "node:module";

const engine = new URL("../../../packages/core/dist/index.mjs", import.meta.url)
  .href;

registerHooks({
  resolve: (name, context, next) =>
    name === "lossless-core"
      ? { url: engine, shortCircuit: true }
      : next(name, context),
});
