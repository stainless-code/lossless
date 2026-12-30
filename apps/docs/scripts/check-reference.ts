/**
 * Reads the source of the packages and fails when a reference page doesn't have a key, a
 * default, a command, a flag, a parameter or a limit that is there, or when the pages of the
 * API are out of date. Build the packages first (`bun run pack`).
 *
 * A new version without its page is a note, and with `--release` a problem: the pull request
 * that raises the versions is written by a script.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { apiPages, pathOf } from "./write-api.ts";

const root = join(import.meta.dirname, "../../..");
const source = (path: string): string =>
  readFileSync(join(root, "packages", path), "utf8");
const page = (name: string): string =>
  readFileSync(join(import.meta.dirname, `../content/${name}.mdx`), "utf8");

const release = process.argv.includes("--release");
const problems: string[] = [];
/** What a release still needs. */
const notes: string[] = [];
let checked = 0;
function has(name: string, wanted: string, why: string): void {
  checked += 1;
  if (!page(name).includes(wanted))
    problems.push(`/${name} doesn't have ${wanted} (${why})`);
}
/** Everything that a pattern finds. Nothing at all means that the source looks different now. */
function all(text: string, pattern: RegExp, what: string): string[] {
  const found = [...text.matchAll(pattern)].map(([, value = ""]) => value);
  if (found.length === 0) problems.push(`the source has no ${what} any more`);
  return [...new Set(found)];
}
const between = (text: string, start: string, end: string): string =>
  text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));

