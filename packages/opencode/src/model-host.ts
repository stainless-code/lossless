/** The `ModelHost` seam over the plugin's `generate.text`. The host's call takes
 * no options, so the core's `maxTokens` request is not forwarded and the host
 * decides the cap from its own model limits. It returns text alone, so `usage`
 * is estimated from characters and a cut answer cannot be told from a complete
 * one: `usage.estimated` says so, `stop` stays `unknown` because the host named
 * no stop reason, and `capped` stays false. The estimate keeps the summarizer
 * budget and metrics populated without claiming a billed figure. */

import {
  modelKey,
  tokensFromChars,
  type CompletionRequest,
  type ModelAnswer,
  type ModelHost,
  type ModelRef as CoreModelRef,
  type Usage,
} from "lossless-core";

import type { ModelInfo, ModelRef, OpencodeContext } from "./host.ts";
import type { SummarizerOptions } from "./summarizer.ts";

export { modelKey };

/** The catalogue a `summarizer` option is looked up in, or nothing when the
 * option names no model. Read when a pass starts: at plugin setup the host does
 * not list every configured provider yet. */
export async function summarizerCatalogue(
  ctx: OpencodeContext,
  options: SummarizerOptions,
): Promise<readonly ModelInfo[]> {
  const named = [options.summarizer ?? []].flat().some((entry) => entry.includes("/"));
  if (!named || ctx.model === undefined) return [];
  return ctx.model.list().then(
    (catalogue) => catalogue.data,
    () => [],
  );
}

/** A `ModelHost` over the OpenCode plugin context. `session` is the model the
 * session last ran under. `find` takes the host's own spelling, where a variant
 * follows the model after `#`. */
export function opencodeModelHost(
  ctx: OpencodeContext,
  current: ModelRef,
  catalogue: readonly ModelInfo[] = [],
): ModelHost<ModelRef> {
  return {
    // A server plugin cannot show a message, so a notice goes where the plugin's
    // other startup lines go.
    notices: { kind: "ui", notify: (text) => console.warn(text) },
    session: () => refOf(current),
    find: (requested) => {
      const [id, variantName] = requested.id.split("#");
      const named = variantName?.trim() || undefined;
      const info = catalogue.find(
        (candidate) => candidate.providerID === requested.provider && candidate.id === id,
      );
      if (info === undefined) return undefined;
      // The host refuses a variant it does not know, on every call. It takes
      // `default` for every model, without listing it.
      const variants = info.variants?.map((variant) => variant.id);
      const known = named === undefined || named === "default" || variants?.includes(named);
      if (variants && !known) return undefined;
      const running = current.providerID === info.providerID && current.id === info.id;
      const variant = named ?? (running ? current.variant : undefined);
      const ref = refOf({
        providerID: info.providerID,
        id: info.id,
        ...(variant === undefined ? {} : { variant }),
      });
      // A chain drops a second entry with the same key, and two variants of one
      // model are two entries. The running variant is the session model itself.
      const other = named !== undefined && !(running && named === current.variant);
      return other ? { ...ref, key: `${ref.key}#${named}` } : ref;
    },
    complete: (ref, request) => complete(ctx, ref, request),
  };
}

function refOf(model: ModelRef): CoreModelRef<ModelRef> {
  return { key: modelKey(model), reasoning: false, model };
}

/** The estimate uses the engine counter, because this host reports no usage.
 * Cost stays zero because this host does not price the call. */
function estimateUsage(prompt: string, text: string): Usage {
  const input = tokensFromChars(prompt.length);
  const output = tokensFromChars(text.length);
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    estimated: true,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** How the host names its three limits: for the first sign of an answer, for the next
 * part of it, and for all of it. A connection that fails reads differently. */
const HOST_GAVE_UP = /^timed out waiting for (response|the response)\b/i;

async function complete(
  ctx: OpencodeContext,
  ref: CoreModelRef<ModelRef>,
  request: CompletionRequest,
): Promise<ModelAnswer> {
  if (ctx.generate === undefined) {
    return {
      outcome: "failed",
      reason: "the host context exposes no generate.text",
      capped: false,
      stop: "error",
      usage: undefined,
    };
  }
  try {
    const answer = await ctx.generate.text({
      prompt: request.prompt,
      model: ref.model,
    });
    return {
      outcome: "answer",
      text: answer.text,
      stop: "unknown",
      usage: estimateUsage(request.prompt, answer.text),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      outcome: "failed",
      reason,
      capped: false,
      ...(HOST_GAVE_UP.test(reason) ? { unanswered: true } : {}),
      stop: "error",
      usage: undefined,
    };
  }
}
