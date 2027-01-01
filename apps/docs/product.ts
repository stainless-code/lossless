import { withParts } from "./agents.ts";
import type { ToolMark } from "./components/brand/drawings";

/**
 * What a product sets. The shell, the checks and the scripts read it from here, so that
 * their files are the same in every tool of Stainless Code.
 */
export interface Product {
  name: string;
  /** Its logo in `components/brand/drawings.ts`, and its folder in `public/brand`. */
  mark: ToolMark;
  /** The search result of the home page, and the first line for agents. */
  description: string;
  package: string;
  /** The command that a visitor copies first. */
  install: string;
  repo: string;
  repository: string;
  npm: string;
  site: string;
  /** Where the site is on the domain. */
  base: string;
  /** The same as in `product.css`, for places without CSS. */
  color: { text: { light: string; dark: string } };
  /**
   * Names of the views of a page, in the order of the row that chooses one: frameworks,
   * systems or languages. Agents get a file for each. Empty for a product without them.
   */
  frameworks: readonly string[];
  /** What such a name is: a framework, an agent, a system. And the label of their row. */
  view: { one: string; many: string; label: string };
  /** The first page for somebody who wants to begin. */
  start: string;
  /** Words that name a part written by a script, as in the comment `example: a/b`. */
  marks: readonly string[];
  /** Pages that a script writes, by the start of their address. Their words aren't checked. */
  generated: readonly string[];
  /** Files and folders of the repository that link to this site. */
  linkedFrom: readonly string[];
  /** Words for the object on the home page. Only its own folder says what it is. */
  objectWords: RegExp;
}

export const product = {
  name: "Lossless",
  mark: "lossless",
  description:
    "Long sessions in Pi, OpenCode and DeepSeek: the old part becomes short summaries, and your agent can still look up the exact words. Free, MIT.",
  package: "pi-lossless",
  install: "pi install npm:pi-lossless",
  repo: "lossless",
  repository: "https://github.com/stainless-code/lossless",
  npm: "https://www.npmjs.com/package/pi-lossless",
  site: "https://stainless-code.com",
  base: "/lossless",
  color: {
    text: { light: "#5a35d2", dark: "#b6a1ff" },
  },
  // The agents: where a step differs, a page has a part for each.
  frameworks: withParts,
  view: { one: "agent", many: "agents", label: "Your agent" },
  start: "/agents",
  marks: ["example"],
  generated: ["/reference/api/"],
  linkedFrom: ["README.md", "packages"],
  objectWords:
    /\b(?:aperture cards?|punch(?:ed)? cards?|microfilm|sliding press(?:es)?|bookcases?|compactus|drill cores?|core box(?:es)?|geologists?)\b/giu,
} as const satisfies Product;