/** `20_000` and `120 * 1000` as a page writes them. */
const plain = (value: string): string => {
  const number = value
    .replaceAll("_", "")
    .split("*")
    .reduce((product, factor) => product * Number(factor), 1);
  return Number.isNaN(number) ? value.replaceAll(/["']/gu, "") : String(number);
};
const rowOf = (name: string, key: string): string =>
  new RegExp(`^\\| \`${key}\` \\|.*$`, "mu").exec(page(name))?.[0] ?? "";

// Settings: every key has a row, and the row has its default.
const inPi = source("pi/src/ui/config-io.ts");
const budget =
  /DEFAULT_SUMMARIZER_TOKENS_PER_HEAL = ([\d_]+)/u.exec(inPi)?.[1] ?? "";
const defaultsInPi = new Map(
  [
    ...between(inPi, "DEFAULT_CONFIG: LcmConfig = {", "};").matchAll(
      /^ {2}(\w+): (.+),$/gmu,
    ),
  ].map(([, key = "", value = ""]) => [
    key,
    plain(value === "DEFAULT_SUMMARIZER_TOKENS_PER_HEAL" ? budget : value),
  ]),
);
for (const key of all(
  between(inPi, "interface LcmConfig {", "\n}"),
  /^ {2}(\w+)\?:/gmu,
  "settings of Pi",
)) {
  checked += 1;
  const row = rowOf("reference/pi-settings", key);
  if (!row) problems.push(`/reference/pi-settings has no row for ${key}`);
  const value = defaultsInPi.get(key);
  if (row && value && !row.replaceAll('"', "").includes(`\`${value}\``)) {
    problems.push(`/reference/pi-settings: ${key} is ${value} in the source`);
  }
}
const options = between(
  source("opencode/src/plugin.ts"),
  "interface OpencodeLosslessOptions {",
  "\n}",
);
for (const [, comment = "", key = ""] of options.matchAll(
  /((?: {2}\/\*\*[\s\S]*?\*\/\n)?) {2}readonly (\w+)\?:/gu,
)) {
  checked += 1;
  const row = rowOf("reference/opencode-settings", key);
  const value = /@default ("?[\w.[\]]+"?)$/mu.exec(
    comment.replace(" */", ""),
  )?.[1];
  if (!row) problems.push(`/reference/opencode-settings has no row for ${key}`);
  else if (
    value &&
    value !== "unset" &&
    !value.startsWith("global") &&
    !row.includes(`\`${value}\``)
  ) {
    problems.push(
      `/reference/opencode-settings: ${key} is ${value} in the source`,
    );
  }
}

// Commands and their flags.
const command = source("pi/src/ui/command.ts");
const lifecycle = source("opencode/src/lifecycle.ts");
for (const name of all(
  between(command, "LCM_SUBCOMMANDS = [", "]"),
  /"(\w+)"/gu,
  "commands of Pi",
)) {
  has("reference/pi-commands", `## /lcm ${name}\n`, "command");
}
for (const flag of all(command, /"(--[a-z-]+)"/gu, "flags of Pi")) {
  has("reference/pi-commands", flag, "flag");
}
for (const name of all(
  source("opencode/src/command.ts") + lifecycle,
  /name: "(lossless-\w+)"/gu,
  "commands of OpenCode",
)) {
  has("reference/opencode-commands", `## /${name}\n`, "command");
}
for (const flag of all(lifecycle, /"(--[a-z-]+)"/gu, "flags of OpenCode")) {
  has("reference/opencode-commands", flag, "flag");
}

has(
  "reference/opencode-commands",
  `${/GC_WARN_YOUNG_HOURS = (\d+)/u.exec(lifecycle)?.[1]} hours`,
  "warning before a clean-up",
);
has(
  "reference/opencode-commands",
  "`0` only works together with `--session`",
  "guard of a clean-up",
);

// Where a search can look: each scope is explained, for the model and for people.
for (const scope of all(
  between(source("core/src/sessions.ts"), "SEARCH_SCOPE_HELP", ";"),
  /\b(session|sessions|all_sessions)\b/gu,
  "scopes",
)) {
  has("reference/tools", `\`${scope}\``, "scope");
  if (scope !== "session")
    has("guides/earlier-sessions", `\`${scope}\``, "scope");
}

// Tools: a parameter has a row with a yes in the column of each agent that has it.
const recall = source("pi/src/tools/recall.ts");
const tools = source("opencode/src/tools.ts");
const partOf = (text: string, tool: string): string => {
  const start = text.indexOf(`name: "${tool}"`);
  return text.slice(start, text.indexOf("execute", start));
};
const parameters: [tool: string, agent: "Pi" | "OpenCode", names: string[]][] =
  [
    [
      "lcm_grep",
      "Pi",
      all(
        between(recall, "const GrepParams", "\n});"),
        /^ {2}(\w+): Type/gmu,
        "GrepParams",
      ),
    ],
    [
      "lcm_expand_query",
      "Pi",
      all(
        between(recall, "const ExpandQueryParams", "\n});"),
        /^ {2}(\w+): Type/gmu,
        "ExpandQueryParams",
      ),
    ],
    ...(["lcm_grep", "lcm_expand", "lcm_expand_query"] as const).map(
      (tool): [string, "OpenCode", string[]] => [
        tool,
        "OpenCode",
        all(partOf(tools, tool), /^ {8}(\w+): \{/gmu, `parameters of ${tool}`),
      ],
    ),
  ];
for (const [tool, agent, names] of parameters) {
  const [, section = ""] = page("reference/tools").split(`\n## ${tool}\n`);
  const [text = ""] = section.split("\n## ");
  for (const name of names) {
    checked += 1;
    const row = text
      .split("\n")
      .find(
        (line) =>
          line.startsWith("| `") &&
          line.split(" | ")[0]!.includes(`\`${name}\``),
      );
    const yes =
      tool === "lcm_expand" ||
      row
        ?.split(" | ")
        .at(agent === "Pi" ? 2 : 3)
        ?.startsWith("Yes");
    if (!row || !yes)
      problems.push(`/reference/tools: ${tool} has ${name} in ${agent}`);
  }
}

// Limits: the number of the source is in the row of the page.
const LIMITS: [file: string, name: string, row: string][] = [
  ["core/src/recall-view.ts", "GREP_PAGE_HITS", "Matches on one page"],
  [
    "core/src/recall-view.ts",
    "MAX_LINE_CHARS",
    "Characters of a match that are shown",
  ],
  [
    "core/src/store.ts",
    "FTS_PREFIX_CHARS",
    "Characters of a message that words",
  ],
  [
    "core/src/pattern-scan.ts",
    "PATTERN_ROW_CHARS",
    "Characters of a message that a `pattern`",
  ],
  [
    "core/src/pattern-scan.ts",
    "MAX_MATCHES_PER_ROW",
    "Matches of a `pattern` in one",
  ],
  ["core/src/retrieval.ts", "MAX_EXPAND_CHARS", "Characters read at once"],
  [
    "core/src/retrieval.ts",
    "DEFAULT_RETRIEVAL_TOKENS",
    "Tokens that the second reader",
  ],
  [
    "core/src/retrieval.ts",
    "MIN_RETRIEVAL_TOKENS",
    "Tokens that the second reader",
  ],
  [
    "core/src/retrieval.ts",
    "MAX_RETRIEVAL_TOKENS",
    "Tokens that the second reader",
  ],
  ["core/src/retrieval.ts", "RETRIEVAL_STEPS", "Requests of the second reader"],
  ["core/src/sessions.ts", "SESSION_SCAN_LIMIT", "Sessions in one search"],
  [
    "opencode/src/cross-session.ts",
    "CROSS_SESSION_STORE_LIMIT",
    "Sessions in one search",
  ],
  ["core/src/sessions.ts", "SESSION_HITS_LIMIT", "Matches | 40"],
  ["opencode/src/cross-session.ts", "CROSS_SESSION_HITS_LIMIT", "Matches | 40"],
  ["core/src/sessions.ts", "SESSION_HEADER_CAP", "Session files that Pi"],
  [
    "core/src/compaction-engine.ts",
    "LEAF_CHUNK_TOKENS",
    "Tokens of messages in one",
  ],
  [
    "core/src/compaction-engine.ts",
    "MAX_DAG_FANOUT",
    "Summaries that become one",
  ],
  ["core/src/compaction-engine.ts", "MAX_DAG_DEPTH", "Levels of summaries"],
  [
    "core/src/compaction-engine.ts",
    "PARALLEL_SUMMARIES",
    "Summaries at the same time",
  ],
  ["core/src/llm.ts", "SUMMARIZER_CALL_TOKENS", "Tokens for one request"],
  ["core/src/llm.ts", "SUMMARIZER_PASS_TOKENS", "Tokens for one pass"],
  ["core/src/llm.ts", "SUMMARIZER_FAILURE_CAP", "Failures in a row"],
  ["core/src/summarize.ts", "LEVEL3_TOKENS", "Length of a text that was cut"],
  ["core/src/heal.ts", "HEAL_MAX_NODES", "Summaries in one run"],
  [
    "core/src/heal.ts",
    "HEAL_SOURCE_MAX_TOKENS",
    "Tokens that one request reads",
  ],
  ["core/src/heal.ts", "HEAL_MAX_WINDOWS_PER_NODE", "Requests for a long text"],
  [
    "core/src/util/summarizer-config.ts",
    "SUMMARIZER_HEAL_TOKENS",
    "Tokens for one run",
  ],
  [
    "core/src/context-policy.ts",
    "KICK_MAX_ATTEMPTS",
    "Tries for the same old part",
  ],
  ["core/src/files.ts", "FILE_PREVIEW_CHARS", "Characters of such a file"],
  ["core/src/metrics.ts", "MAX_GENERATIONS", "Older parts of the log"],
  [
    "core/src/util/metrics-sink.ts",
    "METRICS_KEEP_GENERATIONS",
    "Older parts of the log",
  ],
  [
    "opencode/src/lifecycle.ts",
    "GC_RECENCY_GRACE_MINUTES",
    "Time without use before",
  ],
];
const limits = page("reference/limits").split("\n");
for (const [file, name, start] of LIMITS) {
  checked += 1;
  const value = new RegExp(`const ${name} = ([\\d_]+);`, "u").exec(
    source(file),
  )?.[1];
  const row = limits.find((line) => line.startsWith(`| ${start}`));
  const number = Number(value?.replaceAll("_", "")).toLocaleString("en-US");
  if (!value) problems.push(`${file} has no ${name} any more`);
  else if (
    !row ||
    !new RegExp(`(?<![\\d,.])${number}(?!\\d|,\\d)`, "u").test(row)
  ) {
    problems.push(
      `/reference/limits: ${name} is ${number}, and "${start}" says something else`,
    );
  }
}

// The API, and the versions that the pages name.
for (const [name, text] of apiPages()) {
  checked += 1;
  if (
    !existsSync(pathOf(name)) ||
    readFileSync(pathOf(name), "utf8") !== text
  ) {
    problems.push(`/reference/api/${name} is out of date: bun run api`);
  }
}
for (const [folder, name] of [
  ["core", "lossless-core"],
  ["pi", "pi-lossless"],
  ["opencode", "opencode-lossless"],
] as const) {
  checked += 1;
  const { version } = JSON.parse(source(`${folder}/package.json`)) as {
    version: string;
  };
  const row = page("reference/imports")
    .split("\n")
    .find((line) => line.startsWith(`| [\`${name}\`]`));
  if (!row?.includes(` ${version} `))
    notes.push(`/reference/imports: ${name} is ${version}`);
}

// Each version of the engine has a page in the changelog.
for (const version of all(
  source("core/CHANGELOG.md"),
  /^## (\d+\.\d+\.\d+)$/gmu,
  "versions",
)) {
  checked += 1;
  const name = `changelog/${version.replaceAll(".", "-")}`;
  if (!existsSync(join(import.meta.dirname, `../content/${name}.mdx`))) {
    notes.push(`lossless-core ${version} has no page /${name}`);
  }
}

if (release) problems.push(...notes);
else if (notes.length > 0) {
  console.log(
    notes.map((line) => `check-reference: still to do, ${line}`).join("\n"),
  );
}

if (problems.length > 0) {
  console.error(problems.map((line) => `check-reference: ${line}`).join("\n"));
  process.exit(1);
}
console.log(`check-reference: ${checked} names and numbers from the source`);
