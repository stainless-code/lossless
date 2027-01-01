import assert from "node:assert/strict";
import { test } from "node:test";

import { scenes } from "../_home/scenes";
import { poseOf } from "./scene";

const fonts = { body: "sans-serif", mono: "monospace" };
const poses = scenes.map(
  (scene) => [scene.id, poseOf(scene, [1, 1], fonts)] as const,
);

test("only the large summary shows the smaller ones it was made of", () => {
  for (const [id, pose] of poses)
    assert.equal(Boolean(pose.hasParts), id === "higher", id);
});

test("only the row of yesterday has its sign", () => {
  for (const [id, pose] of poses)
    assert.equal(pose.header?.text === "Yesterday", id === "earlier", id);
});
