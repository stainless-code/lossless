import assert from "node:assert/strict";
import { test } from "node:test";

import { scenes } from "../../_home/scenes";
import { placesOf, ROOM } from "./layout";

for (const scene of scenes) {
  test(`"${scene.label}" fits on the desk, and nothing lies on something else`, () => {
    for (const places of Object.values(placesOf(scene))) {
      const shown = Object.values(places)
        .filter(([, , isShown]) => isShown)
        .sort(([a], [b]) => a - b);
      shown.forEach(([top, height], index) => {
        assert.ok(top + height <= (shown[index + 1]?.[0] ?? ROOM));
      });
    }
  });
}
