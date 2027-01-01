import assert from "node:assert/strict";
import { test } from "node:test";

import { scenes } from "../_home/scenes";
import { NARROW, project, SIGN, viewOf } from "./view";

/** As in `Stage.astro`. */
const sizeAt = (width: number, screen: number) => {
  if (width <= NARROW)
    return { width, height: Math.min(width * 0.84, 36 * 16) };
  const isLow = screen <= 832;
  const taken = (isLow ? 13.25 : 15.5) + (width <= 79 * 16 ? 3.5 : 0);
  return {
    width,
    height: Math.min(Math.max(screen, 656) - taken * 16, width * 0.47, 64 * 16),
  };
};

test("the sign with the line is whole, or not in the picture", () => {
  const problems: string[] = [];
  for (let width = 320; width <= 2560; width += 4) {
    for (const screen of [640, 720, 832, 900, 1080, 1440]) {
      const size = sizeAt(width, screen);
      for (const { id } of scenes) {
        const view = viewOf(id, width);
        const [x, y, z] = SIGN.at;
        const [left, right] = [-1, 1].map(
          (side) => project([x + (side * SIGN.width) / 2, y, z], view, size)[0],
        );
        const isWhole = left! >= 0 && right! <= width - 4;
        const isAway = left! >= width || right! <= 0;
        const mustBeThere = width > NARROW || id === "fills";
        if (!isWhole && (mustBeThere || !isAway))
          problems.push(`${id} at ${width} x ${screen}: ${left} to ${right}`);
      }
    }
  }
  assert.deepEqual(problems.slice(0, 5), []);
});

test("a view has its point where it says", () => {
  const view = viewOf("ask", 1440);
  const size = { width: 1000, height: 500 };
  const [x, y] = project(view.at, view, size);
  assert.ok(Math.abs(x - 1000 * view.x) < 1e-9);
  assert.ok(Math.abs(y - 500 * view.y) < 1e-9);
});
