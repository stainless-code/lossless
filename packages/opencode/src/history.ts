/** Keeps a sidecar in step with the session it mirrors. The mirror appends what
 * the host announces, so it misses every turn before the install, and parallel
 * tool calls and text events arrive in the order they finish. Summaries need the
 * order of the session, and the stored history has it. */

import { ingestEntries, type IngestibleEntry, type LcmStore } from "lossless-core";

import type { StoredEntries } from "./map.ts";

/** Store what the history holds and the sidecar does not, and put the rows in
 * its order. Returns the rows of a list of entries: an entry is one message, and
 * the mirror stores a message as one row per part. */
export function followHistory(
  store: LcmStore,
  mapped: StoredEntries,
  record: (row: Record<string, unknown>) => void,
): (entryIds: readonly string[]) => IngestibleEntry[] {
  const all = [...mapped.rows.values()].flat();
  const held = store.rowsOf(all.map((row) => row.entryId));
  const rows = new Map(mapped.rows);
  for (const { entryId, text } of mapped.entries) {
    const parts = rows.get(entryId) ?? [];
    if (!held.has(entryId) || parts.every((part) => held.has(part.entryId))) continue;
    // Older versions stored a message they had missed as one row, under the id
    // of its last part. Its parts would double it.
    if (store.messageByEntryId(entryId)?.text === text) rows.set(entryId, parts.slice(-1));
  }
  const wanted = [...rows.values()].flat();
  const { inserted } = ingestEntries(
    store,
    wanted.filter((row) => !held.has(row.entryId)),
  );
  const arranged = store.arrange(wanted.map((row) => row.entryId));
  if (inserted > 0 || arranged === null || arranged.moved > 0) {
    record({ kind: "history-arranged", inserted, ...(arranged ?? { waiting: true }) });
  }
  return (entryIds) => entryIds.flatMap((entryId) => rows.get(entryId) ?? []);
}
