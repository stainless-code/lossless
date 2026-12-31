import { test } from "bun:test";
/** The sentences about a recorded output have its numbers. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { usedModels } from "../../examples/names.ts";
import type { Names } from "../../examples/names.ts";

const read = (path: string): string =>
  readFileSync(join(import.meta.dirname, "..", path), "utf8");
const output = (path: string): string => read(`../examples/output/${path}.txt`);
const guide = read("content/guides/look-inside.mdx");
const pi = read("content/agents/pi.mdx");

const found = (text: string, pattern: RegExp): string[] => {
  const [, ...values] = pattern.exec(text) ?? [];
  assert.ok(values.length > 0, `${pattern} isn't there any more`);
  return values;
};

test("status in Pi", () => {
  const status = output("pi/status");
  const [messages, summaries, size] = found(
    status,
    /LCM: (\d+) messages, (\d+) summaries, (\d+ KB)/u,
  );
  const [cut, at] = found(status, /cut (\d+) \(applied at (\d+)%/u);
  const [full] = found(status, /context: (\d+)%/u);
  for (const sentence of [
    `${messages} messages are kept, and ${summaries} summaries have been written for them, in a file of ${size}`,
    `the first ${cut} messages are replaced. That happened when the context was ${at}% full`,
    `it is ${full}% full now`,
  ]) {
    assert.ok(guide.includes(sentence), sentence);
  }
  assert.ok(pi.includes(`in place of the first ${cut} messages`));
  assert.ok(
    pi.includes(
      `\`pinned at cut ${cut}\` means that ${cut} messages are replaced`,
    ),
  );
  assert.ok(
    pi.includes(
      `#${found(output("pi/search"), /#(\d+)/u)[0]}\` is the summary`,
    ),
  );
});

test("cost, and what is still without a summary", () => {
  const [calls, read_, written] = found(
    output("pi/report"),
    /total \| \| (\d+) \| ([\d.]+)k \| 0 \| ([\d.]+)k/u,
  );
  const count = (thousands = ""): string =>
    (Number(thousands) * 1000).toLocaleString("en-US");
  assert.ok(
    guide.includes(
      `${calls} requests read ${count(read_)} tokens and wrote ${count(written)}`,
    ),
  );
  const [inOpenCode] = found(
    output("opencode/report"),
    /summary nodes: (\d+)/u,
  );
  assert.ok(guide.includes(`${inOpenCode} summaries were written`));
  const [share] = found(output("opencode/report"), /at (0\.\d+) occupancy/u);
  assert.ok(guide.includes(`here ${(Number(share) * 100).toFixed(1)}%`));
  const [left] = found(output("pi/doctor"), /coverage \(info\): (\d+)/u);
  const [leftThere] = found(
    output("opencode/diagnose"),
    /coverage \(info\): (\d+)/u,
  );
  assert.ok(
    guide.includes(`${left} messages in Pi, or ${leftThere} in OpenCode`),
  );
});

/** The numbers of every row, in any order of the rows. */
const rowsOf = (text: string, apart: RegExp): string[] =>
  text
    .split("\n")
    .map((line) =>
      line
        .split(apart)
        .filter((cell) => /^[+-]?\d[\d,]*%?$/u.test(cell))
        .join(" "),
    )
    .filter(Boolean)
    .toSorted();
const tablesIn = (page: string): string[] =>
  [
    ...read(`content/${page}.mdx`).matchAll(/^\|.*---:.*\|\n((?:^\|.*\n)+)/gmu),
  ].map(([, rows = ""]) => rows);

test("tables have the recorded numbers", () => {
  for (const [page, recorded] of [
    ["start/cost", ["cost-chat", "cost-tools", "cost-share"]],
    ["settings/when-to-replace", ["settings/lines"]],
  ] as const) {
    assert.deepEqual(
      tablesIn(page).map((table) => rowsOf(table, /\s*\|\s*/u)),
      recorded.map((name) => rowsOf(output(name), /\s{2,}/u)),
      page,
    );
  }
});

