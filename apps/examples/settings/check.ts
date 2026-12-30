/**
 * Reads each settings file of the pages with the parser of its agent. A key that is
 * ignored, or a value that doesn't arrive, is an error. Prints what the lines come to.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  effectiveThresholds,
  mergeZone,
} from "../../../packages/core/dist/index.mjs";
import type { ThresholdConfig } from "../../../packages/core/dist/index.mjs";
import { readOptions } from "../../../packages/opencode/src/plugin.ts";
import { parseLcmConfig } from "../../../packages/pi/src/ui/config-io.ts";

const read = (path: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, path), "utf8"));

for (const file of readdirSync(join(import.meta.dirname, "pi"))) {
  const raw = read(`pi/${file}`);
  const { config, dropped, notes } = parseLcmConfig(raw);
  assert.deepEqual([...dropped, ...notes], [], file);
  assert.deepEqual(config, raw, file);
}
for (const file of readdirSync(join(import.meta.dirname, "opencode"))) {
  const { plugins } = read(`opencode/${file}`) as {
    plugins: { options: object }[];
  };
  const options: Record<string, unknown> = {
    ...readOptions(plugins[0]!.options),
  };
  for (const [key, value] of Object.entries(plugins[0]!.options)) {
    assert.deepEqual(options[key], value, `${file}: ${key}`);
  }
}

const count = (tokens: number): string =>
  Math.round(tokens).toLocaleString("en-US");
const line = (
  name: string,
  config: ThresholdConfig,
  window: number,
): string => {
  const { recut, swap } = effectiveThresholds(config, window);
  return [
    name.padEnd(22),
    count(window).padStart(9),
    count(swap * window).padStart(9),
    count(recut * window).padStart(9),
  ].join("  ");
};
const [atNumber, earlier, perModel] = [
  "at-a-number",
  "earlier",
  "per-model",
].map(
  (name) =>
    read(`pi/${name}.json`) as ThresholdConfig & {
      zones?: Record<string, ThresholdConfig>;
    },
);
console.log(
  [
    "setting                 context   replaced      again",
    line("none", {}, 128_000),
    line("none", {}, 200_000),
    line("none", {}, 1_000_000),
    line("earlier", earlier!, 200_000),
    line("smartZone: 110000", atNumber!, 200_000),
    line("smartZone: 110000", atNumber!, 1_000_000),
    line("smartZone: 110000", atNumber!, 128_000),
    line(
      "zones, claude-opus-5-6",
      mergeZone({}, perModel!.zones!["anthropic/claude-opus-5-6"]),
      1_000_000,
    ),
  ].join("\n"),
);
