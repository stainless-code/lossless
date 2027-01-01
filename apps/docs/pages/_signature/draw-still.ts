/** Runs inside the built page, for `write-stills.ts`. */
import { founds } from "../_home/scenes.ts";
import type { SceneId } from "../_home/scenes.ts";
import { fontsOf } from "./loop.ts";
import { createPress } from "./press.ts";
import { sceneOf } from "./row.ts";
import { poseOf } from "./scene.ts";
import { NARROW, viewOf } from "./view.ts";

interface Options {
  scene: SceneId;
  /** Another thing to ask for than the first one. */
  topic?: number;
  layout: "wide" | "medium" | "small";
  theme: "light" | "dark";
  width: number;
  height: number;
}

declare global {
  var drawStill: (options: Options) => Promise<string>;
}

globalThis.drawStill = async ({
  height,
  layout,
  scene,
  theme,
  topic,
  width,
}) => {
  const canvas = document.createElement("canvas");
  const fonts = fontsOf(document.body);
  await Promise.all(
    [fonts.body, fonts.mono].flatMap((family) =>
      [600, 700, 800].map((weight) =>
        document.fonts.load(`${weight} 20px ${family}`),
      ),
    ),
  );
  const press = (await createPress(canvas, fonts))!;
  press.resize(width, height, 1);
  press.show(
    poseOf(
      sceneOf(scene),
      press.glass,
      fonts,
      topic === undefined ? undefined : founds[topic],
    ),
    true,
  );
  press.draw(
    viewOf(scene, layout === "wide" ? NARROW + 1 : NARROW),
    theme === "dark",
  );
  // In the same turn: later, the canvas is empty.
  const data = canvas.toDataURL("image/webp", 0.82);
  press.dispose();
  return data;
};
