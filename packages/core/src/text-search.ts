import { PATTERN_PAGE_ROWS } from "./pattern-scan.ts";
import type { ScannedRow } from "./pattern-scan.ts";
import type { GrepHit, LcmStore, RecallFilter } from "./store.ts";

/** The index knows whole words, split at spaces and punctuation. It misses a part
 * of a name, and a word in a language that writes without spaces. This looks for
 * the words of a query in the stored text itself, wherever they stand. */

/** Words that must all be in a message, in one group or another. */
export type WordGroups = string[][];

const TOKEN = /"((?:[^"]|"")*)"\s*\*?|[^\s"]+/g;
/** What FTS5 reads as a word without quotes, with the star that ends a prefix. */
const BARE_WORD = /^([A-Za-z0-9_\u0080-\u{10ffff}]+)\*?$/u;

/** Letters that can be written in more than one way: with accents, with two codes, or
 * with an upper case of two letters. Chinese, Japanese, Korean and Thai have none as
 * they are mostly stored, nor has a dash or an emoji, and that saves most of the time. */
const MANY_SPELLINGS =
  /[\u3099-\u309a\u0080-\u0dff\u0f00-\u0fff\u1100-\u2001\u2126-\u212b\u2329-\u232a\u2adc\uf900-\ufb4f]/;

/** One spelling for what a reader takes as the same: upper and lower case, letters
 * with and without accents as in the index, and one code or two for a letter. The
 * upper case comes first because it writes `ß` as `SS`. A Greek word ends in another
 * sigma than it has inside. A stroke through a sign, as in `≠`, is no accent. */
export function fold(text: string): string {
  if (!MANY_SPELLINGS.test(text)) return text.toLowerCase();
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u0337\u0339-\u036f]/g, "")
    .toUpperCase()
    .toLowerCase()
    .replaceAll("ς", "σ")
    .normalize("NFC");
}

/** The words of a query that FTS5 accepts. A query that needs more than AND and OR
 * has none: only the index can answer it. */
export function wordsOf(query: string): WordGroups | undefined {
  const groups: WordGroups = [[]];
  for (const [token, phrase] of query.matchAll(TOKEN)) {
    if (token === "AND") continue;
    if (token === "OR") {
      groups.push([]);
      continue;
    }
    const word = phrase === undefined ? BARE_WORD.exec(token)?.[1] : phrase.replaceAll('""', '"');
    if (word === undefined || token === "NOT") return undefined;
    if (word.trim() !== "") groups.at(-1)!.push(fold(word.trim()));
  }
  return groups.some((group) => group.length === 0) ? undefined : groups;
}

const STUCK_TOGETHER =
  /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}\p{sc=Tibetan}]/u;

/** Whether the index is likely to miss a word of the query: in a language without
 * spaces, and in Korean, where a word has its particles attached, it knows a word only
 * where it happens to stand alone. */
export function isStuckTogether(query: string): boolean {
  return STUCK_TOGETHER.test(query);
}

/** Whether every word of a query is long enough for a piece that is no word itself. */
export function hasPieces(query: string): boolean {
  const words = wordsOf(query)?.flat() ?? [];
  return words.length > 0 && words.every((word) => word.length > 2);
}

export interface TextSearch {
  hits: GrepHit[];
  /** Messages looked at. */
  rows: number;
  more: boolean;
  /** The time ran out before the end. */
  late: boolean;
  /** The row of the last message looked at. */
  lastRowId?: number;
}

export interface TextSearchOptions extends RecallFilter {
  limit: number;
  offset?: number;
  /** Rows that a caller has already. */
  without?: ReadonlySet<number>;
  redact: (text: string) => string;
  deadlineAt: number;
  now: () => number;
}

/** Pages of rows, the newest first. A long list of ids goes to SQLite in pieces,
 * since it reads the whole list again for every page. */
function* newestFirst(store: LcmStore, filter: RecallFilter): Generator<ScannedRow[]> {
  if (filter.withinMessageIds !== undefined) {
    const ids = [...filter.withinMessageIds].sort((a, b) => b - a);
    for (let at = 0; at < ids.length; at += PATTERN_PAGE_ROWS) {
      const withinMessageIds = new Set(ids.slice(at, at + PATTERN_PAGE_ROWS));
      const page = { ...filter, withinMessageIds };
      yield store.messagePage(Number.MAX_SAFE_INTEGER, PATTERN_PAGE_ROWS, page, "back");
    }
    return;
  }
  let cursor = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const page = store.messagePage(cursor, PATTERN_PAGE_ROWS, filter, "back");
    if (page.length === 0) return;
    yield page;
    cursor = page.at(-1)!.rowid;
  }
}

/** The messages that hold the words, the newest first. A message counts only if the
 * words are still there after masking: otherwise the answer would tell whether a
 * guess at a part of a secret is right. */
export function searchText(
  store: LcmStore,
  words: WordGroups,
  opts: TextSearchOptions,
): TextSearch {
  const { limit, offset = 0, without, redact, deadlineAt, now, ...filter } = opts;
  const found: TextSearch = { hits: [], rows: 0, more: false, late: false };
  const holds = (text: string): boolean => {
    const folded = fold(text);
    return words.some((group) => group.every((word) => folded.includes(word)));
  };
  let skipped = 0;
  for (const page of newestFirst(store, filter)) {
    for (const row of page) {
      if (now() > deadlineAt) return { ...found, late: true };
      found.rows++;
      found.lastRowId = row.rowid;
      if (without?.has(row.rowid) || !holds(row.text) || !holds(redact(row.text))) continue;
      if (skipped < offset) {
        skipped++;
        continue;
      }
      if (found.hits.length >= limit) return { ...found, more: true };
      found.hits.push({
        entryId: row.entryId,
        role: row.role as GrepHit["role"],
        text: row.text,
        ...(row.removed ? { removed: true } : {}),
        coveringSummaryId: store.coveringSummaryId(row.entryId),
      });
    }
  }
  return found;
}
