/** Messages that somebody took back. The host drops them from its history when the
 * undo takes effect, and the sidecar keeps every row, so a search would go on
 * finding them. They get the mark that Pi gives to a branch that was left: a
 * search passes them over unless it asks for them.
 *
 * Only what the host names counts as undone. A message that is missing from the
 * history can also wait in the host's queue, and hiding one that nobody took back
 * is worse than finding one that somebody did. */

import type { HostSays, LcmStore } from "lossless-core";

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

/** What the history proves about messages of this session that a file brings back.
 *
 * OpenCode takes messages out of a session only when an undo takes effect. So an answer
 * that is missing was undone, and the prompts in front of it too. That holds from the
 * first message the history names: what is older can be missing because of a
 * compaction. A prompt without an answer can still wait in the queue. */
export function hostSaysOf(
  sessionID: string,
  history: readonly SessionMessageInfo[],
  entryIds: readonly string[],
): (entryId: string) => HostSays {
  const present = new Set(history.map((message) => message.id));
  const first = history[0]?.id;
  const says = new Map<string, HostSays>();
  let prompts: string[] = [];
  for (const entryId of entryIds) {
    const { kind, message } = partsOf(sessionID, entryId);
    if (message === undefined) continue;
    if (present.has(message)) {
      says.set(entryId, "live");
      prompts = [];
    } else if (first === undefined || message < first) continue;
    else if (kind === "prompt") prompts.push(entryId);
    else {
      for (const id of [...prompts, entryId]) says.set(id, "undone");
      prompts = [];
    }
  }
  return (entryId) => says.get(entryId) ?? "unknown";
}

function partsOf(sessionID: string, entryId: string) {
  const isOurs = entryId.startsWith(`${sessionID}:`);
  const [kind, id] = isOurs ? entryId.slice(sessionID.length + 1).split(":") : [];
  const message = kind === "prompt" || kind === "text" || kind === "tool" ? id : undefined;
  return { kind, message };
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
    const { kind, message } = partsOf(sessionID, row.entryId);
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
