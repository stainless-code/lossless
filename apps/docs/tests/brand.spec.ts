import { expect as check, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { product } from "../product";
import { SLOW } from "./press";

const expect = check.configure(SLOW);
// Small, because every picture takes long without a graphics chip.
test.use({
  actionTimeout: SLOW.timeout,
  viewport: { width: 360, height: 640 },
});
test.setTimeout(120_000);

/** As on a computer with a graphics chip, or with none at all. */
async function openBrand(page: Page, hasGraphics: boolean): Promise<string[]> {
  await page.addInitScript((answer) => {
    const get = Reflect.get(HTMLCanvasElement.prototype, "getContext");
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      kind: string,
      options?: WebGLContextAttributes,
    ) {
      if (kind !== "webgl2") return Reflect.apply(get, this, [kind, options]);
      return answer
        ? Reflect.apply(get, this, [
            kind,
            { ...options, failIfMajorPerformanceCaveat: false },
          ])
        : null;
    } as typeof HTMLCanvasElement.prototype.getContext;
    const gl = WebGL2RenderingContext.prototype;
    const extension = Reflect.get(gl, "getExtension");
    gl.getExtension = function (this: WebGL2RenderingContext, name: string) {
      return name === "WEBGL_lose_context"
        ? Reflect.apply(extension, this, [name])
        : null;
    } as typeof gl.getExtension;
  }, hasGraphics);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (/\/steel\.[^/]+\.js$/u.test(request.url())) scripts.push(request.url());
  });
  await page.goto(`${product.base}/brand`);
  await page.waitForLoadState("networkidle");
  expect(scripts).toHaveLength(0);
  return scripts;
}
const stageOf = (page: Page) => page.locator("[data-stage]");

test("the logo in 3D loads when somebody comes near, and turns by hand", async ({
  page,
}) => {
  const scripts = await openBrand(page, true);
  const milled = page.getByRole("button", { name: "Milled" });
  await milled.focus();
  await expect(stageOf(page)).toHaveAttribute("data-ready", "");
  expect(scripts).toHaveLength(1);
  await page.keyboard.press("Enter");
  await expect(milled).toHaveAttribute("aria-pressed", "true");

  const canvas = stageOf(page).locator("canvas");
  await canvas.scrollIntoViewIfNeeded();
  const before = await canvas.screenshot();
  const { height, width, x, y } = (await canvas.boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2 + 90, y + height / 2);
  await page.mouse.up();
  await expect
    .poll(async () => (await canvas.screenshot()).equals(before))
    .toBe(false);

  const saved = page.waitForEvent("download", SLOW);
  await page.getByRole("button", { name: "Save this view" }).click();
  expect((await saved).suggestedFilename()).toBe("lossless-milled.png");

  // When the graphics are lost, the picture of the same finish comes back.
  await canvas.evaluate((element: HTMLCanvasElement) =>
    element
      .getContext("webgl2")!
      .getExtension("WEBGL_lose_context")!
      .loseContext(),
  );
  const picture = page.getByAltText("The Lossless logo in steel");
  await expect(picture).toBeVisible();
  await expect(picture).toHaveAttribute("src", /milled/u);
  await expect(page.getByRole("button", { name: "Save this" })).toBeHidden();
});

test("without WebGL, the logo stays a picture", async ({ page }) => {
  const scripts = await openBrand(page, false);
  await page.getByRole("button", { name: "Milled" }).click();
  const picture = page.getByAltText("The Lossless logo in steel");
  await expect(picture).toBeVisible();
  await expect(picture).toHaveAttribute("src", /milled/u);
  await expect(page.getByRole("button", { name: "Play the" })).toBeHidden();
  await page.waitForLoadState("networkidle");
  expect(scripts).toHaveLength(0);
});
