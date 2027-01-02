/** Gives a session that was forked from another one the summaries that the other one has of
 * the same messages. Pi copies the entries of a fork with their ids, and names the file
 * they come from. Without this, a fork of a long session sends all of it, until it has
 * paid for the same summaries again. */

import { existsSync } from "node:fs";

import {
  type AdoptedSummary,
  closeUnused,
  errorText,
  LcmStore,
  type SummaryNode,
} from "lossless-core";

/** Rows that are compared at once, so that the texts of a long session do not pile up. */
const STEP = 200;

export interface TakenFromOrigin {
  /** How many summaries the fork has now, and how many the origin has. */
  taken: number;
  available: number;
  error?: string;
}

/** Takes the summaries from the store at `origin`, which is only read, and the notes with
 * these keys. Undefined when `store` has summaries already, or the origin has no store. */
export function takeFromOrigin(
  store: LcmStore,
  origin: string,
  notes: readonly string[],
): TakenFromOrigin | undefined {
  if (store.stats().summaries > 0 || !existsSync(origin)) return undefined;
  let source: LcmStore | undefined;
  try {
    source = new LcmStore(origin, { queryOnly: true });
    const all = source.allSummaries();
    const last = source.lastSummaryId();
    const summaries = sharedSummaries(source, store, all);
    const taken = notes.map((key) => [key, source!.note(key)] as const);
    store.transaction(() => {
      store.adoptSummaries(summaries);
      // A compaction that was copied can name any of them, and those that the origin had kept
      // free as a fork itself. None may mean another one here.
      store.reserveSummaryIds(last);
      if (summaries.length === 0) return;
      for (const [key, value] of taken) if (value !== undefined) store.setNote(key, value);
    });
    return { taken: summaries.length, available: all.length };
  } catch (error) {
    // Then the fork begins without them, as a session of its own.
    return { taken: 0, available: 0, error: errorText(error) };
  } finally {
    if (source !== undefined) closeUnused(origin, source);
  }
}

/** The summaries that tell only of messages which the fork has too, with the same text and
 * on its branch. */
function sharedSummaries(
  source: LcmStore,
  store: LcmStore,
  nodes: readonly SummaryNode[],
): AdoptedSummary[] {
  const covered = new Map(nodes.map((node) => [node.id, source.coveredMessageIds(node.id)]));
  const rows = [...new Set([...covered.values()].flat())];
  /** The entry of each message that both have, by its row in the source. */
  const shared = new Map<number, string>();
  for (let start = 0; start < rows.length; start += STEP) {
    const there = source.messagesByIds(rows.slice(start, start + STEP));
    const places = store.rowsOf(there.map((message) => message.entryId));
    const here = new Map(
      store.messagesByIds([...places.values()]).map((message) => [message.entryId, message]),
    );
    for (const { id, entryId, text } of there) {
      const own = here.get(entryId);
      if (own?.text === text && own.removedAt === undefined) shared.set(id, entryId);
    }
  }
  return nodes
    .filter((node) => {
      const messages = covered.get(node.id) ?? [];
      return messages.length > 0 && messages.every((row) => shared.has(row));
    })
    .map(({ createdAt: _createdAt, thoroughTokens: _thoroughTokens, ...node }) => {
      const { messages, summaries } = source.summarySources(node.id);
      return Object.assign(node, {
        messageEntryIds: messages.map((row) => shared.get(row)!),
        childSummaryIds: summaries,
      });
    });
}
