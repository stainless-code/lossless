/** What the summaries of a sidecar tell of a conversation, and what they do not. */

import { createHash } from "node:crypto";

import {
  type AlignedEntry,
  estimateTokens,
  type LcmStore,
  makeRedactConfigAdapter,
  renderableFrontier,
  renderSummaries,
  SUMMARIZER_PASS_TOKENS,
  type SummarizerOptions,
  type SummaryNode,
} from "lossless-core";

import type { CheckpointSpan } from "./span.ts";

export const redact = makeRedactConfigAdapter({});

/** Part of the budget of a pass that its input may take. The answers need the rest. */
const INPUT_SHARE = 0.7;

export function inputOfPass(options: SummarizerOptions): number {
  return INPUT_SHARE * (options.summarizerTokensPerPass ?? SUMMARIZER_PASS_TOKENS);
}

/** The messages that our summaries have to tell of, and the text that stands for those
 * before them. Own summaries are better than one that somebody else wrote over the same
 * messages. Without them that one stays, instead of being paid for a second time. */
export function toTell(
  store: LcmStore,
  { foreign, entries }: CheckpointSpan,
): { entries: AlignedEntry[]; before: string } {
  if (foreign === undefined) return { entries, before: "" };
  const isHeld = missing(store, foreign.entries, nodesOver(store, foreign.entries)).length === 0;
  return isHeld
    ? { entries: [...foreign.entries, ...entries], before: "" }
    : { entries, before: redact(foreign.text) };
}

const LEFT = "left-to-harness";

/** The harness writes a summary up to this message, because ours had none to give. */
export function noteLeft(store: LcmStore, last: AlignedEntry | undefined): void {
  if (last !== undefined && !store.isClosed) store.setNote(LEFT, last.entryId);
}

/** Whether a summary of somebody else stands there only because ours was missing then. One
 * from before the installation stays instead, or its messages would be paid for twice. */
export function wasLeft(store: LcmStore, { foreign }: CheckpointSpan): boolean {
  const last = foreign?.entries.at(-1);
  return last !== undefined && store.note(LEFT) === last.entryId;
}

/** The summaries that tell of these messages, also those that reach beyond them. */
export function nodesOver(store: LcmStore, entries: readonly AlignedEntry[]): SummaryNode[] {
  const [first, last] = [entries[0], entries.at(-1)];
  if (first === undefined || last === undefined) return [];
  return store.frontierAcross(first.entryId, last.entryId);
}

/** The messages that none of these summaries holds. The harness drops all of them, so a
 * single one is a hole in the memory. */
export function missing(
  store: LcmStore,
  entries: readonly AlignedEntry[],
  nodes: readonly SummaryNode[],
): AlignedEntry[] {
  const held = store.holders(nodes);
  const rows = store.rowsOf(entries.map((entry) => entry.entryId));
  return entries.filter((entry) => {
    const row = rows.get(entry.entryId);
    return row === undefined || !held.has(row);
  });
}

/** The text of these summaries, or undefined when they are over twice the budget. The engine
 * would shorten the older ones to a line then. The harness drops the messages, so that
 * line would be all that the model still knows of them. */
export function textOfAll(nodes: readonly SummaryNode[], budget: number): string | undefined {
  const { applied } = renderableFrontier(nodes, budget, redact);
  return applied.some((node) => node.tier === "stub") ? undefined : renderSummaries(applied);
}

export function tokensOf(entries: readonly AlignedEntry[]): number {
  return entries.reduce((sum, entry) => sum + estimateTokens(entry.text), 0);
}

/** Every text that was handed out is noted, so that its checkpoint is known again. The
 * text alone does not tell: a model can copy the marks of a summary into its own. */
export function isOurs(store: LcmStore, summary: string): boolean {
  return store.note(noteOf(summary)) !== undefined;
}

export function markAsOurs(store: LcmStore, text: string): void {
  store.setNote(noteOf(text), "1");
}

function noteOf(summary: string): string {
  return `checkpoint:${createHash("sha256").update(summary).digest("hex")}`;
}
