/**
 * Makes the pictures of `Still.astro` and the one for shared links from the real scene:
 * `bun pages/_signature/write-stills.ts`, after `bun run build`. It draws them inside the
 * built home page, because that has the fonts.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { chromium } from "@playwright/test";

import { product } from "../../product";

const PORT = 4329;
const here = import.meta.dirname;
const app = join(here, "../..");
const home = `http://localhost:${PORT}${product.base}/`;

const built = await Bun.build({
  entrypoints: [join(here, "draw-still.ts")],
  format: "iife",
  minify: true,
  target: "browser",
});
const server = Bun.spawn(["bunx", "blume", "preview", "--port", String(PORT)], {
  cwd: app,
  stderr: "ignore",
  stdout: "ignore",
});
const browser = await chromium.launch({
  args: ["--use-angle=metal"],
  ...(process.env.BROWSER_PATH && { executablePath: process.env.BROWSER_PATH }),
});
try {
  for (let tries = 0; tries < 50; tries++) {
    if (await fetch(home).catch(() => undefined)) break;
    await Bun.sleep(200);
  }
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await page.goto(home);
  await page.addScriptTag({ content: await built.outputs[0]!.text() });
  const draw = async (
    options: Parameters<typeof globalThis.drawStill>[0],
  ): Promise<string> =>
    page.evaluate((given) => globalThis.drawStill(given), options);

  /** The two that every visitor can see are sharper than those without WebGL. */
  const layouts = [
    ["wide", 2340, 900],
    ["medium", 1800, 840],
    ["small", 1080, 840],
  ] as const;
  const moments = [
    { name: "fills", scene: "fills", isFirst: true },
    { name: "ask", scene: "ask", isFirst: true },
    { name: "ask-1", scene: "ask", topic: 1 },
    { name: "ask-2", scene: "ask", topic: 2 },
    { name: "replaced", scene: "replaced" },
    { name: "higher", scene: "higher" },
    { name: "earlier", scene: "earlier" },
    { name: "large", scene: "large" },
  ] as const;
  for (const moment of moments) {
    const isFirst = "isFirst" in moment;
    const scale = isFirst ? 1 : 0.62;
    for (const [layout, width, height] of layouts) {
      if (layout === "small" && !isFirst) continue;
      for (const theme of ["light", "dark"] as const) {
        const data = await draw({
          scene: moment.scene,
          ...("topic" in moment && { topic: moment.topic }),
          layout,
          theme,
          width: Math.round(width * scale),
          height: Math.round(height * scale),
        });
        writeFileSync(
          join(here, `stills/${moment.name}-${layout}-${theme}.webp`),
          Buffer.from(data.split(",")[1]!, "base64"),
        );
      }
    }
  }

  // For shared links: the press on the paper of the page, with the question.
  const press = await draw({
    scene: "ask",
    layout: "wide",
    theme: "light",
    width: 1800,
    height: 800,
  });
  await page.setViewportSize({ width: 1200, height: 630 });
  await page.evaluate((picture) => {
    const mark = document.querySelector(".lockup .tool")!.cloneNode(true);
    const question = document.querySelector("h1")!.cloneNode(true);
    const image = Object.assign(new Image(), { src: picture });
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;inset:0";
    image.style.cssText =
      "position:absolute;top:-12px;left:600px;height:455px;max-width:none;translate:-52% 0";
    (question as HTMLElement).style.cssText =
      "position:absolute;left:56px;bottom:44px;font-size:78px";
    (mark as HTMLElement).style.cssText =
      "position:absolute;left:56px;top:40px;display:flex;align-items:center;font-size:34px;zoom:1.25";
    box.append(image, mark, question);
    for (const child of document.body.children)
      (child as HTMLElement).style.display = "none";
    document.body.append(box);
    return image.decode();
  }, press);
  await page.screenshot({ path: join(app, "public/home.png") });
} finally {
  await browser.close();
  server.kill();
}
