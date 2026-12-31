/** Summarizes ahead, while the conversation goes on. At a compaction the harness waits
 * for the summary, and over a long session one request after the other takes minutes and
 * more than one pass may cost. So the old messages get their summaries before, a part at
 * a time, once a session is on its way to a compaction. */

import type { Context } from "@deepseek-ai/cordis";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import {
  type AlignedEntry,
  errorText,
  type FailedBoundary,
  isPassGettingOn,
  type LcmStore,
  runPass,
  shouldKickBoundary,
} from "lossless-core";

import type { CheckpointOptions } from "./checkpoint.ts";
import { inputOfPass, isOurs, missing, nodesOver, tokensOf, toTell } from "./coverage.ts";
import type { Mirror } from "./mirror.ts";
import { modelHost } from "./model-host.ts";
import { wholeSpan } from "./span.ts";

export interface PrepareOptions extends CheckpointOptions {
  /** Share of the way to a compaction after which to begin. At 1 nothing is prepared. */
  readonly prepareAt: number;
}

export interface PrepareDeps {
  readonly ctx: Context;
  readonly mirror: Mirror;
  readonly options: PrepareOptions;
  readonly warn: (text: string) => void;
  readonly record: (row: Record<string, unknown>) => void;
}

/** Where the harness compacts unless it is told otherwise (`compaction-basic`). */
const THRESHOLD_RATIO = 0.9;
const HEADROOM_TOKENS = 32_768;

/** The newest messages can still change what matters, and wait. */
const KEEP_RECENT_TOKENS = 20_000;
/** Less than this is not worth a pass. */
const BATCH_TOKENS = 20_000;
/** In a small window, each of them takes this share of the way at most. */
const SMALL_SHARE = 0.2;
/** What waits has to fit into the one pass that a compaction can wait for. */
const PASS_SHARE = 1 / 3;

interface Prepared {
  running: Promise<void> | undefined;
  readonly stop: AbortController;
  /** The size of the conversation at the last look. A look reads the whole log. */
  lookedAt: number;
  readonly failed: Map<string, FailedBoundary>;
}

export class Preparer {
  readonly #deps: PrepareDeps;
  readonly #sessions = new Map<string, Prepared>();
  readonly #warned = new Set<string>();

  constructor(deps: PrepareDeps) {
    this.#deps = deps;
  }

  /** Every answer says how large the conversation has become. */
  look(session: Session, event: SessionEvent): void {
    if (event.type !== "assistant/message" || event.data.usage === undefined) return;
    const window = session.requestContext()?.contextWindow;
    if (window === undefined) return;
    const limit = Math.min(window * THRESHOLD_RATIO, window - HEADROOM_TOKENS);
    const { prepareAt } = this.#deps.options;
    if (limit <= 0 || prepareAt >= 1) return;
    const usage = event.data.usage;
    const size =
      usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
    const prepared = this.#prepared(session.id);
    if (size < prepareAt * limit) {
      prepared.lookedAt = 0;
      return;
    }
    const most = Math.min(SMALL_SHARE * limit, PASS_SHARE * inputOfPass(this.#deps.options));
    const batch = Math.min(BATCH_TOKENS, most);
    if (prepared.running !== undefined || size < prepared.lookedAt + batch / 2) return;
    prepared.lookedAt = size;
    const recent = Math.min(KEEP_RECENT_TOKENS, most);
    prepared.running = this.#work(session, prepared, { recent, batch }).finally(() => {
      prepared.running = undefined;
    });
  }

  /** Resolves when nothing is being prepared for a session any more. */
  async settled(sessionId: string): Promise<void> {
    await this.#sessions.get(sessionId)?.running;
    this.#sessions.delete(sessionId);
  }

  /** Give up what is being prepared for a session, or for all of them. */
  async stop(sessionId?: string): Promise<void> {
    const ids = sessionId === undefined ? [...this.#sessions.keys()] : [sessionId];
    for (const id of ids) this.#sessions.get(id)?.stop.abort();
    for (const id of ids) await this.settled(id);
  }

  #prepared(sessionId: string): Prepared {
    let prepared = this.#sessions.get(sessionId);
    if (prepared === undefined) {
      prepared = {
        running: undefined,
        stop: new AbortController(),
        lookedAt: 0,
        failed: new Map(),
      };
      this.#sessions.set(sessionId, prepared);
    }
    return prepared;
  }

  /** One pass after the other until only the newest messages wait. Never rejects. */
  async #work(
    session: Session,
    { stop, failed }: Prepared,
    sizes: { readonly recent: number; readonly batch: number },
  ): Promise<void> {
    const { ctx, mirror, options } = this.#deps;
    let from: string | undefined;
    try {
      while (!stop.signal.aborted && ctx.sessions.get(session.id) === session) {
        const store = await mirror.upToDate(session);
        // Another pass is at it, perhaps the one of a compaction.
        if (store === undefined || isPassGettingOn(store)) return;
        const part = nextPart(
          store,
          toTell(
            store,
            wholeSpan(await session.readEvents(), (text) => isOurs(store, text)),
          ).entries,
          { ...sizes, most: inputOfPass(options) },
        );
        if (part === undefined) return;
        from = part.from;
        if (!shouldKickBoundary(failed.get(from), Date.now())) return;
        const outcome = await this.#pass(session, store, part.entries, stop.signal);
        if (!outcome) return;
        failed.delete(from);
      }
    } catch (error) {
      if (stop.signal.aborted) return;
      if (from !== undefined) {
        const attempts = (failed.get(from)?.attempts ?? 0) + 1;
        failed.set(from, { attempts, lastAt: Date.now() });
      }
      this.#warnOnce(
        `The messages of a long session could not be summarized ahead: ${errorText(error)}`,
      );
    }
  }

  async #pass(
    session: Session,
    store: LcmStore,
    entries: readonly AlignedEntry[],
    signal: AbortSignal,
  ): Promise<boolean> {
    const { ctx, options, warn, record } = this.#deps;
    const config = session.requestHeader()?.config;
    if (config === undefined) return false;
    const { provider, model, reasoningEffort } = config;
    const route = {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
    const outcome = await runPass(
      {
        store: () => store,
        host: await modelHost({ ctx, route, sessionId: session.id, signal, warn }, options),
        session: session.id,
        record,
      },
      entries,
      {
        targetTokens: options.summaryTokens,
        summarizer: options,
        stage: "async",
        signal,
        refuseCuts: true,
      },
    );
    return outcome.kind === "stored";
  }

  #warnOnce(text: string): void {
    if (this.#warned.has(text)) return;
    this.#warned.add(text);
    this.#deps.warn(text);
  }
}

/** The messages for the next pass: everything up to the last one that it summarizes, the
 * oldest first. Undefined when what waits is not worth one. */
function nextPart(
  store: LcmStore,
  entries: readonly AlignedEntry[],
  { recent, batch, most }: { recent: number; batch: number; most: number },
): { entries: readonly AlignedEntry[]; from: string } | undefined {
  let end = entries.length;
  for (let kept = 0; end > 0 && kept < recent; end -= 1) kept += tokensOf([entries[end - 1]!]);
  const old = entries.slice(0, end);
  const waiting = missing(store, old, nodesOver(store, old));
  const [first] = waiting;
  if (first === undefined || tokensOf(waiting) < batch) return undefined;
  let last = first;
  let size = 0;
  for (const entry of waiting) {
    size += tokensOf([entry]);
    // A single message can be larger than a pass. The engine shortens it.
    if (size > most && entry !== first) break;
    last = entry;
  }
  return { entries: old.slice(0, old.indexOf(last) + 1), from: first.entryId };
}
