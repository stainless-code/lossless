/** Writes the files that the session reads: long enough to fill a context, always the same. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { largeFile, later, turns } from "./conversation.ts";
import { STEP_READS, stepPath } from "./model.ts";

/** About 7,900 tokens. From 32,000 characters on, Lossless describes a file instead. */
const FILE_CHARS = 31_600;

const verbs = "check load save find count merge sort send open close".split(
  " ",
);
const things =
  "Order Price Total Amount State Event Refund Ticket Parcel Shelf Mail Address Customer".split(
    " ",
  );

function sourceOf(path: string, seed: number): string {
  const parts = [`// ${path}`];
  for (let n = 0; parts.join("\n").length < FILE_CHARS; n++) {
    const verb = verbs[(seed + n) % verbs.length]!;
    const thing = things[(seed + n) % things.length]!;
    const name = thing.toLowerCase();
    parts.push(
      `export function ${verb}${thing}(${name}: ${thing}, shop: Shop): Result {`,
      `  const found = shop.${name}s.find(({ id }) => id === ${name}.id);`,
      `  if (!found) return { ok: false, reason: "no ${name} ${seed * 1000 + n}" };`,
      `  return { ok: true, ${name}: { ...found, ...${name}, shop: shop.id } };`,
      "}",
      "",
    );
  }
  return parts.join("\n").slice(0, FILE_CHARS);
}

/** Longer than 32,000 characters, and still short enough for Pi to read it in one go. */
function logOf(lines: number): string {
  const time = (n: number): string =>
    `02:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
  return Array.from({ length: lines }, (_, n) =>
    n === lines - 1
      ? `${time(n)} ERROR row ${n}: tea "Ceylon 7" has no price, import stopped`
      : `${time(n)} INFO row ${n}: ${things[n % things.length]!.toLowerCase()} imported`,
  ).join("\n");
}

/** The files of a session of many steps, about 2,000 tokens each. */
export function writeSteps(folder: string, steps: number): void {
  mkdirSync(join(folder, "src/steps"), { recursive: true });
  for (let step = 0; step < steps; step++) {
    for (let read = 0; read < STEP_READS; read++) {
      const path = stepPath(step, read);
      writeFileSync(
        join(folder, path),
        sourceOf(path, 100 + step * STEP_READS + read).slice(0, 8000),
      );
    }
  }
}

export function writeProject(folder: string): void {
  const write = (path: string, text: string): void => {
    const file = join(folder, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  [...turns, ...later]
    .flatMap(({ reads }) => reads)
    .forEach(({ path }, at) => write(path, sourceOf(path, at + 1)));
  write(largeFile.path, logOf(1204));
}
