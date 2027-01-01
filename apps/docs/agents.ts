/**
 * Every agent that Lossless has a package for. The home page, the changelog, the docs and the
 * texts of the packages read this list, and `tests/agents.test.ts` compares the pages with it.
 * A new agent is one entry here, a page of its own, and its rows in the tables.
 */
export interface Agent {
  /** The folder in `packages`, and `?agent=` in a link to the home page. */
  id: string;
  name: string;
  /** In the list of the home page, where there is little room. */
  short?: string;
  package: string;
  install: string;
  /** How the newest version gets there. Left out while nobody has tried it. */
  update?: string;
  page: string;
  /** What to know before the command is typed. */
  first: string;
  /** What the link to its page says. */
  link: string;
  isPreview?: true;
  /** The docs have a part for it where a step differs. The others have only their page. */
  hasParts?: true;
}

export const agents = [
  {
    id: "pi",
    name: "Pi",
    package: "pi-lossless",
    install: "pi install npm:pi-lossless",
    update: "pi update npm:pi-lossless",
    page: "/agents/pi",
    first: "Then start Pi again.",
    link: "Lossless in Pi",
    hasParts: true,
  },
  {
    id: "opencode",
    name: "OpenCode",
    package: "opencode-lossless",
    install: "opencode plugin add opencode-lossless",
    update: "opencode plugin update opencode-lossless",
    page: "/agents/opencode",
    first: "It needs OpenCode v2.",
    link: "Lossless in OpenCode",
    hasParts: true,
  },
  {
    id: "deepseek",
    name: "DeepSeek harness",
    short: "DeepSeek",
    package: "deepseek-lossless",
    install: "dsh plugin --profile web add deepseek-lossless",
    page: "/agents/deepseek",
    first: "A preview. A long session costs more with it than without.",
    link: "Read this first",
    isPreview: true,
  },
] as const satisfies readonly Agent[];

/** The engine, for an agent that somebody builds. */
export const engine = {
  id: "core",
  name: "Your own agent",
  package: "lossless-core",
  install: "npm install lossless-core",
  update: "npm i lossless-core@latest",
  page: "/engine/first-loop",
  first: "The engine alone. It knows no agent.",
  link: "Your first loop",
} as const satisfies Agent;

export const withParts: readonly string[] = agents
  .filter((agent) => "hasParts" in agent)
  .map(({ name }) => name);
