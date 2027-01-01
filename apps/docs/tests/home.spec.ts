import { expect, test } from "@playwright/test";

import { agents, engine } from "../agents";
import { story } from "../pages/_signature/index";
import { product } from "../product";
import { allowSlow, ready, SLOW } from "./press";

test.beforeEach(({ page }) => page.goto(`${product.base}/`));

for (const [name, viewport] of [
  ["desktop", { width: 1440, height: 900 }],
  ["laptop", { width: 1280, height: 720 }],
  ["phone", { width: 390, height: 844 }],
] as const) {
  test.describe(name, () => {
    test.use({ viewport });

    test("the first screen has the line to install", async ({ page }) => {
      test.skip(name === "phone", "There, the drawing comes first");
      await expect(page.getByText(product.install).first()).toBeInViewport();
    });

    test("each scene shows what it says", async ({ page }) => {
      const stage = page.getByRole("region", { name: "A session, replayed" });
      const got = stage.locator("[data-got]");
      for (const [scene, says] of [
        ["It fills up", "of the context is full"],
        ["It makes room", "Before, it was 73%"],
        ["Weeks of work", "to 1"],
        ["A huge file", "characters are kept"],
        ["You ask", "word for word"],
      ] as const) {
        const button = stage.getByRole("button", { name: scene });
        await button.click();
        await expect(button).toHaveAttribute("aria-pressed", "true");
        await expect(got).toContainText(says);
      }
      await stage.getByRole("button", { name: "the refund rule" }).click();
      await expect(got).toContainText("word for word");
      await expect(got).not.toContainText("48213");
    });
  });
}

test("the scenes work from the keyboard, and without motion", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  const scene = page.getByRole("button", { name: "It fills up" });
  await scene.focus();
  await page.keyboard.press("Enter");
  await expect(scene).toBeFocused();
  await expect(page.locator("[data-got]")).toContainText(
    "of the context is full",
  );
});

test("the agent chosen here counts on the docs pages, too", async ({
  page,
}) => {
  const pickers = page.getByRole("combobox", { name: "Your agent" });
  await pickers.first().selectOption("OpenCode");
  await expect(pickers.last()).toHaveValue("OpenCode");
  await expect(
    page.getByText("opencode plugin add opencode-lossless").first(),
  ).toBeVisible();
  await expect(page.getByText(product.install).first()).toBeHidden();
  await page.goto(`${product.base}/settings/when-to-replace`);
  await expect(page.getByRole("radio", { name: "OpenCode" })).toBeChecked();
});

