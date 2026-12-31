/**
 * Writes the pages below /reference/api from the types of the built engine, with the
 * comments of its source. check-reference.ts fails when they are out of date.
 *
 *     bun run pack && bun run api
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const core = join(import.meta.dirname, "../../../packages/core");
const folder = join(import.meta.dirname, "../content/reference/api");

interface Group {
  title: string;
  description: string;
  files: readonly string[];
}

/** Every file of the engine that exports something belongs to one page. */
const GROUPS: Record<string, Group> = {
  store: {
    title: "Keeping messages",
    description:
      "The store, putting messages into it, describing files, and checking that all is well.",
    files: ["store", "ingest", "files", "integrity"],
  },
  summaries: {
    title: "Writing summaries",
    description:
      "The connection to your model, a pass over old messages, and repairing what was cut off.",
    files: [
      "host",
      "llm",
      "compaction-engine",
      "pass",
      "summarize",
      "heal",
      "util/summarizer-config",
    ],
  },
  sending: {
    title: "Deciding what to send",
    description:
      "When the old part is replaced, what stands in its place, and how full the context is.",
    files: [
      "context-policy",
      "commit-policy",
      "assembly",
      "estimate-tokens",
      "overflow-window",
      "util/token-window",
    ],
  },
  finding: {
    title: "Finding and reading",
    description:
      "Searching a session, reading the original, a second reader, and earlier sessions.",
    files: [
      "util/recall-tools",
      "recall-view",
      "retrieval",
      "pattern-scan",
      "text-search",
      "unread",
      "relevance",
      "open-text",
      "sessions",
    ],
  },
  masking: {
    title: "Masking keys",
    description:
      "What replaces known kinds of keys on the way to a model, and how to turn it off.",
    files: ["redact", "util/redact"],
  },
  files: {
    title: "Files and copies",
    description:
      "One file for each session, writing a session out, reading it in, and old files.",
    files: [
      "util/sidecar-store",
      "export",
      "import",
      "retention",
      "home-paths",
    ],
  },
  reports: {
    title: "Reports and tests",
    description:
      "The log, the reports that are made from it, and a test that hides facts in a session.",
    files: [
      "metrics",
      "util/metrics-sink",
      "report",
      "diagnose",
      "format",
      "eval",
    ],
  },
};

type Kind = "Functions" | "Classes" | "Constants" | "Types";
interface Entry {
  name: string;
  kind: Kind;
  comment: string;
  code: string;
}

const kindOf = (code: string): Kind => {
  if (code.startsWith("export declare function")) return "Functions";
  if (/^export declare (?:abstract )?class/u.test(code)) return "Classes";
  return code.startsWith("export declare const") ? "Constants" : "Types";
};

/** What stands in a comment, without its stars. Braces and angles would be code in MDX. */
const textOf = (comment: string): string =>
  comment
    .replaceAll(/^\/\*\*\s?|\s*\*\/$/gu, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\* ?/u, "").trim())
    .join("\n")
    .split(/(`[^`]*`)/u)
    .map((part, at) =>
      at % 2 ? part : part.replaceAll(/[{}<>]/gu, (sign) => `\\${sign}`),
    )
    .join("")
    .trim();

/** The type file has one statement after the other, each with its comment before it. */
function entriesOf(types: string): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  let comment = "";
  const lines = types.split("\n");
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    const start = at;
    if (line.startsWith("/**")) {
      while (!lines[at]!.endsWith("*/")) at++;
      comment = lines.slice(start, at + 1).join("\n");
      continue;
    }
    const [, name] =
      /^export (?:declare )?(?:abstract )?(?:function|class|const|interface|type) (\w+)/u.exec(
        line,
      ) ?? [];
    if (!name) {
      comment = "";
      continue;
    }
    // It ends where nothing is open any more.
    let open = 0;
    for (; at < lines.length; at++) {
      const signs = lines[at]!.replaceAll(
        /"(?:[^"\\]|\\.)*"|\/\*.*?\*\/|\/\/.*|=>/gu,
        "",
      );
      for (const sign of signs) {
        if ("({[".includes(sign)) open += 1;
        if (")}]".includes(sign)) open -= 1;
      }
      const isLast =
        open === 0 &&
        !/^\s/u.test(lines[at + 1] ?? "") &&
        !/[=|&]$/u.test(lines[at]!);
      if (isLast) break;
    }
    const code = lines
      .slice(start, at + 1)
      .filter((text) => !/^\s+(?:private|#)/u.test(text))
      .join("\n");
    const known = entries.get(name);
    if (known) known.code += `\n${code}`;
    else
      entries.set(name, {
        name,
        kind: kindOf(code),
        comment: textOf(comment),
        code,
      });
    comment = "";
  }
  return entries;
}

function namesIn(file: string): string[] {
  const source = readFileSync(join(core, "src", `${file}.ts`), "utf8");
  const own = source.matchAll(
    /^export (?:async )?(?:abstract )?(?:function|class|const|interface|type) (\w+)/gmu,
  );
  return [...new Set([...own].map(([, name = ""]) => name))];
}

const ORDER: readonly Kind[] = ["Functions", "Classes", "Constants", "Types"];

/** The name of each page and its text. */
export function apiPages(): Map<string, string> {
  const entries = entriesOf(
    readFileSync(join(core, "dist/index.d.mts"), "utf8"),
  );
  const pages = new Map<string, string>();
  for (const [page, { description, files, title }] of Object.entries(GROUPS)) {
    const here = files.flatMap(namesIn).flatMap((name) => {
      const entry = entries.get(name);
      entries.delete(name);
      return entry ? [entry] : [];
    });
    const parts = ORDER.flatMap((kind) => {
      const some = here.filter((entry) => entry.kind === kind);
      if (some.length === 0) return [];
      return [
        `## ${kind}`,
        ...some
          .toSorted((a, b) => a.name.localeCompare(b.name))
          .flatMap(({ code, comment, name }) => [
            `### ${name}`,
            ...(comment ? [comment] : []),
            `\`\`\`ts\n${code}\n\`\`\``,
          ]),
      ];
    });
    pages.set(
      page,
      `${[`---\ntitle: ${title}\ndescription: ${description}\n---`, ...parts].join("\n\n")}\n`,
    );
  }
  if (entries.size > 0)
    throw new Error(`write-api: on no page: ${[...entries.keys()].join(", ")}`);
  return pages;
}

export const pathOf = (page: string): string => join(folder, `${page}.mdx`);

if (import.meta.main) {
  mkdirSync(folder, { recursive: true });
  const pages = apiPages();
  for (const [page, text] of pages) writeFileSync(pathOf(page), text);
  console.log(`write-api: ${pages.size} pages`);
}
