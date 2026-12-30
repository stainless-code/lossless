import type { ScannedRow } from "./pattern-scan.ts";
import { indexWordsOf, type IndexWord, type LcmStore, wordStatsOf } from "./store.ts";
import { phrasesOf } from "./text-search.ts";

/** The rank of a match, as in FTS5: how often a message has the words of a query, how
 * long it is, and how rare each word is. FTS5 counts the rare ones over the whole
 * index, words in masked secrets too, so its rank changes with a right guess. Here
 * every number comes from text that an answer may show.
 *
 * For a message without a secret, the index has the numbers of the message itself.
 * For one with a secret they come from its open text, so it has to be read first. */

/** The numbers that FTS5 uses. */
const SATURATION = 1.2;
const LENGTH_SHARE = 0.75;

/** Characters of the newest matches that are read to rank all of them, and once more
 * for the words of the query together. Only visible matches count. So neither the
 * limit nor what lies within it tells about a secret. */
export const READ_CHARS = 1_000_000;

/** A match with its visible length, and its open text if it has a masked secret.
 * Undefined for a message that is no match. */
export type Sight = { chars: number; open?: string } | undefined;

interface Stats {
  counts: readonly number[];
  length: number;
}

export interface Ranking {
  /** The rows, the best first. */
  best: number[];
  /** The matches that were read. The other rows can be no match, or one with a secret,
   * whose place then means nothing. A row that was read only because a word is in its
   * secret is not here, or its place would tell that. */
  ranked: ReadonlySet<number>;
  /** The newest matches, which tell what each word is worth. */
  read: number;
  isAll: boolean;
}

export function rankMatches(
  store: LcmStore,
  query: string,
  candidates: ReadonlySet<number>,
  lookAt: (row: ScannedRow) => Sight,
  readChars = READ_CHARS,
): Ranking {
  const newest = [...candidates].sort((a, b) => b - a);
  const words = wordsIn(query);
  const counts = words.map((word) => store.wordCounts(word));
  const sights = new Map<number, Sight>();
  const openStats = new Map<number, Stats>();
  /** The newest visible matches among these rows, up to a limit. */
  const readNewest = (ids: readonly number[], limit: number, word?: number) => {
    const found: number[] = [];
    let chars = 0;
    for (const row of store.rowsById(ids)) {
      const { rowid } = row;
      if (!sights.has(rowid)) {
        const sight = lookAt(row);
        sights.set(rowid, sight);
        if (sight?.open !== undefined) openStats.set(rowid, wordStatsOf(sight.open, words));
      }
      const sight = sights.get(rowid);
      // The word can be in the secret only.
      const isHidden = word !== undefined && openStats.get(rowid)?.counts[word] === 0;
      if (sight === undefined || isHidden) continue;
      if (chars >= limit) return { found, isAll: false };
      chars += sight.chars;
      found.push(rowid);
    }
    return { found, isAll: true };
  };
  const { found, isAll } = readNewest(newest, readChars);
  const ranked = new Set(found);
  if (!isAll && words.length > 1) {
    counts.forEach((byRow, word) => {
      const having = newest.filter((id) => byRow.has(id));
      const more = readNewest(having, readChars / words.length, word);
      for (const id of more.found) ranked.add(id);
    });
  }
  const rows = isAll ? found : newest.filter((id) => !sights.has(id) || sights.get(id));
  const lengths = store.wordLengths(rows.filter((id) => !openStats.has(id)));
  const statsOf = (id: number): Stats =>
    openStats.get(id) ?? {
      counts: counts.map((byRow) => byRow.get(id) ?? 0),
      length: lengths.get(id) ?? 0,
    };
  const scoreOf = scoring(words.length, found.map(statsOf));
  const scores = new Map(rows.map((id) => [id, scoreOf(statsOf(id))]));
  const best = rows.sort((a, b) => scores.get(b)! - scores.get(a)! || b - a);
  return { best, ranked, read: found.length, isAll };
}

function scoring(words: number, read: readonly Stats[]): (stats: Stats) => number {
  const worth = Array.from({ length: words }, (_, word) => {
    const having = read.filter((stats) => stats.counts[word]! > 0).length;
    return Math.log(1 + (read.length - having + 0.5) / (having + 0.5));
  });
  const all = read.reduce((sum, stats) => sum + stats.length, 0);
  const average = Math.max(1, all / Math.max(1, read.length));
  return ({ counts, length }) => {
    const room = SATURATION * (1 - LENGTH_SHARE + (LENGTH_SHARE * length) / average);
    return counts.reduce((sum, n, i) => sum + (worth[i]! * n * (SATURATION + 1)) / (n + room), 0);
  };
}

function wordsIn(query: string): IndexWord[] {
  const words = phrasesOf(query).flatMap(indexWordsOf);
  return [...new Map(words.map((word) => [`${word.word} ${word.isBeginning}`, word])).values()];
}
