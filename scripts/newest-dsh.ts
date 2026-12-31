/** Point the DeepSeek adapter's dev dependencies at a newer `dsh`, so that its tests
 * show what a new version changes before somebody meets it. Changes only the working
 * copy: `bun scripts/newest-dsh.ts [version]`, then `bun install`.
 *
 * In CI it also hands on `version` (the newest one), and `missed`: a version that the
 * npm tag `latest` or `next` leads to, and that `engines.dsh` does not accept. `dsh`
 * skips the plugin there until a release accepts it. */

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

/** The part of Bun that this needs. */
declare const Bun: {
  semver: {
    order(a: string, b: string): number;
    satisfies(version: string, range: string): boolean;
  };
};

const MANIFEST = "packages/deepseek/package.json";
const REGISTRY = "https://registry.npmjs.org";
/** The tags that people install from, and the one for early versions. */
const TAGS = ["latest", "next"] as const;
const EARLY = "alpha";

async function fromRegistry(path: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${REGISTRY}/${path}`);
  if (!response.ok) throw new Error(`${path}: the registry answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

const text = readFileSync(MANIFEST, "utf8");
const manifest = JSON.parse(text) as {
  engines: { dsh: string };
  devDependencies: Record<string, string>;
};
const tags = (await fromRegistry("-/package/@deepseek-ai/dsh/dist-tags")) as Record<string, string>;
const offered = [...TAGS, EARLY].flatMap((tag) => tags[tag] ?? []);
const newest = offered.toSorted((a, b) => Bun.semver.order(a, b)).at(-1);
const version = process.argv[2] ?? newest;
if (version === undefined) throw new Error("the registry names no version of dsh");
const missed = TAGS.flatMap((tag) => tags[tag] ?? []).find(
  (one) => !Bun.semver.satisfies(one, manifest.engines.dsh),
);

// The harness has one copy of Cordis for all, and so must the tests.
const agent = await fromRegistry(`@deepseek-ai/dsh-agent/${version}`);
const cordis = (agent["peerDependencies"] as Record<string, string>)["@deepseek-ai/cordis"];
if (cordis === undefined) throw new Error(`dsh-agent ${version} names no version of cordis`);
for (const name of Object.keys(manifest.devDependencies)) {
  if (name.startsWith("@deepseek-ai/dsh-")) manifest.devDependencies[name] = version;
}
manifest.devDependencies["@deepseek-ai/cordis"] = cordis;
writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`dsh ${version}, cordis ${cordis}. Offered: ${JSON.stringify(tags)}`);
console.log(`The plugin accepts ${manifest.engines.dsh}. Not accepted: ${missed ?? "none"}`);
const output = process.env["GITHUB_OUTPUT"];
if (output !== undefined) {
  appendFileSync(output, `version=${version}\nmissed=${missed ?? ""}\n`);
}
