/** The sentences about a recorded output have its numbers. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const read = (path: string): string => readFileSync(join(import.meta.dirname, "..", path), "utf8");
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
  assert.ok(pi.includes(`\`pinned at cut ${cut}\` means that ${cut} messages are replaced`));
  assert.ok(pi.includes(`#${found(output("pi/search"), /#(\d+)/u)[0]}\` is the summary`));
});

test("cost, and what is still without a summary", () => {
  const [calls, read_, written] = found(
    output("pi/report"),
    /total \| \| (\d+) \| ([\d.]+)k \| 0 \| ([\d.]+)k/u,
  );
  const count = (thousands = ""): string => (Number(thousands) * 1000).toLocaleString("en-US");
  assert.ok(
    guide.includes(`${calls} requests read ${count(read_)} tokens and wrote ${count(written)}`),
  );
  const [inOpenCode] = found(output("opencode/report"), /summary nodes: (\d+)/u);
  assert.ok(guide.includes(`${inOpenCode} summaries were written`));
  const [share] = found(output("opencode/report"), /at (0\.\d+) occupancy/u);
  assert.ok(guide.includes(`here ${(Number(share) * 100).toFixed(1)}%`));
  const [left] = found(output("pi/doctor"), /coverage \(info\): (\d+)/u);
  const [leftThere] = found(output("opencode/diagnose"), /coverage \(info\): (\d+)/u);
  assert.ok(guide.includes(`${left} messages in Pi, or ${leftThere} in OpenCode`));
});

test("what one session cost", () => {
  const cost = read("content/start/cost.mdx");
  const table = output("cost");
  const row = (name: string): [number, number] => {
    const [alone, lossless] = found(table, new RegExp(`${name} +([\\d,]+) +([\\d,]+)`, "u"));
    const number = (value = ""): number => Number(value.replaceAll(",", ""));
    return [number(alone), number(lossless)];
  };
  const sent = row("all requests");
  const fresh = row("fresh ones");
  const read_ = row("tokens read for summaries");
  // Text from the cache costs a tenth, and summaries are read without one.
  const [alone, lossless] = ([0, 1] as const).map(
    (side) => fresh[side] + (sent[side] - fresh[side]) / 10 + read_[side],
  ) as [number, number];
  assert.ok(cost.includes(`about ${Math.round((lossless / alone - 1) * 100)}% **more**`));
  const [messages, size] = found(
    output("pi/status"),
    /LCM: (\d+) messages, \d+ summaries, (\d+ KB)/u,
  );
  assert.ok(cost.includes(`${messages} messages`) && cost.includes(`took ${size}`));
});

/** The numbers of every row, in any order of the rows. */
const rowsOf = (text: string, apart: RegExp): string[] =>
  text
    .split("\n")
    .map((line) =>
      line
        .split(apart)
        .filter((cell) => /^\d[\d,]*$/u.test(cell))
        .join(" "),
    )
    .filter(Boolean)
    .toSorted();

test("tables have the recorded numbers", () => {
  for (const [page, recorded] of [
    ["start/cost", "cost"],
    ["settings/when-to-replace", "settings/lines"],
  ] as const) {
    const [table] = found(read(`content/${page}.mdx`), /(?:^\|.*---:.*\|\n)((?:^\|.*\n)+)/mu);
    assert.deepEqual(rowsOf(table ?? "", /\s*\|\s*/u), rowsOf(output(recorded), /\s{2,}/u), page);
  }
});
