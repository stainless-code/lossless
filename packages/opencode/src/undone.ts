/** Messages that somebody took back. The host drops them from its history when the
 * undo takes effect, and the sidecar keeps every row, so a search would go on
 * finding them. They get the mark that Pi gives to a branch that was left: a
 * search passes them over unless it asks for them.
 *
 * Only what the host names counts as undone. A message that is missing from the
 * history can also wait in the host's queue, and hiding one that nobody took back
 * is worse than finding one that somebody did. */

import type { LcmStore } from "lossless-core";

import type { SessionMessageInfo } from "./host.ts";

/** Mark the rows from the first undone message on. `staged` holds the rows that were
 * there when the undo was asked for, since later ones belong to what came after it.
 * Without it, the prompts at the end are left alone: nobody answered them yet. */
export function markUndone(
  store: LcmStore,
  sessionID: string,
  history: readonly SessionMessageInfo[],
  from: string,
  staged?: ReadonlySet<string>,
): number {
  const rows = rowsOf(store, sessionID, history);
  const lastAnswer = rows.findLastIndex((row) => row.kind === "text" || row.kind === "tool");
  const undone = rows
    .slice(firstRowFrom(rows, from))
    .filter(
      (row, index, all) =>
        row.message !== undefined &&
        !row.listed &&
        !row.removed &&
        (staged === undefined
          ? row.message === from || rows.length - all.length + index <= lastAnswer
          : staged.has(row.entryId)),
    );
  return store.setRemoved(
    undone.map((row) => row.entryId),
    Date.now(),
  );
}

/** A message that is in the history is not undone, whatever its mark says. */
export function restoreListed(
  store: LcmStore,
  sessionID: string,
  history: readonly SessionMessageInfo[],
): number {
  const back = rowsOf(store, sessionID, history).filter((row) => row.listed && row.removed);
  return store.setRemoved(
    back.map((row) => row.entryId),
    null,
  );
}

interface Row {
  entryId: string;
  removed: boolean;
  /** The host message the row came from. A compaction's own rows have none. */
  message: string | undefined;
  kind: string | undefined;
  listed: boolean;
}

function rowsOf(store: LcmStore, sessionID: string, history: readonly SessionMessageInfo[]): Row[] {
  const present = new Set(history.map((message) => message.id));
  return store.entryMarks().map((row) => {
    const isOurs = row.entryId.startsWith(`${sessionID}:`);
    const [kind, id] = isOurs ? row.entryId.slice(sessionID.length + 1).split(":") : [];
    const message = kind === "prompt" || kind === "text" || kind === "tool" ? id : undefined;
    return { ...row, kind, message, listed: message !== undefined && present.has(message) };
  });
}

/** A message without text has no row. Then the next one counts: the host gives its
 * messages rising ids. */
function firstRowFrom(rows: readonly Row[], id: string): number {
  const exact = rows.findIndex((row) => row.message === id);
  if (exact !== -1) return exact;
  const next = rows.findIndex((row) => row.message !== undefined && row.message > id);
  return next === -1 ? rows.length : next;
}
