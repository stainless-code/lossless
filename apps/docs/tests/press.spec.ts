import { expect as check, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { founds, scenes } from "../pages/_home/scenes";
import { CHAPTERS, marksAt, roomAt, SMALL } from "../pages/_signature/chapters";
import { story } from "../pages/_signature/index";
import { blocks, messages } from "../pages/_signature/row";
import { product } from "../product";
import { allowSlow, framesIn, ready, SLOW, spy, writtenBy } from "./press";

const expect = check.configure(SLOW);
const home = `${product.base}/`;
const storyPage = product.base + story.href;
// Small, because every picture takes long without a graphics chip.
test.use({
  actionTimeout: SLOW.timeout,
  viewport: { width: 360, height: 640 },
});
test.setTimeout(120_000);
const pick = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).click();

test.describe("what the press shows", () => {
  test.beforeEach(async ({ page }) => {
    await allowSlow(page);
    await spy(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
  });

  test("the glass has the words that were asked for", async ({ page }) => {
    await page.goto(home);
    await ready(page);
    const topics = ["the port", "the refund rule", "the failing test"];
    // From the last to the first, because the first one is there already.
    for (const index of [2, 1, 0]) {
      const text = await writtenBy(page, () => pick(page, topics[index]!));
      expect(text.replaceAll(/\s+([,.])/gu, "$1")).toContain(
        founds[index]!.text,
      );
      const summary = founds[index]!.summary!.replace("s", "");
      expect(text).toContain(`Behind summary ${summary}`);
      // For a screen reader too: the question, and the answer.
      await expect(page.locator("[data-status]")).toHaveText(
        `${founds[index]!.question} ${founds[index]!.text}`,
      );
      for (const other of founds.filter((_, at) => at !== index))
        expect(text).not.toContain(other.words);
    }
  });

  test("an open summary lists its messages, and no others", async ({
    page,
  }) => {
    await page.goto(home);
    await ready(page);
    for (const { covers, summary } of blocks) {
      const text = await writtenBy(page, () =>
        page
          .getByRole("button", {
            name: new RegExp(`^Open summary ${summary}:`),
          })
          .press("Enter"),
      );
      for (const [number, { text: said }] of messages) {
        if (covers.includes(number)) expect(text).toContain(said);
        else expect(text).not.toContain(said);
      }
    }
  });

  test("questions and summaries can be opened only where they are", async ({
    page,
  }) => {
    await page.goto(home);
    await ready(page);
    for (const { id, label } of scenes) {
      await pick(page, label);
      const topics = page.getByRole("button", { name: "the port" });
      const plates = page.getByRole("button", { name: /^Open summary/u });
      await expect(topics).toHaveCount(id === "ask" ? 1 : 0);
      await expect(plates).toHaveCount(
        id === "ask" || id === "replaced" ? blocks.length : 0,
      );
    }
  });

  test("the story goes from scene to scene, and back", async ({ page }) => {
    await page.goto(storyPage);
    await ready(page, "story");
    const canvas = page.locator("[data-story] canvas");
    const goTo = (id: string) =>
      page.evaluate((name) => {
        document
          .querySelector(`[data-chapter="${name}"] > div`)!
          .scrollIntoView({ behavior: "instant", block: "center" });
      }, id);
    const open = await writtenBy(page, () => goTo("card"));
    expect(open).toContain("src/db/health.ts");
    const found = await writtenBy(page, () => goTo("aisle"));
    expect(found.replaceAll(/\s+([,.])/gu, "$1")).toContain(founds[0]!.text);
    await goTo("1886");
    await page.waitForTimeout(400);
    const full = await canvas.screenshot();
    await goTo("rail");
    await page.waitForTimeout(400);
    expect((await canvas.screenshot()).equals(full)).toBe(false);
    const marks = page.locator("[data-mark]");
    const names = Object.keys(CHAPTERS);
    await expect(marks.and(page.locator("[data-on]"))).toHaveCount(
      names.indexOf("rail") + 1,
    );
    await expect(
      marks.and(page.locator('[aria-current="step"]')),
    ).toHaveAttribute("href", "#rail");
  });
});

test.describe("when it draws", () => {
  test.beforeEach(async ({ page }) => {
    await allowSlow(page);
    await spy(page);
  });

  test("it rests when nothing moves", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(home);
    await ready(page);
    await pick(page, "It makes room");
    await expect.poll(() => framesIn(page)).toBe(0);
  });

  test("it is drawn again in the colors of the other theme", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
    await page.goto(home);
    await ready(page);
    await expect.poll(() => framesIn(page)).toBe(0);
    const before = await page.evaluate(() => spied.frames);
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await expect
      .poll(() => page.evaluate(() => spied.frames))
      .toBeGreaterThan(before);
  });

  test("it rests out of sight, and goes on afterwards", async ({ page }) => {
    await page.goto(home);
    await ready(page);
    await page
      .getByRole("button", { name: "It fills up" })
      .evaluate((button: HTMLElement) => {
        button.click();
        scrollTo({ top: 4000, behavior: "instant" });
      });
    // Until the browser has noticed it. The motion takes longer than that.
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() => setTimeout(resolve, 100)),
          );
        }),
    );
    expect(await framesIn(page)).toBe(0);
    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    await expect.poll(() => framesIn(page)).toBeGreaterThan(0);
  });

  test("it ends with the page", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(home);
    await ready(page);
    for (const [link, next] of [
      [page.getByRole("link", { name: story.label }).first(), "story"],
      [page.getByRole("link", { name: "Open an aisle" }), "stage"],
    ] as const) {
      const before = await page.evaluate(() => spied.freed);
      await link.click();
      await expect(page.locator(`[data-${next}]`).first()).toBeAttached();
      await expect
        .poll(() => page.evaluate(() => spied.freed))
        .toBeGreaterThan(before + 20);
      await ready(page, next);
    }
    await expect.poll(() => framesIn(page)).toBe(0);
  });
});

