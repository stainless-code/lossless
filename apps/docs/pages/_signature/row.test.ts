import assert from "node:assert/strict";
import { test } from "node:test";

import { founds, recording, scenes } from "../_home/scenes";
import {
  AISLE,
  blocks,
  CASE,
  cases,
  FLOOR,
  lengthOf,
  LINE,
  messages,
  numberOf,
  rowOf,
  SCALE,
  sceneOf,
} from "./row";
import type { Open, Row } from "./row";

const states: [name: string, row: Row][] = [
  ...scenes.map((scene): [string, Row] => [scene.label, rowOf(scene)]),
  ...founds.map((found): [string, Row] => [
    found.question,
    rowOf(sceneOf("ask"), { message: numberOf(found.line) }),
  ]),
  ...blocks.map(({ summary }): [string, Row] => [
    `summary ${summary}`,
    rowOf(sceneOf("ask"), { summary }),
  ]),
];
/** Left and right edge of each case that is there. */
const edges = ({ at }: Row): [index: number, left: number, right: number][] =>
  at.flatMap((x, index) =>
    x === undefined
      ? []
      : [[index, x - cases[index]!.width / 2, x + cases[index]!.width / 2]],
  );

test("each message stands in one case, in the order of the session", () => {
  assert.deepEqual(
    cases.flatMap((each) => each.messages),
    [...messages.keys()],
  );
});

test("a block holds what its summary stands for, and nothing else", () => {
  for (const { cases: held, covers } of blocks) {
    assert.deepEqual(
      held.flatMap((index) => cases[index]!.messages),
      covers,
    );
  }
});

for (const [name, row] of states) {
  test(`${name}: nothing stands in something else, or beside the rails`, () => {
    const all = edges(row);
    all.forEach(([, left, right], at) => {
      assert.ok(left > FLOOR.left && right < FLOOR.right);
      const next = all[at + 1];
      if (next) assert.ok(right <= next[1] + 1e-9, `${right} and ${next[1]}`);
    });
  });
}

test("the open row ends at the recorded share, and each file at its tokens", () => {
  for (const [id, { rows, tokens }] of [
    ["fills", recording.moments.full],
    ["replaced", recording.moments.replaced],
    ["ask", recording.moments.answered],
  ] as const) {
    const row = rowOf(sceneOf(id));
    assert.equal(row.share, tokens / recording.window);
    const said = rows.map((key) => messages.get(numberOf(key))!.tokens);
    let end = tokens - said.reduce((sum, each) => sum + each, 0);
    const open = edges(row).filter(([, left]) => left > 0);
    for (const [index, left, right] of open) {
      const start = end;
      for (const message of cases[index]!.messages)
        if (rows.includes(`m${message}`)) end += messages.get(message)!.tokens;
      const [from, to] = [start, end].map(lengthOf) as [number, number];
      if (cases[index]!.width === CASE.width) {
        assert.ok(Math.abs(right - to) < 0.01, `${id}, case ${index}`);
      } else {
        // Only said: it stands in the aisle that follows.
        assert.ok(left >= from && right < to + CASE.width / 2);
      }
    }
    assert.ok(Math.abs(open.at(-1)![2] - row.share * SCALE) < 0.01, id);
  }
});

test("before it makes room, the row reaches over the line, and then it doesn't", () => {
  const ends = (["fills", "replaced"] as const).map(
    (id) => edges(rowOf(sceneOf(id))).at(-1)![2],
  );
  assert.ok(
    ends[0]! > LINE * SCALE - 1 && rowOf(sceneOf("fills")).share > LINE,
  );
  assert.ok(ends[1]! < (LINE * SCALE) / 2);
});

test("what is closed has left the scale", () => {
  const { at } = rowOf(sceneOf("replaced"));
  for (const index of blocks.flatMap((block) => block.cases))
    assert.ok(at[index]! + cases[index]!.width / 2 < 0);
});

test("the aisle opens beside the message that was asked for, and is free", () => {
  const asked: [Open, number][] = founds.map(({ line }) => [
    { message: numberOf(line) },
    numberOf(line),
  ]);
  for (const [open, message] of asked) {
    const row = rowOf(sceneOf("ask"), open);
    const [left, right] = [row.aisle! - AISLE / 2, row.aisle! + AISLE / 2];
    const all = edges(row);
    for (const [, from, to] of all)
      assert.ok(to <= left + 0.1 || from >= right - 0.1);
    const [, from, to] = all.find(([index]) =>
      cases[index]!.messages.includes(message),
    )!;
    assert.ok(Math.min(Math.abs(to - left), Math.abs(from - right)) < 0.1);
  }
});

test("only the old part moves when an aisle opens", () => {
  const closed = rowOf(sceneOf("ask"));
  const open = rowOf(sceneOf("ask"), { message: 5 });
  closed.at.forEach((x, index) => {
    if (cases[index]!.block === undefined) assert.equal(open.at[index], x);
  });
});
