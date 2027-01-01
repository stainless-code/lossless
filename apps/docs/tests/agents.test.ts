import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { agents, engine } from "../agents";
import { sidebar } from "../navigation";

const root = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

/** The row of a table that names the package, and the command in it. */
const isInTable = (text: string, name: string, install: string): boolean =>
  text
    .split("\n")
    .some(
      (row) =>
        row.startsWith("|") &&
        row.includes(`[\`${name}\`]`) &&
        row.includes(`\`${install}\``),
    );

for (const { id, install, name, package: from, page } of [...agents, engine])
  test(`${name} is everywhere where the others are`, () => {
    const made = JSON.parse(read(`../../packages/${id}/package.json`)) as {
      name: string;
    };
    assert.equal(made.name, from);
    assert.ok(
      isInTable(read("content/reference/imports.mdx"), from, install),
      "the page about packages",
    );
    assert.ok(isInTable(read("../../README.md"), from, install), "the README");
    assert.ok(existsSync(join(root, `content${page}.mdx`)), page);
    assert.ok(JSON.stringify(sidebar).includes(`"${page}"`), "the sidebar");
    if (id === engine.id) return;
    assert.ok(read(`content${page}.mdx`).includes(install), "its page");
    assert.ok(
      read("content/agents/index.mdx").includes(`](${page})`),
      "the page about all agents",
    );
  });
