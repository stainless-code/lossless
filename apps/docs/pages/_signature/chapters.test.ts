import assert from "node:assert/strict";
import { test } from "node:test";

import { CHAPTERS, chapterView, isSignHidden, roomAt, SMALL } from "./chapters";
import { CASE, FLOOR } from "./row";
import { project } from "./view";
import type { Point } from "./view";

const SCREENS = [
  [320, 640],
  [375, 667],
  [390, 844],
  [768, 1024],
  [1024, 768],
  [1100, 800],
  [1152, 900],
  [1153, 900],
  [1280, 720],
  [1440, 900],
  [1920, 1080],
  [2560, 1300],
  [2560, 1440],
] as const;
const DEPTH = CASE.depth / 2;

/** How far the cases between two places reach on the page. */
function reach(
  name: string,
  [width, height]: readonly [number, number],
  points: readonly Point[],
) {
  const view = chapterView(name, width, height);
  const spots = points.map((point) => project(point, view, { width, height }));
  const [xs, ys] = [spots.map(([x]) => x), spots.map(([, y]) => y)];
  return {
    left: Math.min(...xs),
    right: Math.max(...xs),
    top: Math.min(...ys),
    bottom: Math.max(...ys),
  };
}
const casesAt = (from: number, to: number): Point[] =>
  [from, to].flatMap((x) =>
    [0.5, CASE.height].flatMap((y) =>
      [-DEPTH, DEPTH].map((z): Point => [x, y, z]),
    ),
  );

for (const name of Object.keys(CHAPTERS)) {
  test(`${name}: what it tells of is in the picture, and not behind the text`, () => {
    const chapter = CHAPTERS[name]!;
    for (const screen of SCREENS) {
      const [width, height] = screen;
      const room = roomAt(name, width, height);
      const { from, to } =
        (width <= SMALL && chapter.small) ||
        (chapter as { from: number; to: number });
      const { bottom, left, right, top } = reach(
        name,
        screen,
        casesAt(from, to),
      );
      const where = `at ${width} x ${height}`;
      assert.ok(left >= room.left - 1, `${where}: left ${left}`);
      assert.ok(
        right <= room.left + room.width + 1,
        `${where}: right ${right}`,
      );
      assert.ok(top >= room.top - 1, `${where}: top ${top}`);
      assert.ok(bottom <= room.top + room.height + 1, `${where}: ${bottom}`);
    }
  });
}

test("the floor isn't behind a headline without a plate", () => {
  for (const name of ["start", "end"]) {
    for (const screen of SCREENS.filter(([width]) => width > SMALL)) {
      const { left } = reach(name, screen, [
        [FLOOR.left, -2.3, 9],
        [FLOOR.left, -2.3, -9],
        [0, -2.3, 9],
      ]);
      assert.ok(
        left >= roomAt(name, screen[0], screen[1]).left - 1,
        String(screen),
      );
    }
  }
});

test("the marks of the chapters never lie on the sign", () => {
  const problems: string[] = [];
  for (let width = 320; width <= 2560; width += 8) {
    for (const height of [640, 720, 900, 1080, 1440]) {
      for (const name of Object.keys(CHAPTERS)) {
        if (isSignHidden(chapterView(name, width, height), width, height))
          problems.push(`${name} at ${width} x ${height}`);
      }
    }
  }
  assert.deepEqual(problems.slice(0, 5), []);
});
