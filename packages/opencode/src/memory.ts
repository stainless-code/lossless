/** What stands in the conversation before the messages that a compaction can see. The host
 * gives only what came after its last compaction. The text of that one is ours, or the
 * host's, or both, and the sidecar can often tell the same messages by itself. */

import {
  type EntrySpan,
  type LcmStore,
  TRUNCATED_SUMMARY_PREFIX,
  type SummaryNode,
} from "lossless-core";

import type { StoredEntries } from "./map.ts";

/** A text that stays in front of our summaries, as it is. */
export interface Front {
  readonly text: string;
  /** The first message that it does not tell of. */
  readonly keptFrom: string;
  /** It was made from this sidecar, so a cut in there is in the text as well. */
  readonly isOurs: boolean;
  /** The sidecar has every message before it. */
  readonly isWhole: boolean;
}

export interface Memory {
  /** The first message of the session, if the sidecar has every one since then. */
  readonly root?: string;
  readonly front?: Front;
  /** Messages that the host still shows as they are, but only inside its text of the last
   * compaction. No summary tells of them yet. */
  readonly keptSince?: string;
}

/** The rows that a compaction leaves behind. Nobody has said them, the messages that they
 * tell of are stored, and some of those can be undone since. */
function isOfCompaction(sessionID: string, entryId: string): boolean {
  return /^(?:summary|compaction):/.test(entryId.slice(sessionID.length + 1));
}

export function notSaidIn(store: LcmStore, sessionID: string): string[] {
  return store
    .entryMarks()
    .map((mark) => mark.entryId)
    .filter((id) => id.startsWith(`${sessionID}:`) && isOfCompaction(sessionID, id));
}

/** The compaction that began when the sidecar had the whole session. */
const ASKED = "asked-with-all";

/** A text of ours has one in front that tells of messages which are missing here. Version
 * 0.1.12 takes over such a text without saying so in its own. */
const MISSING = "front-tells-more";

export function noteFront(store: LcmStore, front: Front | undefined): void {
  store.setNote(MISSING, front?.isWhole === false ? "" : null);
}

/** `outgoing` is the last compaction as the host sends it. Undefined when that one cannot
 * be put in front of anything. */
export function memoryBefore(
  store: LcmStore,
  sessionID: string,
  mapped: StoredEntries,
  outgoing: string | undefined,
): Memory | undefined {
  const found = lookBack(store, sessionID, mapped, outgoing);
  // Whoever writes this one, nothing before it is missing here, nor in what it keeps.
  if (found?.root !== undefined) store.setNote(ASKED, mapped.runningID ?? null);
  return found;
}

