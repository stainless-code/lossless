/** Answers the harness when it asks for a summary to compact with. The harness decides
 * when and what to compact, keeps its own recent messages beside the summary, checks that
 * the result is smaller, and writes it. Only the text comes from here: the summaries that
 * the sidecar has of these messages, and those that are still missing, written now.
 *
 * Whatever goes wrong here, the harness summarizes by itself as if the plugin were not
 * there. */

import type { Context } from "@deepseek-ai/cordis";
// Types only: they name the purpose of the harness's own request for a summary.
import type {} from "@deepseek-ai/dsh-compaction-basic";
import type { GenerateOptions, RequestMessage, StreamChunk } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import {
  errorText,
  estimateTokens,
  type LcmStore,
  otherPassEnded,
  runPass,
  type SummarizerOptions,
} from "lossless-core";

import {
  inputOfPass,
  isOurs,
  markAsOurs,
  missing,
  nodesOver,
  noteLeft,
  textOfAll,
  tokensOf,
  toTell,
} from "./coverage.ts";
import type { Mirror } from "./mirror.ts";
import { keyOf, modelHost, type Route } from "./model-host.ts";
import { checkpointSpan } from "./span.ts";
import { howToRead } from "./tools.ts";

export interface CheckpointOptions extends SummarizerOptions {
  /** Tokens that the summaries of a checkpoint should take together. Up to four times as many
   * are handed over. */
  readonly summaryTokens: number;
}

export interface CheckpointDeps {
  readonly ctx: Context;
  readonly mirror: Mirror;
  readonly options: CheckpointOptions;
  readonly warn: (text: string) => void;
  readonly record: (row: Record<string, unknown>) => void;
  /** Nothing more is prepared for this session until the returned function is called. */
  readonly hold: (sessionId: string) => () => void;
}

type Next = () => AsyncIterable<StreamChunk>;

/** The listener for `llm/stream`. Every other request passes untouched. */
export function checkpoints(
  deps: CheckpointDeps,
): (options: GenerateOptions, next: Next) => AsyncIterable<StreamChunk> {
  const rest = new Rest();
  return (options, next) =>
    options.purpose === "compaction" ? answered(deps, rest, options, next) : next();
}

/** A summarizer that is silent holds up a compaction for as long as the harness waits
 * for a sign of life, by default two times five minutes. After that the harness is
 * asked at once for a while. One that says why it fails is asked again. */
class Rest {
  readonly #until = new Map<string, number>();

  isResting(route: Route): boolean {
    return Date.now() < (this.#until.get(keyOf(route)) ?? 0);
  }

  answered(route: Route): void {
    this.#until.delete(keyOf(route));
  }

  wasSilent(route: Route): void {
    this.#until.set(keyOf(route), Date.now() + REST_MS);
  }
}
const REST_MS = 60 * 60_000;

async function* answered(
  deps: CheckpointDeps,
  rest: Rest,
  options: GenerateOptions,
  next: Next,
): AsyncIterable<StreamChunk> {
  let outcome: Outcome;
  try {
    outcome = await write(deps, rest, options);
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

async function write(deps: CheckpointDeps, rest: Rest, options: GenerateOptions): Promise<Outcome> {
  const session =
    options.sessionId === undefined ? undefined : deps.ctx.sessions.get(options.sessionId);
  if (session === undefined) return { reason: "unknown-session" };
  const letGo = deps.hold(session.id);
  try {
    const store = await deps.mirror.upToDate(session);
    if (store === undefined) return { reason: "not-stored" };
    try {
      return await writeFrom(deps, rest, options, session, store);
    } catch (error) {
      throw store.isClosed ? new StoreClosed() : error;
    }
  } finally {
    letGo();
  }
}

async function writeFrom(
  deps: CheckpointDeps,
  rest: Rest,
  options: GenerateOptions,
  session: Session,
  store: LcmStore,
): Promise<Outcome> {
  const span = checkpointSpan(session, await session.readEvents(), options.messages, (summary) =>
    isOurs(store, summary),
  );
  if (typeof span === "string") return { reason: span };

  // One that prepares ahead may be writing just what is missing.
  await otherPassEnded(store, options.signal);
  if (store.isClosed) throw new StoreClosed();
  const { entries, before } = toTell(store, span);
  if (entries.length === 0) return { reason: "nothing-new" };
  /** The harness writes this one, and ours can take its place later. */
  const leave = (reason: string): Outcome => {
    noteLeft(store, entries.at(-1));
    return { reason };
  };

  const { summaryTokens } = deps.options;
  const absent = missing(store, entries, nodesOver(store, entries));
  // Several parts that were prepared one by one can be too much together.
  const hasToAsk =
    absent.length > 0 || textOfAll(nodesOver(store, entries), summaryTokens) === undefined;
  if (hasToAsk) {
    const size = tokensOf(entries);
    // One call of the harness costs less than several over so little.
    if (absent.length > 0 && size < 2 * summaryTokens) return { reason: "small" };
    // Beyond its budget a pass cuts instead of summarizing. The harness can do better.
    if (tokensOf(absent) > inputOfPass(deps.options)) return { reason: "too-much" };
    const { provider, model, reasoningEffort, sessionId, signal } = options;
    const route = {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
    if (rest.isResting(route)) return leave("resting");
    let isSilent = false;
    const onSilence = (): void => {
      isSilent = true;
    };
    const calls = { ctx: deps.ctx, route, sessionId, signal, warn: deps.warn, onSilence };
    try {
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
          refuseCuts: true,
          ...(signal === undefined ? {} : { signal }),
        },
      );
      rest.answered(route);
    } catch (error) {
      if (signal?.aborted !== true) {
        if (isSilent) rest.wasSilent(route);
        noteLeft(store, entries.at(-1));
      }
      throw error;
    }
    // The pass ends quietly then, and every look into the store would fail.
    if (store.isClosed) throw new StoreClosed();
    if (missing(store, entries, nodesOver(store, entries)).length > 0) {
      return leave("not-covered");
    }
  }

  const nodes = nodesOver(store, entries);
  // `textOfAll` allows twice what it is given, so this is four times the budget. Summaries of
  // different depths cannot be merged, and are often more than twice as long together. They
  // are paid for, and still far shorter than what they stand for.
  const summaries = textOfAll(nodes, summaryTokens) ?? textOfAll(nodes, 2 * summaryTokens);
  if (summaries === undefined) return leave("too-long");
  const howTo = howToRead(
    (options.tools ?? []).map((tool) => tool.name),
    systemPromptOf(options),
  );
  const text = [before, howTo ?? "", summaries].filter((part) => part !== "").join("\n\n");
  // The harness refuses a checkpoint that saves nothing.
  if (estimateTokens(text) >= tokensIn(options.messages) / 2) return { reason: "not-smaller" };
  markAsOurs(store, text);
  return {
    text,
    messages: entries.length,
    summaryIds: nodes.map((node) => node.id),
    waited: hasToAsk,
  };
}

function systemPromptOf({ system = "", messages }: Pick<GenerateOptions, "system" | "messages">) {
  const said = messages.flatMap((one) =>
    one.role === "system" ? [JSON.stringify(one.content)] : [],
  );
  return [system, ...said].join("\n");
}

/** What the messages of a request take, without the prompt and the question at its end. */
function tokensIn(messages: readonly RequestMessage[]): number {
  return messages
    .slice(0, -1)
    .filter((message) => message.role !== "system")
    .reduce((sum, message) => sum + estimateTokens(JSON.stringify(message.content)), 0);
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
