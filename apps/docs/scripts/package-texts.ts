/**
 * The READMEs and the agent skills of the packages say what the site says, in the same
 * words and with the same tested code. Between a comment and `<!-- end -->`,
 * `bun run examples` writes:
 *
 * - `<!-- example: engine/first-loop.ts -->`: an example, or the output of one
 * - `<!-- page: agents/pi#install-it -->`: what stands under that heading, or the whole
 *   page. `#top` is what stands before the first heading. Where a page differs by agent, a package gets the part for its own
 * - `<!-- text: skill-rules -->`: a file of `texts/`, for what has no page
 * - `<!-- questions: 10 -->`: the first ten questions of the help page, without those
 *   about another agent, and those that a skill answers elsewhere
 * - `<!-- pages -->`: every guide for this package with its address
 *
 * A package speaks about its own agent: a point of a list or a row of a table that begins
 * with another one is left out.
 *
 * Links lead to the site. In a skill they lead to the Markdown file of the page, and to
 * the one with only this agent where there is one. check-content.ts compares.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { agents } from "../agents";
import { FAQS } from "../components/seo/faqs";
import { sidebar } from "../navigation";
import { product } from "../product";
import { withExamples } from "./examples";

const app = join(import.meta.dirname, "..");
const repository = join(app, "../..");
const HOME = product.site + product.base;
const FOR_AGENTS = ["/settings/", "/guides/", "/concepts/"];
const FOR_THE_ENGINE = ["/engine/", "/concepts/"];
const MARK =
  /(<!-- (example|page|text|questions|pages)(?:: ([^ ]+))? -->\n)[\s\S]*?(<!-- end -->)/gu;

/** In a table of a skill, only the words stay: the list of pages has the addresses. */
const LINK = /\[([^\]]+)\]\(\/[^)]*\)/gu;

/** A package that isn't published has no page yet, so its texts are its own. */
const isPublished = (file: string): boolean => {
  const [folder, name] = file.split("/");
  if (folder !== "packages") return true;
  const manifest = join(repository, folder, name!, "package.json");
  return JSON.parse(readFileSync(manifest, "utf8")).private !== true;
};

/** The files that this script writes into, from the root of the repository. */
export const packageTexts = (): string[] =>
  ["README.md", "packages/*/README.md", "packages/*/skills/**/*.md"].flatMap(
    (pattern) =>
      [...new Bun.Glob(pattern).scanSync(repository)]
        .filter(isPublished)
        .toSorted(),
  );

export const readPackageText = (file: string): string =>
  readFileSync(join(repository, file), "utf8");

function pageSource(route: string): string {
  const path = join(app, "content", route);
  const file = existsSync(`${path}.mdx`) ? `${path}.mdx` : `${path}/index.mdx`;
  return readFileSync(file, "utf8");
}

const isSkill = (file: string): boolean => file.includes("/skills/");

/** Whose text it is: `Pi` for a file in `packages/pi`. */
const viewOf = (file: string): string | undefined =>
  product.frameworks.find((name) =>
    file.startsWith(`packages/${name.toLowerCase()}/`),
  );

function addressOf(link: string, file: string): string {
  if (!isSkill(file)) return HOME + link;
  const [route = ""] = link.split("#");
  if (route.startsWith("/reference/api")) return HOME + link;
  const own = viewOf(file);
  const isOwn = own && pageSource(route).includes(`<View title="${own}">`);
  return `${HOME}${route}${isOwn ? `/${own.toLowerCase()}` : ""}.md`;
}

/** Outside of the site, code has no title: the name of the file stands above it. */
const outside = (text: string, file: string): string =>
  text
    .replaceAll(/\{\/\* [^*]+ \*\/\}\n*/gu, "")
    .replaceAll(/```(\w+) title="([^"]+)"/gu, "`$2`:\n\n```$1")
    .replaceAll(/^\|.*$/gmu, (row) =>
      isSkill(file) ? row.replaceAll(LINK, "$1") : row,
    )
    .replaceAll(
      /\]\((\/[^)]*)\)/gu,
      (_, link: string) => `](${addressOf(link, file)})`,
    )
    .trim();

const slugOf = (title: string): string =>
  title
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\s-]/gu, "")
    .replaceAll(/\s/gu, "-");

