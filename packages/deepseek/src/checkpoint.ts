/** Answers the harness when it asks for a summary to compact with. The harness decides
 * when and what to compact, keeps its own recent messages beside the summary, checks that
 * the result is smaller, and writes it. Only the text comes from here: the summaries that
 * the sidecar has of these messages, and those that are still missing, written now.
 *
 * Whatever goes wrong here, the harness summarizes by itself as if the plugin were not
 * there. */

import { createHash } from "node:crypto";

import type { Context } from "@deepseek-ai/cordis";
// Types only: they name the purpose of the harness's own request for a summary.
import type {} from "@deepseek-ai/dsh-compaction-basic";
import type { GenerateOptions, RequestMessage, StreamChunk } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import {
  type AlignedEntry,
  errorText,
  estimateTokens,
  type LcmStore,
  makeRedactConfigAdapter,
  renderableFrontier,
  renderSummaries,
  runPass,
  type SummarizerOptions,
  SUMMARIZER_PASS_TOKENS,
  type SummaryNode,
} from "lossless-core";

import type { Mirror } from "./mirror.ts";
import { modelHost } from "./model-host.ts";
import { checkpointSpan } from "./span.ts";

export interface CheckpointOptions extends SummarizerOptions {
  /** Tokens that the summaries of a checkpoint may take together. */
  readonly summaryTokens: number;
}

export interface CheckpointDeps {
  readonly ctx: Context;
  readonly mirror: Mirror;
  readonly options: CheckpointOptions;
  readonly warn: (text: string) => void;
  readonly record: (row: Record<string, unknown>) => void;
}

/** Part of the budget of a pass that its input may take. The answers need the rest. */
const INPUT_SHARE = 0.7;

const redact = makeRedactConfigAdapter({});

type Next = () => AsyncIterable<StreamChunk>;

/** The listener for `llm/stream`. Every other request passes untouched. */
export function checkpoints(
  deps: CheckpointDeps,
): (options: GenerateOptions, next: Next) => AsyncIterable<StreamChunk> {
  return (options, next) =>
    options.purpose === "compaction" ? answered(deps, options, next) : next();
}

async function* answered(
  deps: CheckpointDeps,
  options: GenerateOptions,
  next: Next,
): AsyncIterable<StreamChunk> {
  let outcome: Outcome;
  try {
    outcome = await write(deps, options);
  } catch (error) {
    if (options.signal?.aborted === true) outcome = { reason: "aborted" };
    // The session was closed, or the plugin was reloaded. That is not a fault.
    else if (error instanceof StoreClosed) outcome = { reason: "store-closed" };
    else outcome = { reason: "failed", error };
  }
  const { text, error, ...row } = outcome;
  deps.record({
    kind: "checkpoint",
    session: options.sessionId,
    action: text === undefined ? "harness" : "lossless",
    ...row,
    ...(error === undefined ? {} : { error: errorText(error) }),
  });
  if (text !== undefined) yield* chunksOf(text);
  // Nobody waits for the answer any more, so nobody should pay for one.
  else if (options.signal?.aborted === true) yield aborted();
  else yield* next();
}

class StoreClosed extends Error {}

interface Outcome {
  readonly text?: string;
  /** Why the harness has to do it. */
  readonly reason?: string;
  readonly error?: unknown;
  readonly messages?: number;
  readonly summaryIds?: readonly number[];
  /** Whether summaries were missing and had to be written while the harness waited. */
  readonly waited?: boolean;
}

async function write(deps: CheckpointDeps, options: GenerateOptions): Promise<Outcome> {
  const session =
    options.sessionId === undefined ? undefined : deps.ctx.sessions.get(options.sessionId);
  if (session === undefined) return { reason: "unknown-session" };
  const store = await deps.mirror.upToDate(session);
  if (store === undefined) return { reason: "not-stored" };
  try {
    return await writeFrom(deps, options, session, store);
  } catch (error) {
    throw store.isClosed ? new StoreClosed() : error;
  }
}

