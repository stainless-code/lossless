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
  /** The row the time ran out in, before it had a match. It is not among `rows`. */
  cutEntryId?: string;
  partialRows: number;
  more: boolean;
  stopped: PatternStop;
  /** The last row that was searched. */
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
  /** Match in a process of its own. Bun needs that for some patterns, and does it
   * by default. */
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

/** Text that one process gets to match, after a first small page. Its start costs
 * as much as megabytes of text, and more at once only costs memory. */
export const PATTERN_PROCESS_CHARS = 16_000_000;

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
}
const NO_MATCH: RowMatches = { first: -1, matches: 0 };

/** Bun ends only some patterns when a time is set, `.*.*.*b` for one runs on. So
 * there another process matches, and it is killed when the time is over. */
const RUNS_ON_BUN = process.versions.bun !== undefined;

/** How many steps a pattern may need at one place of a text without that process. */
const FEW_STEPS = 1_000;

/** Whether a pattern can keep a text busy for long. One that repeats nothing goes
 * through itself once for each way to choose at its `?` and `|`, so the number of
 * steps has a bound. Whatever else has these signs in it only looks slower. */
export function canBeSlow(source: string): boolean {
  if (/[*+{]|\\[1-9k]/.test(source)) return true;
  // The question mark of `(?:` and of a look around is no choice.
  const choices = source.replace(/\(\?<?[:=!]/g, "(").match(/[?|]/g)?.length ?? 0;
  return source.length * 2 ** choices > FEW_STEPS;
}

export function needsOwnProcess(pattern: CompiledPattern): boolean {
  return RUNS_ON_BUN && canBeSlow(pattern.source);
}

/** How far to go on behind an empty match: over a whole character, below as well. Between the halves of
 * an emoji a pattern with the `u` flag would step back, and find the same place again. */
function stepAt(pattern: RegExp, text: string, index: number): number {
  return pattern.unicode && (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
}

/** Says "0 0" when it begins, then a line for each text: where its first match is, as
 * soon as that is known, and how many there are. A second thread ends it soon after its
 * time, also when nobody is left who could kill it. */
const MATCH_IN_PROCESS = `
const { readFileSync, writeSync } = require("node:fs");
const { Worker } = require("node:worker_threads");
const { source, flags, texts, most, ms } = JSON.parse(readFileSync(0, "utf8"));
const end = "setTimeout(() => process.kill(process.pid, 'SIGKILL'), " + (ms + 500) + ")";
new Worker(end, { eval: true }).unref();
const pattern = new RegExp(source, flags);
writeSync(1, "0 0\\n");
for (const text of texts) {
  pattern.lastIndex = 0;
  let first = -1, matches = 0, match;
  while (matches < most && (match = pattern.exec(text)) !== null) {
    if (first < 0) writeSync(1, (first = match.index) + " ");
    matches++;
    if (match[0].length === 0) pattern.lastIndex += pattern.unicode && text.codePointAt(pattern.lastIndex) > 0xffff ? 2 : 1;
  }
  writeSync(1, (first < 0 ? "-1 " : "") + matches + "\\n");
}`;

/** The matches of each text, up to the one that took too long, and what is known of
 * that one. Undefined when the time was over before the first one. A program that holds
 * Bun acts as Bun when it is told to. It runs in its own folder and knows nothing of
 * ours, so that no settings of a project load code into it. */
function matchInProcess(
  pattern: CompiledPattern,
  texts: string[],
  ms: number,
): { done: RowMatches[]; cut: RowMatches } | undefined {
  const { stdout, error, status } = spawnSync(process.execPath, ["-e", MATCH_IN_PROCESS], {
    input: JSON.stringify({
      source: pattern.source,
      flags: pattern.flags,
      texts,
      most: MAX_MATCHES_PER_ROW,
      ms,
    }),
    cwd: dirname(process.execPath),
    env: { BUN_BE_BUN: "1", SystemRoot: process.env.SystemRoot },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: ms,
    killSignal: "SIGKILL",
    maxBuffer: Number.POSITIVE_INFINITY,
    encoding: "utf8",
  });
  const late = (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if (!late && status !== 0) {
    throw new Error("the pattern could not be run in a process of its own; pass query instead");
  }
  const [begun, ...lines] = stdout.split("\n");
  const last = lines.pop();
  if (begun === undefined || last === undefined) return undefined;
  const done = lines.map((line) => {
    const [first, matches] = line.split(" ").map(Number);
    return { first: first!, matches: matches! };
  });
  return { done, cut: last === "" ? NO_MATCH : { first: Number.parseInt(last, 10), matches: 1 } };
}

export function scanRows(rows: Iterable<ScannedRow>, opts: PatternScanOptions): PatternScanOutcome {
  const { pattern, offset, limit, perRowChars, deadlineAt, now } = opts;
  const outcome: PatternScanOutcome = {
    hits: [],
    rows: 0,
    skipped: 0,
    partialRows: 0,
    more: false,
    stopped: "end",
  };
  const windowOf = ({ text }: ScannedRow) =>
    text.length > perRowChars ? text.slice(0, perRowChars) : text;
  /** Count a row as searched. */
  const take = (row: ScannedRow, { first, matches }: RowMatches): void => {
    const partial = row.text.length > perRowChars;
    outcome.rows++;
    outcome.lastRowId = row.rowid;
    outcome.lastEntryId = row.entryId;
    if (partial) outcome.partialRows++;
    if (first < 0) return;
    if (outcome.skipped < offset) outcome.skipped++;
    else if (outcome.hits.length < limit) {
      const scannedChars = Math.min(row.text.length, perRowChars);
      outcome.hits.push({ row, matches, at: first, partial, scannedChars });
    } else {
      outcome.more = true;
      outcome.stopped = "page";
    }
  };
  // A row that the clock cut short counts when it has a hit, since the row is what
  // a caller gets. Without one it was not searched, and the caller hears its name.
  const cutShort = (row: ScannedRow | undefined, found: RowMatches): void => {
    if (row !== undefined && found.first >= 0) take(row, found);
    else if (row !== undefined) outcome.cutEntryId = row.entryId;
    if (outcome.stopped !== "page") outcome.stopped = "deadline";
  };
  if (opts.ownProcess ?? needsOwnProcess(pattern)) {
    if (now() >= deadlineAt) {
      outcome.stopped = "deadline";
      return outcome;
    }
    // To make a row ready takes time as well.
    const list: ScannedRow[] = [];
    let isAll = true;
    for (const row of rows) {
      list.push(row);
      isAll = now() < deadlineAt;
      if (!isAll) break;
    }
    // If it took all of it, the rows are searched all the same: the next call would
    // make the same ones ready, and never get further.
    const rest = deadlineAt - now();
    const left = rest > 0 ? timeLeft(rest) : PATTERN_DEADLINE_MS;
    const found = matchInProcess(pattern, list.map(windowOf), left);
    for (const [index, row] of list.entries()) {
      const matches = found?.done[index];
      if (matches !== undefined) take(row, matches);
      else cutShort(found && row, found?.cut ?? NO_MATCH);
      if (outcome.stopped !== "end") break;
    }
    if (!isAll && outcome.stopped === "end") outcome.stopped = "deadline";
    return outcome;
  }
  const left = timeLeft(deadlineAt - now());
  let open: ScannedRow | undefined;
  let found = NO_MATCH;
  const inTime = withinTime(left, () => {
    for (const row of rows) {
      if (now() >= deadlineAt) return cutShort(undefined, found);
      found = { first: -1, matches: 0 };
      open = row;
      const window = windowOf(row);
      pattern.lastIndex = 0;
      while (found.matches < MAX_MATCHES_PER_ROW) {
        const match = pattern.exec(window);
        if (match === null) break;
        if (found.first < 0) found.first = match.index;
        found.matches++;
        if (match[0].length === 0) pattern.lastIndex += stepAt(pattern, window, pattern.lastIndex);
        if (now() >= deadlineAt) return cutShort(row, found);
      }
      take(row, found);
      open = undefined;
      if (outcome.stopped !== "end") return;
    }
  });
  if (!inTime) cutShort(open, found);
  return outcome;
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

/** Only with the `u` flag these mean letters and characters. Without it, `\\p{L}` is the
 * text "p{L}", and nothing says so. */
const NEEDS_UNICODE = /(?:^|[^\\])(?:\\\\)*\\(?:[pP]|u)\{/;

/** The `u` flag refuses some escapes that are common and harmless, as in `foo\\-bar`. So
 * a pattern goes without it when that is the only way, unless that changes its meaning. */
function newPattern(source: string, flags: string): RegExp {
  try {
    return new RegExp(source, `${flags}u`);
  } catch (error) {
    if (NEEDS_UNICODE.test(source)) throw error;
    return new RegExp(source, flags);
  }
}

/** Compile a caller's pattern, with `g` for iteration and `i` unless the caller
 * asked for case sensitivity, which is the reading the FTS path already has. A
 * refusal is returned before any row is read. */
export function compilePattern(pattern: string, caseSensitive: boolean): PatternCompileResult {
  if (pattern.length === 0) {
    return { ok: false, reason: "Pattern is empty; give it at least one character." };
  }
  let compiled: RegExp;
  try {
    compiled = newPattern(pattern, caseSensitive ? "g" : "gi");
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
