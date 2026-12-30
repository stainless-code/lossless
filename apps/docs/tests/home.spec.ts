import { expect, test } from "@playwright/test";

import { product } from "../product";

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
        ["It makes room", "is left of"],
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
  await page
    .getByRole("radio", { name: "OpenCode" })
    .first()
    .check({ force: true });
  await expect(
    page.getByText("opencode plugin add opencode-lossless").first(),
  ).toBeVisible();
  await page.goto(`${product.base}/settings/when-to-replace`);
  await expect(page.getByRole("radio", { name: "OpenCode" })).toBeChecked();
});