test("what the sessions cost", () => {
  const cost = read("content/start/cost.mdx");
  const shareOf = (name: string): number => {
    const row = (line: string): number[] =>
      found(output(name), new RegExp(`${line} +([\\d,]+) +([\\d,]+)`, "u")).map(
        (value) => Number(value.replaceAll(",", "")),
      );
    const [sent, fresh, read_] = [
      row("all requests"),
      row("fresh ones"),
      row("tokens read for summaries"),
    ] as const;
    // Text from the cache costs a tenth, and summaries are read without one.
    const [alone, lossless] = [0, 1].map(
      (side) => fresh[side]! + (sent[side]! - fresh[side]!) / 10 + read_[side]!,
    );
    return Math.round((lossless! / alone! - 1) * 100);
  };
  assert.ok(cost.includes(`about ${-shareOf("cost-chat")}% **less**`));
  assert.ok(cost.includes(`about ${shareOf("cost-tools")}% **more**`));
  const [messages, size] = found(
    output("pi/status"),
    /LCM: (\d+) messages, \d+ summaries, (\d+ KB)/u,
  );
  assert.ok(
    cost.includes(`${messages} messages`) && cost.includes(`took ${size}`),
  );
});

test("how many facts are found again", () => {
  const recorded = output("engine/facts")
    .split("\n")
    .map((line) => line.split(" | "))
    .filter(([first = ""]) => /^\| \d/u.test(first))
    // Messages, facts, in the store, in what is sent, found by a search, not found.
    .map((cells) =>
      [0, 1, 5, 8, 9, 10].map((at) => cells[at]!.replace("| ", "")).join(" "),
    );
  assert.deepEqual(
    rowsOf(tablesIn("engine/test")[0]!, /\s*\|\s*/u),
    recorded.toSorted(),
  );
});

test("which keys are masked", () => {
  const [, list = ""] =
    /you can count on it:\n\n([\s\S]*?)\n\nA name says/u.exec(
      read("content/guides/secrets.mdx"),
    ) ?? [];
  // What the page calls a kind, where it has another word for it.
  const words: Record<string, string> = {
    "AWS access key": "AWS",
    "Bearer token": "Bearer",
    "Basic login": "Basic",
    "JSON web token": "JSON web tokens",
    "Password in an address": "password in an address",
    "Variable in an .env file": "DATABASE_PASSWORD=",
    // True as well, but the page promises only the simple form.
    "YAML with a digit": "simple value",
  };
  for (const line of output("masked").split("\n")) {
    const [, all = ""] = /^masked +(.+)$/u.exec(line) ?? [];
    if (!all) continue;
    for (const kind of words[all] ? [all] : all.split(", ")) {
      const word = words[kind] ?? kind;
      assert.ok(list.includes(word), `${line}: not on the page`);
    }
  }
});

test("a page with a short path in an output says that it is short", () => {
  const folder = join(import.meta.dirname, "../content");
  for (const file of readdirSync(folder, {
    recursive: true,
    encoding: "utf8",
  })) {
    if (!file.endsWith(".mdx")) continue;
    const text = readFileSync(join(folder, file), "utf8");
    const outputs = text.match(/```txt\n[\s\S]*?\n```/gu) ?? [];
    if (!outputs.some((block) => /(?:^|[\s(])~\//mu.test(block))) continue;
    assert.ok(text.includes("prints the whole path"), `${file} doesn't say it`);
  }
});

test("the examples name tools and models that the programs have", () => {
  const names = JSON.parse(read("../examples/output/names.json")) as Record<
    "pi" | "opencode",
    Names
  >;
  for (const agent of ["pi", "opencode"] as const) {
    for (const model of usedModels()) {
      assert.ok(names[agent].models.includes(model), `${agent}: no ${model}`);
    }
    const folder = `../examples/settings/${agent}`;
    for (const file of readdirSync(join(import.meta.dirname, "..", folder))) {
      const [, list = "[]"] =
        /"mechanicalTools": (\[[^\]]*\])/u.exec(read(`${folder}/${file}`)) ??
        [];
      for (const tool of JSON.parse(list) as string[]) {
        assert.ok(names[agent].tools.includes(tool), `${agent}: no ${tool}`);
      }
    }
  }
});

test("a program that a page shows has all its files on that page", () => {
  const folder = join(import.meta.dirname, "../content/engine");
  for (const page of readdirSync(folder)) {
    const text = readFileSync(join(folder, page), "utf8");
    for (const [, file] of text.matchAll(/from "\.\/([\w-]+\.ts)"/gu)) {
      assert.ok(
        text.includes(`title="${file}"`),
        `${page}: ${file} is missing`,
      );
    }
  }
});
