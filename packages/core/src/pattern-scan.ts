import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { createContext, runInContext } from "node:vm";

/** One row the pattern path scans. The text is the stored message, whole: the
 * FTS index holds a prefix, and reading only that is the defect this path
 * exists to fix. */
export interface ScannedRow {
  rowid: number;
  entryId: string;
  role: string;
  text: string;
  removed: boolean;
}

/** A row that matched, with the first match's position and how many the row
 * held. `partial` is set when the row was longer than the per-row cap, so a
 * reader knows the scan stopped before the end of that row. */
export interface PatternHit {
  row: ScannedRow;
  matches: number;
  at: number;
  partial: boolean;
  scannedChars: number;
}

export type PatternStop = "end" | "deadline" | "page";

export interface PatternScanOutcome {
  hits: PatternHit[];
  rows: number;
  /** Matching rows in front of the offset. */
  skipped: number;
  partialRows: number;
  more: boolean;
  stopped: PatternStop;
  lastRowId?: number;
  lastEntryId?: string;
}

export interface PatternScanOptions {
  pattern: CompiledPattern;
  offset: number;
  limit: number;
  /** Characters of one row the scan reads. Above the FTS prefix on purpose,
   * below the size of an externalized body, and named on the hit when it bites. */
  perRowChars: number;
  deadlineAt: number;
  now: () => number;
  /** Match in a process of its own. Bun needs that, and does it by default. */
  ownProcess?: boolean;
}

/** The characters a caller can hand a regular expression. A row longer than this
 * is read up to the cap and the hit says so: a partial scan that looks complete
 * is the same defect as an index that stops at 100,000 characters. */
export const PATTERN_ROW_CHARS = 200_000;

/** How long one pattern call may scan. Long enough for a session's messages at
 * 200,000 characters a row, short enough that a pathological pattern is a slow
 * call rather than a hung session. */
export const PATTERN_DEADLINE_MS = 1_000;

export const PATTERN_PAGE_ROWS = 200;

/** Matches counted in one row before the scan moves on. A row that mentions a
 * path a thousand times is one hit line, and counting the thousandth costs the
 * deadline that the next row needs. */
export const MAX_MATCHES_PER_ROW = 100;

/** Run `work`, and stop it after `ms` wherever it is. A regular expression can
 * backtrack for hours inside a single call, and no clock that the caller reads in
 * between can end that. Answers whether the work came to its end. */
function withinTime(timeout: number, work: () => void): boolean {
  try {
    runInContext("work()", createContext({ work }), { timeout });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return false;
    throw error;
  }
}

interface RowMatches {
  first: number;
  matches: number;
  /** The time ran out in this row, so there can be more. */
  cut?: boolean;
}

/** Bun ends only some patterns when a time is set, `.*.*.*b` for one runs on. So
 * there another process matches, and it is killed when the time is over. */
const NEEDS_PROCESS = process.versions.bun !== undefined;

