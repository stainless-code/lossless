/** Messages that somebody took back. The host deletes them from its history when
 * the next prompt comes, and the sidecar keeps every row, so a search would go on
 * finding them. They get the mark that Pi gives to a branch that was left: a
 * search passes them over unless it asks for them. */

import type { LcmStore } from "lossless-core";

import type { SessionMessageInfo } from "./host.ts";

/** Compare the sidecar with the host's history. A row counts as taken back when
 * its message is missing between messages that are there. A row before all of them
 * can be older than the host's last compaction, which the history starts with. One
 * after all of them can belong to the answer that is being written.
 *
 * `from` is the first message of an undo, when the host names it. Then nothing has
 * to stand around the missing ones: every row from there on counts. */
export function markUndone(
  store: LcmStore,
  sessionID: string,
  history: readonly SessionMessageInfo[],
  from?: string,
): { removed: number; restored: number } {
  const present = new Set(history.map((message) => message.id));
  const rows = store.entryMarks().map((row) => {
    const message = messageOf(sessionID, row.entryId);
    return { ...row, message, listed: message !== undefined && present.has(message) };
  });
  const complete = history.length > 0 && !history.some((message) => message.type === "compaction");
  const first = complete ? 0 : rows.findIndex((row) => row.listed);
  const last = rows.findLastIndex((row) => row.listed);
  const start = from === undefined ? rows.length : firstRowFrom(rows, from);
  const undone = rows.filter(
    (row, index) =>
      row.message !== undefined &&
      !row.listed &&
      !row.removed &&
      ((index >= first && index <= last) || index >= start),
  );
  const back = rows.filter((row) => row.listed && row.removed);
  return {
    removed: store.setRemoved(
      undone.map((row) => row.entryId),
      Date.now(),
    ),
    restored: store.setRemoved(
      back.map((row) => row.entryId),
      null,
    ),
  };
}

/** A message without text has no row. Then the next one counts: the host gives its
 * messages rising ids. */
function firstRowFrom(rows: ReadonlyArray<{ message: string | undefined }>, id: string): number {
  const exact = rows.findIndex((row) => row.message === id);
  if (exact !== -1) return exact;
  const next = rows.findIndex((row) => row.message !== undefined && row.message > id);
  return next === -1 ? rows.length : next;
}

/** The host message a row came from. A compaction's own rows have none. */
function messageOf(sessionID: string, entryId: string): string | undefined {
  if (!entryId.startsWith(`${sessionID}:`)) return undefined;
  const [kind, message] = entryId.slice(sessionID.length + 1).split(":");
  return kind === "prompt" || kind === "text" || kind === "tool" ? message : undefined;
}
