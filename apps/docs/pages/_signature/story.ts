/** Turns the press while you scroll through its story. */
import type { SceneId } from "../_home/scenes.ts";
import { fontsOf, isCalm, startLoop } from "./loop.ts";
import type { Loop } from "./loop.ts";
import { blocks, sceneOf } from "./row.ts";
import { openPose, poseOf } from "./scene.ts";
import { between } from "./view.ts";
import type { Point, View } from "./view.ts";

interface Chapter {
  shows: SceneId | "open";
  at: Point;
  yaw: number;
  lift: number;
  /** How many units of the press fit into the width. */
  span: number;
  /** On a small screen, when it needs another one there. */
  small?: { at?: Point; span: number };
}

/** For each `data-chapter`. */
const CHAPTERS: Record<string, Chapter> = {
  start: {
    shows: "replaced",
    at: [-7, 5, 0],
    yaw: -0.62,
    lift: 0.34,
    span: 72,
    small: { at: [-4, 5, 0], span: 34 },
  },
  1886: {
    shows: "fills",
    at: [13, 5, 0],
    yaw: -0.95,
    lift: 0.26,
    span: 62,
    small: { span: 36 },
  },
  1887: {
    shows: "fills",
    at: [18, 6, 2],
    yaw: 0.52,
    lift: 0.12,
    span: 58,
    small: { span: 30 },
  },
  1890: {
    shows: "replaced",
    at: [-4, 4.6, 0],
    yaw: 0.34,
    lift: 0.62,
    span: 62,
    small: { at: [-4, 4.6, 0], span: 34 },
  },
  burial: {
    shows: "replaced",
    at: [-13, 6, 4],
    yaw: -0.92,
    lift: 0.2,
    span: 40,
    small: { at: [-14, 6, 4], span: 22 },
  },
  card: {
    shows: "open",
    at: [-16, 6, 4],
    yaw: -0.2,
    lift: 0.16,
    span: 46,
    small: { at: [-19, 6, 4], span: 20 },
  },
  rail: {
    shows: "replaced",
    at: [9, 3, 6],
    yaw: -0.24,
    lift: 0.4,
    span: 86,
    small: { at: [14, 2, 6], span: 46 },
  },
  aisle: {
    shows: "ask",
    at: [-16, 6, 4],
    yaw: -0.3,
    lift: 0.2,
    span: 44,
    small: { at: [-19, 6.4, 4], span: 19 },
  },
  end: {
    shows: "ask",
    at: [-13, 5, 0],
    yaw: -0.5,
    lift: 0.34,
    span: 76,
    small: { at: [-13, -1, 0], span: 34 },
  },
};
/** Where the text moves from beside the press to below it. See `Story.astro`. */
const SMALL = 960;
const smooth = (share: number): number => share * share * (3 - 2 * share);

export const chapterView = (
  name: string,
  width: number,
  height: number,
): View => {
  const { at, lift, small, span, yaw } = CHAPTERS[name]!;
  const isSmall = width <= SMALL;
  // A very wide screen shows more of the floor, and not a larger press.
  const ratio = Math.min(width / height, 1.6);
  return {
    at: (isSmall && small?.at) || at,
    yaw,
    lift,
    height: ((isSmall && small?.span) || span) / ratio,
    x: isSmall ? 0.5 : 0.66,
    y: isSmall ? 0.34 : 0.52,
  };
};

export function startStory(page: HTMLElement): () => void {
  const canvas = page.querySelector("canvas")!;
  const chapters = [...page.querySelectorAll<HTMLElement>("[data-chapter]")];
  const marks = [...page.querySelectorAll<HTMLElement>("[data-mark]")];
  const fonts = fontsOf(canvas);
  const gone = new AbortController();
  const { signal } = gone;
  let loop: Loop | undefined;
  let shown = "";

  /** Which text is in the middle of its place, and how far it is to the next. */
  const position = (): number => {
    const middle = innerHeight * (innerWidth > SMALL ? 0.5 : 0.74);
    const at = chapters.map((chapter) => {
      const { height, top } =
        chapter.firstElementChild!.getBoundingClientRect();
      return top + height / 2 - middle;
    });
    const next = at.findIndex((distance) => distance > 0);
    if (next === 0) return 0;
    if (next === -1) return chapters.length - 1;
    const before = at[next - 1]!;
    return next - 1 - before / (at[next]! - before);
  };
  const nameOf = (index: number): string =>
    chapters[Math.min(index, chapters.length - 1)]!.dataset.chapter!;

  const mark = (now: number): void =>
    marks.forEach((link, index) => {
      link.toggleAttribute("data-on", index <= now);
      if (index === now) link.setAttribute("aria-current", "step");
      else link.removeAttribute("aria-current");
    });
  const show = (now: number, calm: boolean): void => {
    const { shows } = CHAPTERS[nameOf(now)]!;
    if (!loop || shows === shown) return;
    const { glass } = loop.press;
    shown = shows;
    loop.press.show(
      shows === "open"
        ? openPose(sceneOf("ask"), glass, fonts, blocks[0]!.summary)
        : poseOf(sceneOf(shows), glass, fonts),
      calm,
    );
  };

  addEventListener(
    "scroll",
    () => {
      const now = Math.round(position());
      mark(now);
      show(now, isCalm());
      loop?.ask();
    },
    { passive: true, signal },
  );
  mark(Math.round(position()));
  void startLoop(
    canvas,
    signal,
    () => {
      const at = position();
      const index = Math.floor(at);
      const way = Math.min(Math.max((at - index - 0.15) / 0.7, 0), 1);
      const { clientHeight: height, clientWidth: width } = canvas;
      page.dataset.ready = "";
      return {
        view: between(
          chapterView(nameOf(index), width, height),
          chapterView(nameOf(index + 1), width, height),
          isCalm() ? Math.round(way) : smooth(way),
        ),
        isMoving: false,
      };
    },
    (press) => {
      loop = { ask: () => {}, press, stop: () => {} };
      show(Math.round(position()), true);
    },
  ).then((started) => {
    loop = started;
    page.toggleAttribute("data-flat", !started && !signal.aborted);
  });

  return () => {
    gone.abort();
    loop?.stop();
  };
}
