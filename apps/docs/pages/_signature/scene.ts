/** What the press shows in each scene, and when somebody opens something. */
import { recording } from "../_home/scenes.ts";
import type { Found, Scene } from "../_home/scenes.ts";
import { paintCode, paintList, paintWords } from "./paint.ts";
import type { Fonts, Pen } from "./paint.ts";
import type { Pose, Press } from "./press.ts";
import { blocks, LOG, messages, numberOf, rowOf } from "./row.ts";

type Glass = Press["glass"];

/** The found message, or the one of the scene, word for word. */
export function poseOf(
  scene: Scene,
  glass: Glass,
  fonts: Fonts,
  found: Found | undefined = scene.found,
): Pose {
  if (scene.id === "higher") {
    const { summary, title } = blocks[0]!;
    return {
      row: rowOf(scene),
      hasParts: true,
      header: { number: summary, text: title },
    };
  }
  if (scene.id === "large") {
    const { description } = recording.largeFile;
    return {
      row: { ...rowOf(scene), aisle: LOG.aisle },
      hasLog: true,
      paint: (pen: Pen) =>
        paintCode(pen, fonts, glass, "In place of the log", description),
    };
  }
  if (!found) return { row: rowOf(scene) };
  const message = numberOf(found.line);
  const isEarlier = scene.id === "earlier";
  const summary = blocks.find(({ covers }) =>
    covers.includes(message),
  )!.summary;
  return {
    row: rowOf(scene, { message }),
    lit: summary,
    ...(isEarlier && { header: { text: "Yesterday" } }),
    paint: (pen) =>
      paintWords(pen, fonts, glass, {
        title: isEarlier
          ? `Message ${message}, from yesterday`
          : `Message ${message}, behind #${summary}`,
        text: found.text,
        words: found.words,
      }),
  };
}

/** Everything that a summary stands for. */
export function openPose(
  scene: Scene,
  glass: Glass,
  fonts: Fonts,
  summary: number,
): Pose {
  const { covers } = blocks.find((block) => block.summary === summary)!;
  return {
    row: rowOf(scene, { summary }),
    lit: summary,
    paint: (pen) =>
      paintList(
        pen,
        fonts,
        glass,
        `Behind #${summary}`,
        covers.map((message) => {
          const { role, text } = messages.get(message)!;
          return {
            mark: String(message),
            text,
            isCode: role === "read",
            isLoud: role === "user",
          };
        }),
      ),
  };
}
