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

/** What was there when somebody asked for an undo. It takes effect later, with the next
 * prompt, and OpenCode can have been restarted by then. So the store keeps it. */
interface StagedUndo {
  /** The first message that the undo takes back. */
  readonly from: string;
  /** The last row of the store. Later ones belong to what came after the undo. */
  readonly until?: string | undefined;
  /** The messages that the undo covers, by their place in the history of that moment,
   * which still lists them. Undefined when the history does not have the first one. */
  readonly messages?: readonly string[];
  /** That history went back to the beginning, so a prompt it lacks waited in the queue. */
  readonly isComplete?: boolean;
}

const STAGED = "staged-undo";

export function stageUndo(store: LcmStore, from: string): void {
  const staged: StagedUndo = { from, until: store.entryMarks().at(-1)?.entryId };
  store.setNote(STAGED, JSON.stringify(staged));
}

/** Add what the undo covers, unless it was taken back or took effect meanwhile. */
export function stageListed(
  store: LcmStore,
  history: readonly SessionMessageInfo[],
  from: string,
): void {
  const at = history.findIndex((message) => message.id === from);
  if (at === -1) return;
  const messages = history.slice(at).map((message) => message.id);
  const isComplete = answersSinceCompaction(history) === undefined;
  store.transaction(() => {
    const staged = stagedFrom(store, from);
    if (staged === undefined) return;
    store.setNote(STAGED, JSON.stringify({ ...staged, messages, isComplete }));
  });
}

export function unstageUndo(store: LcmStore): void {
  store.setNote(STAGED, null);
}

/** What the store knows about the undo that begins with this message. The note stays
 * after the undo: another process can follow the same one, and the host never gives
 * the id of the message again. */
function stagedFrom(store: LcmStore, from: string): StagedUndo | undefined {
  const note = store.note(STAGED);
  const staged = note === undefined ? undefined : (JSON.parse(note) as StagedUndo);
  return staged?.from === from ? staged : undefined;
}

/** Mark what an undo took back. The place of a row in the store does not tell it: a
 * prompt gets its row when somebody sends it, also while another turn still runs, whose
 * answers then stand behind it. So the messages that were listed when the undo was asked
 * for count.
 *
 * Without them, the rows from the first undone message on count, up to the last one of
 * that moment. When the plugin missed that too, the prompts at the end are left alone,
 * since nobody answered them yet. */
export function markUndone(
  store: LcmStore,
  sessionID: string,
  history: readonly SessionMessageInfo[],
  from: string,
): number {
  const rows = rowsOf(store, sessionID, history);
  const staged = stagedFrom(store, from);
  const start = firstRowFrom(rows, from);
  const until = rows.findLastIndex((row) => row.entryId === staged?.until);
  const end =
    until === -1 ? rows.findLastIndex((row) => row.kind === "text" || row.kind === "tool") : until;
  const covered = staged?.messages === undefined ? undefined : new Set(staged.messages);
  const isUndone = (row: Row, index: number): boolean => {
    if (row.message === undefined) return false;
    if (row.message === from || covered?.has(row.message) === true) return true;
    if (index < start || index > end) return false;
    return covered === undefined || (row.kind === "prompt" && staged?.isComplete === true);
  };
  const undone = rows.filter((row, index) => !row.listed && !row.removed && isUndone(row, index));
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
 * OpenCode takes messages out of a session only when an undo takes effect. So where the
 * history is complete, an answer that it lacks was undone, and the prompts in front of
 * it too. After a compaction it lacks what is older as well. Then only an answer counts
 * that the file has behind one from after the compaction. The id of the compaction says
 * nothing about its place: a client makes it, by its own clock, when it asks for one.
 *
 * A prompt without an answer can still wait in the queue. In doubt a message is unknown,
 * since nobody would find out that a live one is hidden. */
export function hostSaysOf(
  sessionID: string,
  history: readonly SessionMessageInfo[],
  entryIds: readonly string[],
): (entryId: string) => HostSays {
  const present = new Set(history.map((message) => message.id));
  const later = answersSinceCompaction(history);
  const says = new Map<string, HostSays>();
  /** The least id of an answer from after the compaction that the file had so far. */
  let since: string | undefined;
  let prompts: string[] = [];
  for (const entryId of entryIds) {
    const { kind, message } = partsOf(sessionID, entryId);
    if (message === undefined) continue;
    if (present.has(message)) {
      says.set(entryId, "live");
      prompts = [];
      if (later?.has(message) && (since === undefined || message < since)) since = message;
    } else if (kind === "prompt") prompts.push(entryId);
    else {
      const isProven =
        later === undefined ? history.length > 0 : since !== undefined && message > since;
      if (isProven) for (const id of [...prompts, entryId]) says.set(id, "undone");
      prompts = [];
    }
  }
  return (entryId) => says.get(entryId) ?? "unknown";
}

/** The answers behind the last compaction, or undefined for a complete history. */
function answersSinceCompaction(
  history: readonly SessionMessageInfo[],
): ReadonlySet<string> | undefined {
  const at = history.findLastIndex((message) => message.type === "compaction");
  if (at === -1) return undefined;
  const answers = history.slice(at + 1).filter((message) => message.type === "assistant");
  return new Set(answers.map((message) => message.id));
}

function partsOf(sessionID: string, entryId: string) {
  const isOurs = entryId.startsWith(`${sessionID}:`);
  const [kind, id] = isOurs ? entryId.slice(sessionID.length + 1).split(":") : [];
  const message =
    kind === "prompt" || kind === "text" || kind === "tool" || kind === "note" ? id : undefined;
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
