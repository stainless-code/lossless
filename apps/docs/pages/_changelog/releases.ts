import { newestFirst } from "../../scripts/releases.ts";
import { AGENTS, NOTES } from "./notes.ts";
import type { Agent, Note } from "./notes.ts";

/** A page of `content/changelog`. */
interface Entry {
  body?: string;
  data: {
    changelog?: { version?: string };
    date?: Date | string;
    description?: string;
  };
}

export interface Release extends Note {
  version: string;
  day: Date;
  /** The first words of each change, which are set in bold. */
  points: string[];
  changes: number;
  /** Only the last number moved. */
  isSmall: boolean;
  /** The numbers that came out with it. Empty when a package didn't change. */
  numbers: Record<Agent, string[]>;
}

const agents = Object.keys(AGENTS) as Agent[];
/** Most readers don't build one. */
const OWN = "For your own agent";

/** What changed, without what to look at and without the table of packages. */
const SECTIONS = new Set(["New", "Improved", "Fixed", OWN]);

/** Each as a line of Markdown. */
const changesIn = (body: string): string[] =>
  body
    .split(/^## /mu)
    .filter((part) => SECTIONS.has(part.split("\n")[0]!.trim()))
    .flatMap((part) =>
      (part.match(/^- .+$/gmu) ?? []).map((line) =>
        part.startsWith(OWN) ? line.replace("- **", `- **${OWN}: `) : line,
      ),
    );

/** From the table at the end of each page. */
const numbersIn = (body: string, { also }: Note): Release["numbers"] =>
  Object.fromEntries(
    agents.map((agent) => [
      agent,
      [
        ...(also?.[agent] ?? []),
        ...[
          ...body.matchAll(
            new RegExp(
              `\`${AGENTS[agent].package}\` \\| \\[([\\d.]+)\\]`,
              "gu",
            ),
          ),
        ].map(([, number]) => number!),
      ],
    ]),
  ) as Release["numbers"];

/** Every release, newest first. */
export function toReleases(entries: readonly Entry[]): Release[] {
  const releases = entries
    .flatMap(({ body = "", data: { changelog, date, description = "" } }) => {
      const version = changelog?.version;
      if (!version || !date) return [];
      const note = NOTES[version] ?? { headline: description };
      const changes = changesIn(body);
      return [
        {
          ...note,
          version,
          day: new Date(date),
          points: changes.flatMap((change) => {
            const [, point] = /^- \*\*(.+?)\*\*/u.exec(change) ?? [];
            return point ? [point.replace(/[.,:]$/u, "")] : [];
          }),
          changes: Math.max(changes.length, 1),
          isSmall: !version.endsWith(".0"),
          numbers: numbersIn(body, note),
        },
      ];
    })
    .toSorted(newestFirst);
  // A table also names a package that didn't change. Its number belongs to the older one.
  return releases.map((release, index) => ({
    ...release,
    numbers: Object.fromEntries(
      agents.map((agent) => {
        const older = new Set(
          releases.slice(index + 1).flatMap(({ numbers }) => numbers[agent]),
        );
        return [
          agent,
          release.numbers[agent].filter((number) => !older.has(number)),
        ];
      }),
    ) as Release["numbers"],
  }));
}
