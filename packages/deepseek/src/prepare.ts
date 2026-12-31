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
import { inputOfPass, isOurs, missing, nodesOver, tokensOf, toTell, wasLeft } from "./coverage.ts";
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

const ANY = "";

interface Prepared {
  readonly session: Session;
  /** Compactions of this session that wait for a summary now. */
  held: number;
  /** It waits for the summaries of another session. */
  isWaiting: boolean;
  running: Promise<void> | undefined;
  readonly stop: AbortController;
  /** The size of the conversation at the last look. A look reads the whole log. */
  lookedAt: number;
  /** What no summarizer could summarize, and when: messages, and `ANY` for a whole part. */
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
    if (limit <= 0 || prepareAt >= 1 || this.#endsSoon()) return;
    const usage = event.data.usage;
    const size =
      usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
    const prepared = this.#prepared(session);
    if (size < prepareAt * limit) {
      prepared.lookedAt = 0;
      return;
    }
    const most = Math.min(SMALL_SHARE * limit, PASS_SHARE * inputOfPass(this.#deps.options));
    const batch = Math.min(BATCH_TOKENS, most);
    if (prepared.running !== undefined || prepared.held > 0 || size < prepared.lookedAt + batch / 2)
      return;
    prepared.lookedAt = size;
    const recent = Math.min(KEEP_RECENT_TOKENS, most);
    prepared.running = this.#work(session, prepared, { recent, batch }).finally(() => {
      prepared.running = undefined;
    });
  }

  /** A compaction waits. The running part is finished, since it needs that one too, and no
   * other begins until the returned function is called. */
  hold(sessionId: string): () => void {
    const prepared = this.#sessions.get(sessionId);
    if (prepared === undefined) return () => {};
    prepared.held += 1;
    return () => {
      prepared.held -= 1;
    };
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

  /** `dsh --profile headless` ends with its answer. What is summarized then is paid for and
   * lost, and the next run pays again. */
  #endsSoon(): boolean {
    return this.#deps.ctx.get("headlessStartup" as never) !== undefined;
  }

  #prepared(session: Session): Prepared {
    let prepared = this.#sessions.get(session.id);
    if (prepared === undefined) {
      prepared = {
        session,
        held: 0,
        isWaiting: false,
        running: undefined,
        stop: new AbortController(),
        lookedAt: 0,
        failed: new Map(),
      };
      this.#sessions.set(session.id, prepared);
    }
    return prepared;
  }

  /** A subagent or a fork begins just when its origin is being summarized. Both would pay
   * for the same messages, so the copy waits and takes over what the origin gets. Of
   * several copies of one session, the first one pays and the others wait for it. */
  async #afterOrigin(session: Session, prepared: Prepared): Promise<void> {
    const { mirror } = this.#deps;
    const isBusy = (one: Prepared): boolean =>
      one.running !== undefined && !one.isWaiting && one !== prepared;
    const others = (): Prepared[] => [...this.#sessions.values()].filter(isBusy);
    // What it has copied is known once it is read.
    if (others().length === 0 || (await mirror.upToDate(session)) === undefined) return;
    const origin = others().find((one) => mirror.isCopyOf(session, one.session));
    if (origin === undefined) return;
    prepared.isWaiting = true;
    await origin.running;
    prepared.isWaiting = false;
    await mirror.inheritMore(session, origin.session);
  }

  /** One pass after the other until only the newest messages wait. Never rejects. */
  async #work(
    session: Session,
    prepared: Prepared,
    sizes: { readonly recent: number; readonly batch: number },
  ): Promise<void> {
    const { ctx, mirror, options } = this.#deps;
    const { stop, failed } = prepared;
    const isResting = (entry: AlignedEntry): boolean =>
      !shouldKickBoundary(failed.get(entry.entryId), Date.now());
    let tried: { store: LcmStore; entries: readonly AlignedEntry[]; absent: number } | undefined;
    try {
      await this.#afterOrigin(session, prepared);
      while (
        !stop.signal.aborted &&
        prepared.held === 0 &&
        ctx.sessions.get(session.id) === session
      ) {
        const store = await mirror.upToDate(session);
        // Another pass is at it, perhaps the one of a compaction.
        if (store === undefined || isPassGettingOn(store)) return;
        if (!shouldKickBoundary(failed.get(ANY), Date.now())) return;
        const span = wholeSpan(await session.readEvents(), (text) => isOurs(store, text));
        const most = inputOfPass(options);
        const part =
          nextPart(store, toTell(store, span).entries, isResting, { ...sizes, most }) ??
          // Then what the harness had to summarize, so that ours can take its place.
          (span.foreign !== undefined && wasLeft(store, span)
            ? nextPart(store, span.foreign.entries, isResting, { recent: 0, batch: 1, most })
            : undefined);
        if (part === undefined) return;
        const absent = missing(store, part, nodesOver(store, part)).length;
        tried = { store, entries: part, absent };
        if (!(await this.#pass(session, store, part, stop.signal))) return;
        failed.delete(ANY);
      }
    } catch (error) {
      if (stop.signal.aborted) return;
      if (tried !== undefined && !tried.store.isClosed) {
        const { store, entries, absent } = tried;
        const left = missing(store, entries, nodesOver(store, entries));
        // A message that no model can summarize must not hold up those behind it.
        for (const { entryId } of left) fail(failed, entryId);
        if (left.length < absent) failed.delete(ANY);
        else fail(failed, ANY);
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

function fail(failed: Map<string, FailedBoundary>, entryId: string): void {
  const attempts = (failed.get(entryId)?.attempts ?? 0) + 1;
  failed.set(entryId, { attempts, lastAt: Date.now() });
}

/** The messages for the next pass: everything up to the last one that it summarizes, the
 * oldest first. Behind messages that could not be summarized just now, it begins after
 * them. Undefined when what waits is not worth one. */
function nextPart(
  store: LcmStore,
  entries: readonly AlignedEntry[],
  isResting: (entry: AlignedEntry) => boolean,
  { recent, batch, most }: { recent: number; batch: number; most: number },
): readonly AlignedEntry[] | undefined {
  let end = entries.length;
  for (let kept = 0; end > 0 && kept < recent; end -= 1) kept += tokensOf([entries[end - 1]!]);
  const old = entries.slice(0, end);
  const absent = missing(store, old, nodesOver(store, old));
  const lastResting = absent.findLast(isResting);
  const start = lastResting === undefined ? 0 : old.indexOf(lastResting) + 1;
  const waiting = absent.slice(lastResting === undefined ? 0 : absent.indexOf(lastResting) + 1);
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
  return old.slice(start, old.indexOf(last) + 1);
}