function lookBack(
  store: LcmStore,
  sessionID: string,
  mapped: StoredEntries,
  outgoing: string | undefined,
): Memory | undefined {
  const ids = store
    .entryMarks()
    .map((mark) => mark.entryId)
    .filter((id) => id.startsWith(`${sessionID}:`) && !isOfCompaction(sessionID, id));
  const places = new Map(ids.map((id, place) => [id, place]));
  const placeOf = (id: string | undefined): number =>
    (id === undefined ? undefined : places.get(id)) ?? Number.POSITIVE_INFINITY;
  const shown = [...mapped.rows.values()].flat().map((row) => row.entryId);
  const firstShown = shown.find((id) => places.has(id));
  const root = ids[0] === undefined ? {} : { root: ids[0] };
  const { summary } = mapped;

  // The host shows a session from its first message until it is compacted.
  if (!mapped.hostCheckpoint) return root;
  if (summary === undefined || outgoing === undefined || firstShown === undefined) return undefined;

  // The mark is only on what this adapter wrote. A summary of the host can repeat ours.
  // What stands in front of ours can name summaries of another session.
  const own = summary.text.slice(summary.front?.chars ?? 0);
  const isKnown = summary.front !== undefined || store.note(MISSING) === undefined;
  const nodes = mapped.checkpoint === undefined || !isKnown ? undefined : nodesOf(store, own);
  if (nodes !== undefined) {
    const end = Math.max(...nodes.map((node) => placeOf(node.lastEntryId)));
    const next = ids[end + 1];
    const kept = next !== undefined && placeOf(next) < placeOf(firstShown) ? next : undefined;
    const keptSince = kept === undefined ? {} : { keptSince: kept };
    const { front } = summary;
    if (front !== undefined) {
      const text = summary.text.slice(0, front.chars);
      return { ...(front.isWhole ? root : {}), ...keptSince, front: { ...front, text } };
    }
    // Only a compaction of ours can come before one of ours without such a text.
    const keptFrom = kept ?? firstShown;
    return {
      ...root,
      ...keptSince,
      front: { text: summary.text, keptFrom, isOurs: true, isWhole: true },
    };
  }

  // The host wrote it, or it came with a copy of another session.
  const kept = ids.find((id) => id.split(":")[2] === summary.keepID);
  const wasAsked = store.note(ASKED) === summary.messageID;
  if (wasAsked && kept !== undefined && placeOf(kept) < placeOf(firstShown)) {
    const front = { text: summary.text, keptFrom: kept, isOurs: false, isWhole: true };
    return { ...root, keptSince: kept, front };
  }
  // The plugin was not asked for this one, so messages can be missing, also among those that
  // the host has kept. They are in its text as it sends it.
  return { front: { text: outgoing, keptFrom: firstShown, isOurs: false, isWhole: false } };
}

/** The summaries a text was made of, or undefined when one of them is not in this sidecar. */
function nodesOf(store: LcmStore, text: string): SummaryNode[] | undefined {
  const nodes: SummaryNode[] = [];
  for (const [, id, first, last] of text.matchAll(
    /^\[lcm:summary #(\d+) depth \d+ span (\S+?)\.\.(\S+)\]$/gm,
  )) {
    const node = store.getSummary(Number(id));
    if (node?.firstEntryId !== first || node?.lastEntryId !== last) return undefined;
    nodes.push(node!);
  }
  return nodes.length === 0 ? undefined : nodes;
}

/** Which summaries stand for everything up to `last`, and the text that is still needed
 * in front of them. */
export function summariesFor(
  store: LcmStore,
  { root, front }: Memory,
  span: EntrySpan,
  { mayBeCut, notSaid }: { mayBeCut: boolean; notSaid: ReadonlySet<string> },
): { nodes: SummaryNode[]; span: EntrySpan; front?: Front } {
  if (root !== undefined) {
    const whole = { firstEntryId: root, lastEntryId: span.lastEntryId };
    const nodes = store.frontierAcross(root, span.lastEntryId);
    const isCut = (node: SummaryNode): boolean =>
      node.quality === "mechanical" || node.text.startsWith(TRUNCATED_SUMMARY_PREFIX);
    const isLess = front !== undefined && !front.isOurs && !mayBeCut && nodes.some(isCut);
    // The older text can be made from a cut as well, so then both stay.
    if (isCovered(store, nodes, whole, notSaid)) {
      return { nodes, span: whole, ...(isLess ? { front } : {}) };
    }
  }
  return front === undefined
    ? { nodes: store.frontierAcross(span.firstEntryId, span.lastEntryId), span }
    : {
        nodes: store.frontierAcross(front.keptFrom, span.lastEntryId),
        span: { firstEntryId: front.keptFrom, lastEntryId: span.lastEntryId },
        front,
      };
}

/** The host drops the span for good, so every message in it needs a summary, not
 * only the last one. An undone message is in no history, and no summary tells it. */
export function isCovered(
  store: LcmStore,
  nodes: readonly SummaryNode[],
  span: EntrySpan,
  notSaid: ReadonlySet<string>,
): boolean {
  const held = store.holders(nodes);
  return store
    .messagesInSpan(span.firstEntryId, span.lastEntryId)
    .every(
      ({ id, entryId, removedAt }) =>
        removedAt !== undefined || held.has(id) || notSaid.has(entryId),
    );
}
