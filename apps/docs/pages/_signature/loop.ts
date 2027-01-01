/** Draws only while something moves, and only what can be seen. */
import type { Fonts } from "./paint.ts";
import type { Press } from "./press.ts";
import type { View } from "./view.ts";

export interface Loop {
  press: Press;
  /** Something has changed. */
  ask(): void;
  stop(): void;
}

export const isCalm = (): boolean =>
  matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The fonts of the page, as the canvas needs them. */
export function fontsOf(element: HTMLElement): Fonts {
  const { fontFamily } = getComputedStyle(element);
  const mono = getComputedStyle(document.documentElement).getPropertyValue(
    "--blume-font-mono",
  );
  return { body: fontFamily, mono: mono || "monospace" };
}

/**
 * Loads the press, and calls `frame` before each picture for the view of it. Nothing when
 * the browser can't draw it, or when the page is gone by then.
 */
export async function startLoop(
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  frame: (press: Press, seconds: number) => { view: View; isMoving: boolean },
  ready: (press: Press) => void,
): Promise<Loop | undefined> {
  const fonts = fontsOf(canvas);
  const [{ createPress }] = await Promise.all([
    import("./press.ts"),
    ...[fonts.body, fonts.mono].flatMap((family) =>
      [600, 700, 800].map((weight) =>
        document.fonts.load(`${weight} 20px ${family}`).catch(() => undefined),
      ),
    ),
  ]);
  if (signal.aborted) return undefined;
  const press = await createPress(canvas, fonts);
  if (!press) return undefined;
  await press.prepare();
  if (signal.aborted) {
    press.dispose();
    return undefined;
  }

  let request = 0;
  let last = 0;
  let isSeen = false;
  const paint = (time: number): void => {
    request = 0;
    const seconds = last ? Math.min((time - last) / 1000, 0.05) : 0;
    const moves = press.step(seconds);
    const { isMoving, view } = frame(press, seconds);
    press.draw(view, document.documentElement.dataset.theme === "dark");
    last = time;
    if (moves || isMoving) ask();
    else last = 0;
  };
  const ask = (): void => {
    if (request === 0 && isSeen) request = requestAnimationFrame(paint);
  };
  const fit = (): void => {
    const ratio = Math.min(devicePixelRatio, 2);
    press.resize(canvas.clientWidth, canvas.clientHeight, ratio);
    // Right away: a canvas with another size is empty until the next picture.
    if (isSeen) paint(performance.now());
  };
  const sizes = new ResizeObserver(fit);
  const themes = new MutationObserver(ask);
  const seen = new IntersectionObserver(([entry]) => {
    isSeen = entry!.isIntersecting;
    if (isSeen) ask();
    else {
      cancelAnimationFrame(request);
      request = last = 0;
    }
  });
  const stop = (): void => {
    for (const observer of [sizes, themes, seen]) observer.disconnect();
    cancelAnimationFrame(request);
    press.dispose();
  };
  press.resize(
    canvas.clientWidth,
    canvas.clientHeight,
    Math.min(devicePixelRatio, 2),
  );
  ready(press);
  sizes.observe(canvas);
  themes.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  seen.observe(canvas);
  return { press, ask, stop };
}
