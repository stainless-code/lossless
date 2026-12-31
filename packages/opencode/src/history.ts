/** Keeps a sidecar in step with the session it mirrors. The mirror appends what
 * the host announces, so it misses every turn before the install, and parallel
 * tool calls and text events arrive in the order they finish. Summaries need the
 * order of the session, and the stored history has it. */

import { ingestEntries, type IngestibleEntry, type LcmStore } from "lossless-core";

import { isNote, type StoredEntries } from "./map.ts";

export interface FollowedHistory {
  /** The rows of a list of entries. An entry is one message, and the mirror stores
   * a message as one row per part. */
  readonly rowsOf: (entryIds: readonly string[]) => IngestibleEntry[];
  /** False while a running pass keeps the rows where they are, out of order. A
   * new cut or a new pass could then end between two parts of one message. */
  readonly inOrder: boolean;
}

/** Store what the history holds and the sidecar does not, and put the rows in
 * its order. */
export function followHistory(
  store: LcmStore,
  mapped: StoredEntries,
  record: (row: Record<string, unknown>) => void,
): FollowedHistory {
  const all = [...mapped.rows.values()].flat();
  const held = store.rowsOf(all.map((row) => row.entryId));
  const rows = new Map(mapped.rows);
  for (const { entryId, text } of mapped.entries) {
    const all = rows.get(entryId) ?? [];
    const parts = all.filter((part) => !isNote(part.entryId));
    if (!held.has(entryId) || parts.every((part) => held.has(part.entryId))) continue;
    // Older versions stored a message they had missed as one row, under the id
    // of its last part. Its parts would double it.
    if (store.messageByEntryId(entryId)?.text === text) {
      rows.set(entryId, [...all.filter((part) => isNote(part.entryId)), ...parts.slice(-1)]);
    }
  }
  const wanted = [...rows.values()].flat();
  const missing = wanted.filter((row) => !held.has(row.entryId));
  const order = wanted.map((row) => row.entryId);
  let inserted = 0;
  // Together, because each write on its own waits for the disk: thousands of
  // messages before a late install would stop the server for a minute.
  const arranged =
    missing.length === 0
      ? store.arrange(order)
      : store.transaction(() => {
          inserted = ingestEntries(store, missing).inserted;
          return store.arrange(order);
        });
  if (inserted > 0 || arranged === null || arranged.moved > 0) {
    record({ kind: "history-arranged", inserted, ...(arranged ?? { waiting: true }) });
  }
  return {
    rowsOf: (entryIds) => entryIds.flatMap((entryId) => rows.get(entryId) ?? []),
    inOrder: arranged !== null,
  };
}
