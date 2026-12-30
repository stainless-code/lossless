import type { ToolMark } from "./components/brand/drawings";

/**
 * Everything that the shell, the checks and the scripts know about this product. Another
 * tool of Stainless Code changes this file and `product.css`, and keeps the rest.
 */
export const product = {
  name: "Lossless",
  /** Its logo in `components/brand/drawings.ts`, and its folder in `public/brand`. */
  mark: "lossless" satisfies ToolMark as ToolMark,
  /** The search result of the home page, and the first line for agents. */
  description:
    "Long sessions in Pi and OpenCode: the old part becomes short summaries, and your agent can still look up the exact words. Free, MIT.",
  package: "pi-lossless",
  /** The command that a visitor copies first. */
  install: "pi install npm:pi-lossless",
  repo: "lossless",
  repository: "https://github.com/stainless-code/lossless",
  npm: "https://www.npmjs.com/package/pi-lossless",
  site: "https://stainless-code.com",
  /** Where the site is on the domain. */
  base: "/lossless",
  /** The same as in `product.css`, for places without CSS. */
  color: {
    text: { light: "#5a35d2", dark: "#b6a1ff" },
  },
  /** Names of the views of a page, in the order of the row that chooses one. */
  frameworks: ["Pi", "OpenCode"],
  /** Words of ideas for the object on the home page. While none is chosen, no text has one. */
  notChosen:
    /\b(?:aperture cards?|punch(?:ed)? cards?|microfilm|sliding press|compactus|drill cores?|core box(?:es)?|geologists?)\b/giu,
} as const;