for (const { first, id, install, name, page: address } of [...agents, engine])
  test(`the home page has the way into ${name}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", ({ message }) => errors.push(message));
    // The preview of Blume has no answer to a question mark on the first page.
    await page.route(/\?agent=/u, async (route) =>
      route.fulfill({
        response: await route.fetch({
          url: route.request().url().split("?")[0]!,
        }),
      }),
    );
    await page.goto(`${product.base}/?agent=${id}`);
    const row = page.locator(".install").first();
    const line = row.locator("p:visible");
    await expect(row.getByRole("combobox")).toHaveValue(name);
    await expect(row.getByText(install)).toBeVisible();
    await expect(line).toContainText(first);
    // A page without parts for this agent still shows its first one.
    await page.evaluate(
      ([key, value]) => localStorage.setItem(key!, value!),
      ["blume-view", name],
    );
    await page.goto(`${product.base}/settings/when-to-replace`);
    await expect(
      page.locator("[data-blume-view]:visible").first(),
    ).toBeVisible();
    await page.goto(`${product.base}${address}`);
    await expect(page.locator("h1")).toBeVisible();
    expect(errors).toEqual([]);
  });

test("the rows to install stay as they are, whatever is chosen", async ({
  page,
}) => {
  const rows = page.locator(".install");
  const row = rows.first();
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const width of [320, 390, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    for (const each of await rows.all()) {
      const picker = each.getByRole("combobox");
      const { height } = (await each.boundingBox())!;
      for (const option of await picker.locator("option").all()) {
        await picker.selectOption((await option.getAttribute("value"))!);
        expect((await each.boundingBox())!.height).toBe(height);
      }
      const keys = each.locator(".commands .sc-key");
      for (const key of await keys.all())
        expect(
          (await key.boundingBox())!.height,
          `two lines at most at ${width}`,
        ).toBeLessThan(56);
    }
  }
  await expect(
    row.getByRole("link", { name: "Say which one you need" }),
  ).toBeVisible();
});

test("the line under the command can be read in both themes", async ({
  page,
}) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const line = page.locator(".end .install p:visible");
    await line.scrollIntoViewIfNeeded();
    const bright = await line.evaluate((text) =>
      [text, text.querySelector("a")!].map((each) => {
        const context = document.createElement("canvas").getContext("2d")!;
        context.fillStyle = getComputedStyle(each).color;
        context.fillRect(0, 0, 1, 1);
        return Math.min(...context.getImageData(0, 0, 1, 1).data.slice(0, 3));
      }),
    );
    for (const value of bright)
      expect(value, `on black, ${colorScheme}`).toBeGreaterThan(150);
  }
});

test.describe("without a script", () => {
  test.use({ javaScriptEnabled: false });
  test("the picker shows the command of the choice", async ({ page }) => {
    const row = page.locator(".install").first();
    await row.getByRole("combobox").selectOption("DeepSeek harness");
    await expect(row.getByText(/^dsh plugin/u)).toBeVisible();
    await expect(row.getByText(product.install)).toBeHidden();
  });
});

test("the sign with the line is whole at every width", async ({ page }) => {
  test.setTimeout(180_000);
  await allowSlow(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await ready(page);
  await page.getByRole("button", { name: "It fills up" }).click();
  for (const width of [320, 390, 768, 1100, 1233, 1440, 1920, 2560]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(
        async () => {
          const box = await page.locator("[data-sign]").boundingBox();
          return box !== null && box.x >= 0 && box.x + box.width <= width;
        },
        { message: `at ${width}`, ...SLOW },
      )
      .toBe(true);
  }
});

for (const [name, height] of [
  ["phone", 844],
  ["small phone", 667],
] as const) {
  test(`on a ${name}, what moves is in sight when somebody asks`, async ({
    page,
  }) => {
    await allowSlow(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 375, height });
    await page.reload();
    await ready(page);
    const topic = page.getByRole("button", { name: "the refund rule" });
    await topic.evaluate((button) => button.scrollIntoView({ block: "start" }));
    await topic.click();
    await expect(topic).toBeInViewport();
    await expect(page.locator("[data-stage] canvas")).toBeInViewport({
      ratio: 0.8,
    });
  });
}

test("a summary opens from the keyboard, and says what is behind it", async ({
  page,
}) => {
  await allowSlow(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await ready(page);
  const summary = page.getByRole("button", { name: /^Open summary 18/u });
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(summary).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-got]")).toContainText("#18");
  await expect(page.locator("[data-status]")).toContainText("port 48213");
});

test("without WebGL there is a picture, and the words still change", async ({
  page,
}) => {
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
  });
  await page.reload();
  const stage = page.locator("[data-stage]");
  await expect(stage).toHaveAttribute("data-flat", "", { timeout: 15_000 });
  await expect(page.locator("[data-got]")).toContainText("48213");
  const picture = stage.locator(".still");
  for (const [button, name, says] of [
    ["the port", "ask-wide", "48213"],
    ["the refund rule", "ask-1-wide", "Never refund"],
    ["the failing test", "ask-2-wide", "1999"],
    ["It fills up", "fills-wide", "73%"],
    ["It makes room", "replaced-wide", "28%"],
    ["Weeks of work", "higher-wide", "8 to 1"],
    ["Yesterday", "earlier-wide", "yesterday"],
    ["A huge file", "large-wide", "46,613"],
  ] as const) {
    await page.getByRole("button", { name: button }).click();
    await expect(page.locator("[data-got]")).toContainText(says);
    await expect(picture).toHaveCSS(
      "background-image",
      new RegExp(`/${name}-light\\.`, "u"),
    );
  }
});

test("the plate leads to the story, and the story follows the reader", async ({
  page,
}) => {
  await page.getByRole("link", { name: story.label }).first().click();
  await expect(page).toHaveURL(new RegExp(`${story.href}$`, "u"));
  const chapters = page.getByRole("navigation", { name: "Chapters" });
  await expect(chapters.getByRole("link").first()).toHaveAttribute(
    "aria-current",
    "step",
  );
  await chapters.getByRole("link").last().click();
  await expect(chapters.getByRole("link").last()).toHaveAttribute(
    "aria-current",
    "step",
  );
  await expect(page.getByText("Sources:")).toBeInViewport();
});
