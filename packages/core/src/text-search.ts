import { openText, signFor } from "./open-text.ts";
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

/** The phrases of a query, with a star behind those that are a beginning. */
export function phrasesOf(query: string): string[] {
  const phrases: string[] = [];
  const tokens = /,\s*\d+|("(?:[^"]|"")*"|[^\t\n\r !-/:-@[-^`{-~]+)(\s*\*)?/g;
  for (const [, phrase, star] of query.matchAll(tokens)) {
    if (phrase === undefined || /^(?:AND|OR|NOT|NEAR)$/.test(phrase)) continue;
    const quoted = phrase.startsWith('"') ? phrase : `"${phrase}"`;
    phrases.push(star === undefined ? quoted : `${quoted}*`);
  }
  return phrases;
}

const WORD_OR_PHRASE = /"(?:[^"]|"")*"|[^\t\n\r !-/:-@[-^`{-~]+/g;

/** A query that matches everything this one does, and also what only a NOT leaves
 * out. Without brackets that is each part between ORs up to its first NOT. With them
 * each NOT becomes an OR, which matches more than it needs to. */
export function withoutNot(query: string): string {
  const tokens = [...query.matchAll(WORD_OR_PHRASE)];
  if (!tokens.some(([token]) => token === "NOT")) return query;
  if (/[()]/.test(query.replace(/"(?:[^"]|"")*"/g, " "))) {
    return query.replace(WORD_OR_PHRASE, (token) => (token === "NOT" ? "OR" : token));
  }
  let wider = "";
  let from: number | undefined = 0;
  for (const { 0: token, index } of tokens) {
    if (token === "NOT" && from !== undefined) {
      wider += query.slice(from, index);
      from = undefined;
    } else if (token === "OR") from ??= index;
  }
  return from === undefined ? wider : wider + query.slice(from);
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
  /** Whether a caller has this row already. */
  isKnown?: (row: ScannedRow) => boolean;
  redact: (text: string) => string;
  deadlineAt: number;
  now: () => number;
}

export function hitOf(store: LcmStore, row: ScannedRow): GrepHit {
  return {
    entryId: row.entryId,
    role: row.role as GrepHit["role"],
    text: row.text,
    ...(row.removed ? { removed: true } : {}),
    coveringSummaryId: store.coveringSummaryId(row.entryId),
  };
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

/** The messages that hold the words, the newest first. The words count only outside
 * a masked secret, or the answer would tell whether a guess at one is right. */
export function searchText(
  store: LcmStore,
  words: WordGroups,
  opts: TextSearchOptions,
): TextSearch {
  const { limit, offset = 0, isKnown, redact, deadlineAt, now, ...filter } = opts;
  const found: TextSearch = { hits: [], rows: 0, more: false, late: false };
  const holds = (text: string): boolean => {
    const folded = fold(text);
    return words.some((group) => group.every((word) => folded.includes(word)));
  };
  const sign = signFor(words.flat().join(" "));
  let skipped = 0;
  for (const page of newestFirst(store, filter)) {
    for (const row of page) {
      if (now() > deadlineAt) return { ...found, late: true };
      found.rows++;
      found.lastRowId = row.rowid;
      if (!holds(row.text) || !holds(openText(redact(row.text), sign)) || isKnown?.(row)) continue;
      if (skipped < offset) {
        skipped++;
        continue;
      }
      if (found.hits.length >= limit) return { ...found, more: true };
      found.hits.push(hitOf(store, row));
    }
  }
  return found;
}