test("the press turns by hand, and comes back", async ({ page }) => {
  await allowSlow(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(home);
  await ready(page);
  const summary = page.locator("[data-plate]:visible").first();
  const place = () =>
    summary.evaluate((element: HTMLElement) => element.style.translate);
  const before = await place();
  const { height, width, x, y } = (await summary.boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2 + 90, y + height / 2, { steps: 3 });
  await expect.poll(place).not.toBe(before);
  await page.mouse.up();
  await expect.poll(place).toBe(before);
  // To pull it is not to press it.
  await expect(summary).toHaveAttribute("aria-pressed", "false");
  await summary.click();
  await expect(summary).toHaveAttribute("aria-pressed", "true");
});

test("the picture of the moment stays when the graphics are lost", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const gl = WebGL2RenderingContext.prototype;
    const get = Reflect.get(gl, "getExtension");
    const only = "WEBGL_lose_context";
    gl.getExtension = function (this: WebGL2RenderingContext, name: string) {
      return name === only ? Reflect.apply(get, this, [only]) : null;
    } as typeof gl.getExtension;
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const [address, name] of [
    [home, "stage"],
    [storyPage, "story"],
  ] as const) {
    await page.goto(address);
    await ready(page, name);
    if (name === "stage") await pick(page, "the refund rule");
    await page.locator(`[data-${name}] canvas`).evaluate((canvas) => {
      const context = (canvas as HTMLCanvasElement).getContext("webgl2")!;
      context.getExtension("WEBGL_lose_context")!.loseContext();
    });
    const still = page.locator(`[data-${name}] .still`);
    await expect(still).toBeVisible();
    await expect(still).toHaveCSS(
      "background-image",
      name === "stage" ? /ask-1-medium/u : /ask-small/u,
    );
  }
});

test("a huge file is shown only for the agent that treats it so", async ({
  page,
}) => {
  await page.goto(home);
  const scene = page.getByRole("button", { name: "A huge file" });
  await scene.click();
  // On the label, as a person does. A click that isn't forced waits until the page stands still.
  const choose = async (agent: string) => {
    const radio = page.getByRole("radio", { name: agent, exact: true }).first();
    await page.locator("label", { has: radio }).first().click();
    await expect(radio).toBeChecked();
  };
  await choose("OpenCode");
  await expect(scene).toBeHidden();
  await expect(page.locator("[data-got]")).toContainText("48213");
  await page.reload();
  await expect(scene).toBeHidden();
  await choose("Pi");
  await expect(scene).toBeVisible();
});

test("no text of the story lies where the press has its room", async ({
  page,
}) => {
  // The unit tests check that the press stays in this room.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(storyPage);
  const problems: string[] = [];
  for (const [width, height] of [
    [320, 640],
    [390, 844],
    [768, 1024],
    [1024, 768],
    [1152, 800],
    [1153, 800],
    [1280, 720],
    [1440, 900],
    [1920, 1080],
    [2560, 1440],
  ] as const) {
    await page.setViewportSize({ width, height });
    const marks = (await page
      .getByRole("navigation", { name: "Chapters" })
      .boundingBox())!;
    const expected = marksAt(width, height);
    for (const side of ["width", "height"] as const)
      expect(Math.abs(marks[side] - expected[side])).toBeLessThan(3);
    for (const name of Object.keys(CHAPTERS)) {
      const text = await page
        .locator(`[data-chapter="${name}"] > div`)
        .evaluate((element, isSmall) => {
          const section = element.parentElement!;
          if (isSmall) section.scrollIntoView({ behavior: "instant" });
          else element.scrollIntoView({ behavior: "instant", block: "center" });
          const { right, top } = element.getBoundingClientRect();
          // The first one stands at the top of the page, below the header.
          return { right, top: top - section.getBoundingClientRect().top };
        }, width <= SMALL);
      const room = roomAt(name, width, height);
      const isBeside = text.right <= room.left;
      const isBelow = text.top >= room.top + room.height;
      if (!(width <= SMALL ? isBelow : isBeside))
        problems.push(`${name} at ${width} x ${height}`);
    }
  }
  expect(problems).toEqual([]);
});