/** Without repetition a pattern reads a text once, and needs no guard. */
const CAN_BE_SLOW = /[*+?{]|\\[1-9k]/;

const MATCH_IN_PROCESS = `
const { readFileSync, writeSync } = require("node:fs");
const { source, flags, texts, most } = JSON.parse(readFileSync(0, "utf8"));
const pattern = new RegExp(source, flags);
for (const text of texts) {
  pattern.lastIndex = 0;
  let first = -1, matches = 0, match;
  while (matches < most && (match = pattern.exec(text)) !== null) {
    if (first < 0) first = match.index;
    matches++;
    if (match[0].length === 0) pattern.lastIndex++;
  }
  writeSync(1, first + " " + matches + "\\n");
}`;

/** The matches of each text, up to the one that took too long. A program that
 * holds Bun acts as Bun when it is told to. It runs in its own folder and knows
 * nothing of ours, so that no settings of a project load code into it. */
function matchInProcess(pattern: CompiledPattern, texts: string[], ms: number): RowMatches[] {
  const { stdout, error, status } = spawnSync(process.execPath, ["-e", MATCH_IN_PROCESS], {
    input: JSON.stringify({
      source: pattern.source,
      flags: pattern.flags,
      texts,
      most: MAX_MATCHES_PER_ROW,
    }),
    cwd: dirname(process.execPath),
    env: { BUN_BE_BUN: "1", SystemRoot: process.env.SystemRoot },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: ms,
    killSignal: "SIGKILL",
    encoding: "utf8",
  });
  const late = (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if (!late && status !== 0) {
    throw new Error("the pattern could not be run in a process of its own; pass query instead");
  }
  const lines = stdout.split("\n").slice(0, -1);
  return lines.map((line) => {
    const [first, matches] = line.split(" ").map(Number);
    return { first: first!, matches: matches! };
  });
}

export function scanRows(rows: Iterable<ScannedRow>, opts: PatternScanOptions): PatternScanOutcome {
  const { pattern, offset, limit, perRowChars, deadlineAt, now } = opts;
  const hits: PatternHit[] = [];
  let skipped = 0;
  let scanned = 0;
  let partialRows = 0;
  let more = false;
  let stopped: PatternStop = "end";
  let last: ScannedRow | undefined;
  const windowOf = ({ text }: ScannedRow) =>
    text.length > perRowChars ? text.slice(0, perRowChars) : text;
  const matchHere = (window: string): RowMatches => {
    pattern.lastIndex = 0;
    const found: RowMatches = { first: -1, matches: 0 };
    while (found.matches < MAX_MATCHES_PER_ROW) {
      if (now() >= deadlineAt) return { ...found, cut: true };
      const match = pattern.exec(window);
      if (match === null) break;
      if (found.first < 0) found.first = match.index;
      found.matches++;
      if (match[0].length === 0) pattern.lastIndex++;
    }
    return found;
  };
  const scan = (list: Iterable<ScannedRow>, matchOf: (window: string) => RowMatches): void => {
    for (const row of list) {
      scanned++;
      last = row;
      const window = windowOf(row);
      const partial = window.length < row.text.length;
      if (partial) partialRows++;
      const { first, matches, cut } = matchOf(window);
      if (first >= 0) {
        // A hit found before the clock ran out is a hit: the row's partial result
        // stands, and the partial marker on it says the scan was cut.
        if (skipped < offset) skipped++;
        else if (hits.length >= limit) more = true;
        else hits.push({ row, matches, at: first, partial, scannedChars: window.length });
      }
      if (cut) stopped = "deadline";
      else if (more) stopped = "page";
      if (stopped !== "end") break;
    }
  };
  const left = timeLeft(deadlineAt - now());
  if ((opts.ownProcess ?? NEEDS_PROCESS) && CAN_BE_SLOW.test(pattern.source)) {
    const list = [...rows];
    const found = matchInProcess(pattern, list.map(windowOf), left);
    let next = 0;
    scan(list, () => found[next++] ?? { first: -1, matches: 0, cut: true });
  } else if (!withinTime(left, () => scan(rows, matchHere))) stopped = "deadline";
  return {
    hits,
    rows: scanned,
    skipped,
    partialRows,
    more,
    stopped,
    ...(last === undefined ? {} : { lastRowId: last.rowid, lastEntryId: last.entryId }),
  };
}

function timeLeft(ms: number): number {
  return Math.max(1, Math.min(PATTERN_DEADLINE_MS, Math.ceil(ms)));
}

/** A pattern this module compiled and validated, so a scan cannot receive a
 * caller's own stateful `RegExp`. */
export type CompiledPattern = RegExp & { readonly __brand: "CompiledPattern" };

export type PatternCompileResult =
  | { ok: true; pattern: CompiledPattern }
  | { ok: false; reason: string };

/** Compile a caller's pattern, with `g` for iteration and `i` unless the caller
 * asked for case sensitivity, which is the reading the FTS path already has. A
 * refusal is returned before any row is read. */
export function compilePattern(pattern: string, caseSensitive: boolean): PatternCompileResult {
  if (pattern.length === 0) {
    return { ok: false, reason: "Pattern is empty; give it at least one character." };
  }
  let compiled: RegExp;
  try {
    compiled = new RegExp(pattern, caseSensitive ? "g" : "gi");
  } catch (error) {
    return {
      ok: false,
      reason: `Invalid pattern ${JSON.stringify(pattern)}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  // A pattern that matches the empty string matches every row, which is never
  // what a reader meant and always the most expensive thing to do.
  let matchesNothing = false;
  if (!withinTime(PATTERN_DEADLINE_MS, () => (matchesNothing = compiled.test("")))) {
    return { ok: false, reason: `Pattern ${JSON.stringify(pattern)} is too slow; simplify it.` };
  }
  compiled.lastIndex = 0;
  if (matchesNothing) {
    return {
      ok: false,
      reason: `Pattern ${JSON.stringify(pattern)} matches the empty string; make it match at least one character.`,
    };
  }
  return { ok: true, pattern: compiled as CompiledPattern };
}