/** What stands under a heading, up to the next one of the same rank. */
function partOf(body: string, heading: string): string {
  let isCode = false;
  let rank = 0;
  const kept = body.split("\n").filter((line) => {
    if (line.startsWith("```")) isCode = !isCode;
    const [, marks = "", title = ""] =
      (!isCode && /^(#+) (.+)$/u.exec(line)) || [];
    if (!marks) return rank > 0;
    if (slugOf(title) === heading) {
      rank = marks.length;
      return false;
    }
    if (marks.length <= rank) rank = 0;
    return rank > 0;
  });
  return kept.join("\n");
}

/** Where a page has a part for each agent, only the one for this package. */
function ofOneView(body: string, file: string): string {
  if (!file.startsWith("packages/")) return body;
  const own = viewOf(file);
  const others = agents
    .map(({ name }) => name)
    .filter((name) => name !== own)
    .join("|");
  const isAbout = new RegExp(
    `^(?:- \\*\\*[^*]*\\b(?:${others})\\b|\\| (?:${others}) \\|).*\\n?`,
    "gmu",
  );
  return body
    .replaceAll(isAbout, "")
    .replaceAll("<Frameworks />\n\n", "")
    .replaceAll(
      /<View title="([^"]+)">\n+([\s\S]*?)<\/View>\n*/gu,
      (_, name: string, text: string) => (name === own ? text : ""),
    );
}

function fromPage(address: string, file: string): string {
  const [route = "", heading] = address.split("#");
  const body = pageSource(route).replace(/^---\n[\s\S]*?\n---\n/u, "");
  const [top = ""] = body.split(/^## /mu);
  const own = heading === "top" ? top : heading ? partOf(body, heading) : body;
  const part = ofOneView(own, file).replaceAll("](#", `](/${route}#`);
  if (part.trim() === "") throw new Error(`${file}: nothing at ${address}`);
  const component = /^<[A-Z]\w*/mu.exec(
    part.replaceAll(/```[\s\S]*?```/gu, ""),
  );
  if (component) {
    throw new Error(`${file}: ${address} has ${component[0]}, not only text`);
  }
  return outside(part, file);
}

const questions = (count: number, file: string): string =>
  FAQS.filter(({ about }) => !about || about === viewOf(file))
    .filter(({ notInSkills }) => !notInSkills || !isSkill(file))
    .slice(0, count)
    .map(({ question, answer }) => `**${question}**\n${answer}`)
    .map((text) => outside(text, file))
    .join("\n\n");

const pageList = (file: string): string =>
  sidebar
    .flatMap(({ items }) => items)
    .filter((route) =>
      (viewOf(file) ? FOR_AGENTS : FOR_THE_ENGINE).some((start) =>
        route.startsWith(start),
      ),
    )
    .map((route) => {
      const [, yaml = ""] = /^---\n([\s\S]*?)\n---\n/u.exec(pageSource(route))!;
      const { title, description } = Bun.YAML.parse(yaml) as {
        title: string;
        description: string;
      };
      return `- [${title}](${addressOf(route, file)}): ${description}`;
    })
    .join("\n");

/** What each kind of comment stands for. */
const TEXTS: Record<string, (value: string, file: string) => string> = {
  example: (value, file) =>
    outside(withExamples(`{/* example: ${value} */}\n{/* end */}`), file),
  page: fromPage,
  text: (value, file) =>
    outside(readFileSync(join(app, "texts", `${value}.md`), "utf8"), file),
  questions: (value, file) => questions(Number(value), file),
  pages: (_, file) => pageList(file),
};

/** As the repository formats it, so that writing and `bun run format` agree. */
function formatted(text: string, file: string): string {
  const { status, stdout, stderr } = spawnSync(
    "bun",
    ["x", "vp", "fmt", `--stdin-filepath=${file}`],
    { cwd: repository, encoding: "utf8", input: text },
  );
  if (status !== 0) throw new Error(`vp fmt, ${basename(file)}: ${stderr}`);
  return stdout;
}

export function withPageTexts(text: string, file: string): string {
  const after = text.replaceAll(
    MARK,
    (_, open: string, kind: string, value: string, close: string) =>
      `${open}\n${TEXTS[kind]!(value, file)}\n\n${close}`,
  );
  return after === text ? text : formatted(after, file);
}

if (import.meta.main) {
  let changed = 0;
  for (const file of packageTexts()) {
    const before = readPackageText(file);
    const after = withPageTexts(before, file);
    if (after === before) continue;
    writeFileSync(join(repository, file), after);
    changed += 1;
  }
  console.log(`package-texts: ${changed} files written`);
}