async function writeFrom(
  deps: CheckpointDeps,
  options: GenerateOptions,
  session: Session,
  store: LcmStore,
): Promise<Outcome> {
  const span = checkpointSpan(session, await session.readEvents(), options.messages, (summary) =>
    isOurs(store, summary),
  );
  if (typeof span === "string") return { reason: span };

  // The own summaries are better than one that somebody else wrote over the same
  // messages. Without them that one stays, instead of being paid for a second time.
  const { foreign } = span;
  const all = foreign === undefined ? span.entries : [...foreign.entries, ...span.entries];
  const isHeld = foreign !== undefined && missing(store, all, nodesOver(store, all)).length === 0;
  const entries = foreign === undefined || isHeld ? all : span.entries;
  const before = foreign === undefined || isHeld ? "" : redact(foreign.text);
  if (entries.length === 0) return { reason: "nothing-new" };

  const absent = missing(store, entries, nodesOver(store, entries));
  if (absent.length > 0) {
    const { summaryTokens, summarizerTokensPerPass = SUMMARIZER_PASS_TOKENS } = deps.options;
    const size = tokensOf(entries);
    // One call of the harness costs less than several over so little.
    if (size < 2 * summaryTokens) return { reason: "small" };
    // Beyond its budget a pass cuts instead of summarizing. The harness can do better.
    if (tokensOf(absent) > INPUT_SHARE * summarizerTokensPerPass) return { reason: "too-much" };
    const { provider, model, reasoningEffort, sessionId, signal } = options;
    const route = {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
    const calls = { ctx: deps.ctx, route, sessionId, signal, warn: deps.warn };
    await runPass(
      {
        store: () => store,
        host: await modelHost(calls, deps.options),
        session: session.id,
        record: deps.record,
      },
      entries,
      {
        targetTokens: summaryTokens,
        summarizer: deps.options,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    // The pass ends quietly then, and every look into the store would fail.
    if (store.isClosed) throw new StoreClosed();
    if (missing(store, entries, nodesOver(store, entries)).length > 0) {
      return { reason: "not-covered" };
    }
  }

  const { applied } = renderableFrontier(
    nodesOver(store, entries),
    deps.options.summaryTokens,
    redact,
  );
  const text = [before, renderSummaries(applied)].filter((part) => part !== "").join("\n\n");
  // The harness refuses a checkpoint that saves nothing.
  if (estimateTokens(text) >= tokensIn(options.messages) / 2) return { reason: "not-smaller" };
  store.setNote(noteOf(text), "1");
  return {
    text,
    messages: entries.length,
    summaryIds: applied.map((node) => node.id),
    waited: absent.length > 0,
  };
}

/** The summaries that tell of these messages, also those that reach beyond them. */
function nodesOver(store: LcmStore, entries: readonly AlignedEntry[]): SummaryNode[] {
  const [first, last] = [entries[0], entries.at(-1)];
  if (first === undefined || last === undefined) return [];
  return store.frontierAcross(first.entryId, last.entryId);
}

/** The messages that none of these summaries holds. The harness drops all of them, so a
 * single one is a hole in the memory. */
function missing(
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

function tokensOf(entries: readonly AlignedEntry[]): number {
  return entries.reduce((sum, entry) => sum + estimateTokens(entry.text), 0);
}

/** What the messages of a request take, without the prompt and the question at its end. */
function tokensIn(messages: readonly RequestMessage[]): number {
  return messages
    .slice(0, -1)
    .filter((message) => message.role !== "system")
    .reduce((sum, message) => sum + estimateTokens(JSON.stringify(message.content)), 0);
}

/** Every text that was handed out is noted, so that its checkpoint is known again. The
 * text alone does not tell: a model can copy the marks of a summary into its own. */
function isOurs(store: LcmStore, summary: string): boolean {
  return store.note(noteOf(summary)) !== undefined;
}

function noteOf(summary: string): string {
  return `checkpoint:${createHash("sha256").update(summary).digest("hex")}`;
}

function aborted(): StreamChunk {
  const failure = { message: "the compaction was cancelled", code: "ABORTED" as const };
  return { type: "finish", reason: { kind: "aborted", failure } };
}

function chunksOf(text: string): StreamChunk[] {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}
