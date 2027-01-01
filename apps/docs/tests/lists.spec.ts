import { readdirSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { product } from "../product";

const changelog = `${product.base}/changelog`;
const roadmap = `${product.base}/roadmap`;
const releases = readdirSync(
  join(import.meta.dirname, "../content/changelog"),
).length;

test.describe("the changelog", () => {
  const open = "[data-release][data-new]";

  test("shows what is new since the version of each package", async ({
    page,
  }) => {
    await page.goto(changelog);
    const have = page.getByRole("combobox", { name: "You have" });
    const answer = page.locator("[data-answer]");
    const newer = () =>
      page
        .locator(open)
        .evaluateAll((all) =>
          all.map((each) => (each as HTMLElement).dataset.release),
        );
    await expect(answer).toContainText("Newest");
    expect(await newer()).toEqual([]);

    await have.selectOption("pi 0.1.15");
    await expect(answer).toContainText("since then");
    const since = await newer();
    expect(since.at(-1)).toBe("0.3.5");
    const steps = page.locator("[data-before] li:visible");
    await expect(steps.filter({ hasText: "/lcm gc" })).toHaveCount(1);
    await expect(steps.filter({ hasText: "/lossless-gc" })).toHaveCount(0);
    await expect(page.locator("[data-update]:visible")).toContainText(
      "pi update",
    );
    // The row at the top says the same as the list.
    await expect(page.locator("[data-case][data-new]")).toHaveCount(
      since.length,
    );

    // 0.3.2 had nothing for OpenCode, so it isn't new there.
    await have.selectOption("opencode 0.1.10");
    expect(await newer()).not.toContain("0.3.2");
    expect(await newer()).toContain("0.3.3");
    await expect(page.locator("#v0\\.3\\.1 [data-yours]")).toBeVisible();
    // The cases have the numbers of what was chosen.
    const number = (place: string) => page.locator(`${place} [data-number]`);
    await expect(number('[data-case="0.3.1"]')).toHaveText("0.1.10");
    await expect(number('[data-case="0.3.2"]')).toHaveText("");
    await expect(number("#v0\\.3\\.1")).toHaveText("0.1.10");
    await expect(page.locator("#v0\\.3\\.1 [data-whose]")).toHaveText(
      "OpenCode",
    );

    await have.selectOption("opencode 0.1.11");
    await expect(answer).toContainText("This one doesn’t start");
    await have.selectOption("opencode 0.1.10");

    await page.reload();
    await expect(have).toHaveValue("opencode 0.1.10");
    await have.selectOption({ index: 1 });
    await expect(answer).toHaveText("You have the newest one.");
    expect(await newer()).toEqual([]);
    await expect(page.locator("[data-before]")).toBeHidden();
  });

  test("the case stays in sight beside a long entry", async ({ page }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 700 });
      await page.goto(changelog);
      const top = await page
        .locator('[data-release="0.2.0"]')
        .evaluate((entry) => {
          scrollTo({
            top: entry.getBoundingClientRect().top + scrollY + 120,
            behavior: "instant",
          });
          return entry.firstElementChild!.getBoundingClientRect().top;
        });
      expect(top).toBe(88);
    }
  });

  test("a case can be pressed", async ({ page }) => {
    await page.goto(changelog);
    await page.locator('[data-case="0.3.0"]').click();
    await expect(page.getByRole("combobox")).toHaveValue("pi 0.1.11");
    await expect(page.locator(open).last()).toHaveAttribute(
      "data-release",
      "0.3.1",
    );
  });
});

test("the roadmap shows the part that is chosen", async ({ page }) => {
  await page.goto(roadmap);
  const text = page.locator("[data-part][data-chosen]");
  await expect(text).toHaveAttribute("id", "tool-output");
  const repair = page.getByRole("button", { name: /^Repair/u });
  await repair.focus();
  await page.keyboard.press("Space");
  await expect(repair).toHaveAttribute("aria-pressed", "true");
  await expect(text).toHaveAttribute("id", "repair");
  await expect(text).toBeVisible();
  await expect(page.locator("#keep")).toBeHidden();
  await page.reload();
  await expect(text).toHaveAttribute("id", "repair");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("#keep")).toBeVisible();
  await expect(page.getByRole("link", { name: /^Repair/u })).toBeVisible();
});

test.describe("without scripts", () => {
  test.use({ javaScriptEnabled: false });
  test("both pages have everything", async ({ page }) => {
    await page.goto(changelog);
    await expect(page.locator("[data-release] h2")).toHaveCount(releases);
    await expect(page.locator("[data-panel]")).toBeHidden();
    await expect(page.getByText("Pick the version")).toBeHidden();
    await expect(page.locator("[data-case][data-new]")).toHaveCount(1);
    await expect(page.locator("#v0\\.3\\.5 .note")).toBeVisible();
    await page.goto(roadmap);
    for (const part of await page.locator("[data-part]").all())
      await expect(part).toBeVisible();
  });
});
