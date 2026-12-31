/** The summarizer calls, sent through the harness: its providers, its logins, its limits. */

import type { Context } from "@deepseek-ai/cordis";
import type { FinishReason, GenerateOptions, StreamChunk, TokenUsage } from "@deepseek-ai/dsh-llm";
import {
  type CompletionRequest,
  errorText,
  type ModelAnswer,
  type ModelHost,
  type ModelRef,
  type SummarizerOptions,
  type Usage,
} from "lossless-core";

declare module "@deepseek-ai/dsh-llm" {
  interface LlmRequestPurposeMap {
    /** One part of a conversation, summarized for the sidecar. Not `compaction`: that
     * is what the harness asks for, and what the checkpoint answers. */
    "lossless-summary": true;
  }
}

/** A model as the harness names it, with the effort that the conversation runs at. */
export type Route = Pick<GenerateOptions, "provider" | "model" | "reasoningEffort">;

export interface CallsOf {
  readonly ctx: Context;
  /** The model that the harness would have asked, used where the option says `auto`. */
  readonly route: Route;
  readonly sessionId: GenerateOptions["sessionId"];
  readonly signal: AbortSignal | undefined;
  readonly warn: (text: string) => void;
}

/** The host for one pass. The engine asks for its models without waiting, and the
 * harness has to look them up, so that happens here. A model that the harness does not
 * know is left out, and the engine says so. */
export async function modelHost(
  { ctx, route, sessionId, signal, warn }: CallsOf,
  options: SummarizerOptions,
): Promise<ModelHost<Route>> {
  const refs = new Map<string, ModelRef<Route>>();
  const add = async (wanted: Route): Promise<void> => {
    const { reasoning } = await ctx.llm.resolveModelInfo(wanted.provider, wanted.model, signal);
    refs.set(keyOf(wanted), {
      key: keyOf(wanted),
      // A model that thinks first spends its output on that too, and gets room for it.
      reasoning: reasoning?.efforts.some((effort) => effort.id !== "off") === true,
      model: wanted,
    });
  };
  await add(route);
  for (const name of [options.summarizer ?? []].flat()) {
    const slash = name.indexOf("/");
    if (slash <= 0 || refs.has(name)) continue;
    await add({ provider: name.slice(0, slash), model: name.slice(slash + 1) }).catch(() => {});
  }
  return {
    notices: { kind: "ui", notify: warn },
    session: () => refs.get(keyOf(route)),
    find: ({ provider, id }) => refs.get(`${provider}/${id}`),
    complete: (ref, request) => complete(ctx, ref.model, request, { sessionId, signal }),
  };
}

function keyOf({ provider, model }: Route): string {
  return `${provider}/${model}`;
}

async function complete(
  ctx: Context,
  route: Route,
  request: CompletionRequest,
  call: Pick<CallsOf, "sessionId" | "signal">,
): Promise<ModelAnswer> {
  const texts = new Map<number, string>();
  let usage: TokenUsage | undefined;
  let finish: FinishReason | undefined;
  const failed = (reason: string, more: { capped?: boolean; unanswered?: boolean } = {}) => ({
    outcome: "failed" as const,
    reason,
    capped: false,
    ...more,
    stop: finish?.kind ?? "error",
    usage: usageOf(usage),
  });
  try {
    const stream: AsyncIterable<StreamChunk> = ctx.llm.stream({
      ...route,
      messages: [{ role: "user", content: [{ type: "text", text: request.prompt }] }],
      maxTokens: request.maxTokens,
      purpose: "lossless-summary",
      ...(call.sessionId === undefined ? {} : { sessionId: call.sessionId }),
      ...(call.signal === undefined ? {} : { signal: call.signal }),
    });
    for await (const chunk of untilAborted(stream, call.signal)) {
      if (chunk.type === "text-delta") {
        texts.set(chunk.index, (texts.get(chunk.index) ?? "") + chunk.text);
      } else if (chunk.type === "block-end" && chunk.block.type === "text") {
        texts.set(chunk.index, chunk.block.text);
      } else if (chunk.type === "usage") usage = chunk.usage;
      else if (chunk.type === "finish") finish = chunk.reason;
    }
  } catch (error) {
    return failed(errorText(error));
  }
  switch (finish?.kind) {
    case "stop":
      return {
        outcome: "answer",
        text: [...texts.values()].join("\n"),
        stop: finish.kind,
        usage: usageOf(usage),
      };
    case "max-tokens":
      return failed("the summary was cut off at the output limit", { capped: true });
    case "error":
    case "aborted": {
      const { code, message } = finish.failure;
      // The harness waited for a sign of life until its own limit.
      return failed(`${code}: ${message}`, code === "TIMEOUT" ? { unanswered: true } : {});
    }
    default:
      return failed(`the model ended with ${finish?.kind ?? "nothing"} instead of a summary`);
  }
}

/** Ends with the signal, also when the provider does not look at it. Unloading the
 * plugin and ending the harness wait for this. */
async function* untilAborted<T>(
  stream: AsyncIterable<T>,
  signal: AbortSignal | undefined,
): AsyncIterable<T> {
  if (signal === undefined) return yield* stream;
  signal.throwIfAborted();
  const chunks = stream[Symbol.asyncIterator]();
  let stop = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason as Error);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    for (;;) {
      const next = await Promise.race([chunks.next(), aborted]);
      if (next.done === true) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", stop);
    // Not awaited: a provider that hangs would hang here as well.
    void Promise.resolve(chunks.return?.()).catch(() => {});
  }
}

/** The harness counts tokens and does not price them. */
function usageOf(usage: TokenUsage | undefined): Usage | undefined {
  if (usage === undefined) return undefined;
  const { inputTokens: input, outputTokens: output } = usage;
  const [cacheRead, cacheWrite] = [usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0];
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: usage.totalTokens ?? input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
