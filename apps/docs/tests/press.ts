/** For the tests of the object on the home page and of its story. */
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

interface Spied {
  /** Everything that was written on a canvas, the newest last. */
  written: string[];
  /** How often the page asked for another frame. */
  frames: number;
  /** How many buffers of WebGL were given back. */
  freed: number;
}
declare global {
  var spied: Spied;
}

/** A picture can take a second on a computer without a graphics chip. */
export const SLOW = { timeout: 30_000 } as const;

/** Nothing is drawn without a graphics chip, and the computers of CI have none. */
export const allowSlow = (page: Page) =>
  page.addInitScript(() => {
    WebGL2RenderingContext.prototype.getExtension = () => null;
  });

/** Notes what the page writes, asks for and gives back. */
export const spy = (page: Page) =>
  page.addInitScript(() => {
    globalThis.spied = { written: [], frames: 0, freed: 0 };
    const pen = CanvasRenderingContext2D.prototype;
    const write = Reflect.get(pen, "fillText");
    pen.fillText = function (...parts) {
      spied.written.push(parts[0]);
      write.apply(this, parts);
    };
    const next = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = (run) => {
      spied.frames++;
      return next(run);
    };
    const gl = WebGL2RenderingContext.prototype;
    const free = Reflect.get(gl, "deleteBuffer");
    gl.deleteBuffer = function (buffer) {
      spied.freed++;
      free.call(this, buffer);
    };
  });

/** What is written on a canvas from now on, in one line. */
export async function writtenBy(
  page: Page,
  act: () => Promise<void>,
): Promise<string> {
  await page.evaluate(() => void (spied.written.length = 0));
  await act();
  await expect
    .poll(() => page.evaluate(() => spied.written.length), SLOW)
    .toBeGreaterThan(0);
  return page.evaluate(() => spied.written.join(" ").replaceAll(/\s+/gu, " "));
}

/** Frames that the page asks for in half a second. */
export async function framesIn(page: Page): Promise<number> {
  const before = await page.evaluate(() => spied.frames);
  await page.waitForTimeout(500);
  return (await page.evaluate(() => spied.frames)) - before;
}

export const ready = (page: Page, name = "stage") =>
  expect(page.locator(`[data-${name}]`).first()).toHaveAttribute(
    "data-ready",
    "",
    SLOW,
  );
