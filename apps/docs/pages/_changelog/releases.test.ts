import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { AGENTS, NOTES } from "./notes";
import type { Agent } from "./notes";
import { toReleases } from "./releases";

const root = join(import.meta.dirname, "../..");
const folder = join(root, "content/changelog");
const releases = toReleases(
  readdirSync(folder).map((file) => {
    const [, head = "", ...body] = readFileSync(
      join(folder, file),
      "utf8",
    ).split("---\n");
    return { body: body.join("---\n"), data: Bun.YAML.parse(head) as object };
  }),
);

test("every number of every package can be chosen, and leads to one release", () => {
  for (const agent of Object.keys(AGENTS) as Agent[]) {
    const log = readFileSync(
      join(root, "../../packages", agent, "CHANGELOG.md"),
      "utf8",
    );
    const published = [...log.matchAll(/^## (\d+\.\d+\.\d+)$/gmu)].map(
      ([, number]) => number,
    );
    assert.deepEqual(
      releases.flatMap(({ numbers }) => numbers[agent].toReversed()),
      published,
      agent,
    );
  }
});

test("each release has its words, and no note is left over", () => {
  assert.deepEqual(
    releases.map(({ version }) => version).toSorted(),
    Object.keys(NOTES).toSorted(),
  );
});

test("a page that asks for something has a step here", () => {
  for (const { before, version } of releases) {
    const page = readFileSync(
      join(folder, `${version.replaceAll(".", "-")}.mdx`),
      "utf8",
    );
    const asks = /^## (?:Look at this before|What you have to do)/mu.test(page);
    assert.equal(Boolean(before), asks, version);
  }
});
