/** Turns the press while you scroll through its story. */
import { chapterView, CHAPTERS, SMALL } from "./chapters.ts";
import { fontsOf, isCalm, startLoop } from "./loop.ts";
import type { Loop } from "./loop.ts";
import { blocks, sceneOf } from "./row.ts";
import { openPose, poseOf } from "./scene.ts";
import { between } from "./view.ts";

const smooth = (share: number): number => share * share * (3 - 2 * share);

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
    const isSmall = innerWidth <= SMALL;
    const at = chapters.map((chapter) => {
      const { height, top } =
        chapter.firstElementChild!.getBoundingClientRect();
      // Beside the press, its middle counts. Below it, where it begins.
      return isSmall
        ? top - innerHeight * 0.6
        : top + height / 2 - innerHeight / 2;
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
  canvas.addEventListener(
    "webglcontextlost",
    () => {
      loop?.stop();
      loop = undefined;
      page.dataset.flat = "";
      delete page.dataset.ready;
    },
    { signal },
  );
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
