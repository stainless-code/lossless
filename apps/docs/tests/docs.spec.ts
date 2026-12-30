import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { product } from "../product";

const at = (route: string): string => product.base + route;
const SETTINGS = at("/settings/when-to-replace");

test("the agent of the reader is remembered", async ({ page }) => {
  await page.goto(SETTINGS);
  const pi = page.locator('[data-title="lcm.json"]').first();
  const openCode = page.locator('[data-title="opencode.json"]').first();
  await expect(pi).toBeVisible();
  await expect(openCode).toBeHidden();

  await page.getByRole("radio", { name: "OpenCode" }).check({ force: true });
  await expect(openCode).toBeVisible();
  await expect(pi).toBeHidden();
  await page.reload();
  await expect(openCode).toBeVisible();

  await page.goto(`${SETTINGS}?view=Pi`);
  await expect(
    page.getByRole("radio", { name: "Pi", exact: true }),
  ).toBeChecked();
  await expect(pi).toBeVisible();
});

test("a question opens, and has its answer", async ({ page }) => {
  await page.goto(at("/help"));
  const answer = page.getByText("The context isn’t full enough.");
  await expect(answer).toBeHidden();
  await page.getByText("Why has nothing been replaced yet?").click();
  await expect(answer).toBeVisible();
});

test("the search finds a message that a program printed", async ({ page }) => {
  await page.goto(at("/help"));
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("lcm:truncated");
  await expect(
    page.getByRole("dialog").getByText("A summary was cut off").first(),
  ).toBeVisible();
});

test("the logo changes its steel", async ({ page }) => {
  await page.goto(at("/brand"));
  await page.getByRole("button", { name: "Milled" }).click();
  await expect(page.locator("[data-poster]")).toHaveAttribute(
    "src",
    /stage-milled/u,
  );
});

const routes = [
  ...readFileSync(
    join(import.meta.dirname, "../dist/sitemap.xml"),
    "utf8",
  ).matchAll(/<loc>([^<]+)<\/loc>/gu),
].map(([, address = ""]) => address.slice(product.site.length));

test("no page is wider than a small phone, or complains", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 320, height: 700 });
  const problems: string[] = [];
  page.on("pageerror", (error) =>
    problems.push(`${page.url()}: ${error.message}`),
  );
  for (const route of routes) {
    await page.goto(route, { waitUntil: "load" });
    const width = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    if (width > 320) problems.push(`${route} is ${width} wide`);
  }
  expect(problems).toEqual([]);
});
