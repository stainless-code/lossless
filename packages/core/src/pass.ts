/** One pass over messages that the store holds, for an adapter that brings its own model
 * calls. A session has one pass at a time, a pass that no model answered stores nothing,
 * and one whose store is closed ends quietly. */

import type { AlignedEntry } from "./assembly.ts";
import {
  type CompactionInput,
  runCompaction,
  type CompactionOutcome,
} from "./compaction-engine.ts";
import type { ModelHost } from "./host.ts";
import { makeLlm } from "./llm.ts";
import type { MetricsSink } from "./metrics.ts";
import { errorText } from "./redact.ts";
import { normalizeRole, type LcmStore } from "./store.ts";
import { makeRedactConfigAdapter } from "./util/redact.ts";
import { summarizerConfig, type SummarizerOptions } from "./util/summarizer-config.ts";

export interface PassDeps<Model> {
  /** The sidecar that holds this session's history. */
  readonly store: () => LcmStore;
  /** Every summarizer call goes through it. */
  readonly host: ModelHost<Model>;
  readonly session: string;
  /** Diagnostic sink. Without one a pass leaves no metrics. */
  readonly record?: (row: Record<string, unknown>) => void;
}

/** Which regime started this pass: a command is `direct`, one that prepares ahead is
 * `async`, and one that a compaction waits for is `blocking`. */
export type PassStage = "blocking" | "async" | "direct";

export interface PassOptions {
  readonly targetTokens?: number;
  readonly previousSummary?: string;
  /** Where the memory of the session begins, and what stands in front of it. The pass then
   * also summarizes older messages that have no summary yet. */
  readonly frontierFrom?: string;
  readonly hostSummary?: CompactionInput["hostSummary"];
  /** Rows that tell of a compaction. No summary has to tell of them. */
  readonly notSaid?: readonly string[];
  readonly summarizer?: SummarizerOptions;
  /** @default "blocking" */
  readonly stage?: PassStage;
  /** Once aborted, the pass fails and stores nothing, or with `refuseCuts` what is
   * finished. The host has to end its own calls. */
  readonly signal?: AbortSignal;
  /** Never let cut text stand in for a summary. A pass that would need one keeps the
   * summaries that are whole, also after an abort, and fails with `PassIncomplete`. */
  readonly refuseCuts?: boolean;
}

/** No model gave a usable answer for a part of the messages, or the text is too long. */
export class PassIncomplete extends Error {
  constructor(hasAnswers: boolean) {
    super(
      hasAnswers
        ? "lcm: there is no complete summary, because the summarizer gave no answer for a part of the messages or the summaries are too long"
        : "lcm: the summarizer did not answer, so nothing was stored",
    );
  }
}

/** A model that does not answer holds a pass up for many minutes, since the host waits
 * five or more for each call. A pass that stores nothing new for this long does not keep
 * others from starting. */
const STALLED_MS = 30_000;
const LOOK_EVERY_MS = 100;

/** Whether a pass of this session is running and gets on. Two of them side by side ask
 * for the same summaries, and somebody pays twice. The store knows of every pass, also
 * of one that a reloaded plugin or another process has started. */
export function isPassGettingOn(store: LcmStore): boolean {
  const now = Date.now();
  // A time far in the future comes from a clock that was set back since. It says nothing
  // about that run, and nothing about the others.
  return store.runsGotOnAt().some((at) => Math.abs(now - at) < STALLED_MS);
}

/** Resolves when no pass of this session gets on any more, or its store is closed. */
export async function otherPassEnded(store: LcmStore, signal?: AbortSignal): Promise<void> {
  while (!store.isClosed && isPassGettingOn(store)) {
    signal?.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
  }
}

/** What one pass saw the model answer. The engine's ladder turns a dead or
 * refused summarizer into a deterministic truncate and still reports
 * `stored`, so the tally is how a manual pass tells a written summary from a
 * mechanical one. */
interface ModelTally {
  asked: number;
  answers: number;
}

function tallyingHost<Model>(host: ModelHost<Model>, tally: ModelTally): ModelHost<Model> {
  return {
    notices: host.notices,
    session: () => host.session(),
    find: (requested) => host.find(requested),
    complete: async (ref, request) => {
      tally.asked++;
      const answer = await host.complete(ref, request);
      if (answer.outcome === "answer" && answer.text.trim().length > 0) tally.answers++;
      return answer;
    },
  };
}

export async function runPass<Model>(
  deps: PassDeps<Model>,
  entries: readonly AlignedEntry[],
  opts: PassOptions = {},
): Promise<CompactionOutcome> {
  opts.signal?.throwIfAborted();
  const { session } = deps;
  const started = Date.now();
  const stage = opts.stage ?? "blocking";
  // Every engine and completer row belongs to this pass, so they go through the
  // same record callback as the pass row. Without one they go nowhere, never into
  // the default log, which is Pi's.
  const sink: MetricsSink = (row) => {
    deps.record?.({ ...row });
  };
  const tally: ModelTally = { asked: 0, answers: 0 };
  const record = (
    row:
      | { outcome: "stored"; leaf: number; condensed: number; answers: number }
      | { outcome: "incomplete"; leaf: number; condensed: number; answers: number }
      | { outcome: "nothing"; answers: number; reason: string }
      | { outcome: "failed"; answers: number; error: string },
  ): void => {
    deps.record?.({
      ts: Date.now(),
      session,
      kind: "pass",
      stage,
      ...row,
      durationMs: Date.now() - started,
    });
  };
  const first = entries[0];
  const last = entries[entries.length - 1];
  if (first === undefined || last === undefined) {
    record({ outcome: "nothing", answers: 0, reason: "no-entries" });
    return { kind: "nothing", reason: "no-entries", ingested: 0 };
  }
  const summarizer = opts.summarizer ?? {};
  const llm = makeLlm(tallyingHost(deps.host, tally), summarizerConfig(summarizer), {
    session,
    stage,
    span: { firstEntryId: first.entryId, lastEntryId: last.entryId },
    sink,
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  });
  if (llm === null) throw new Error("lcm: no summarizer model is available for this pass");

  const store = deps.store();
  /** The host has reloaded or stopped the plugin. Closing the store has dropped the run
   * already, and the next plugin does the work again. */
  const endedByClose = (): CompactionOutcome => {
    record({ outcome: "nothing", answers: tally.answers, reason: "store-closed" });
    return { kind: "nothing", reason: "store-closed", ingested: 0 };
  };
  if (isPassGettingOn(store)) {
    // The next request starts one again if something is still missing then.
    if (stage === "async") {
      record({ outcome: "nothing", answers: 0, reason: "pass-running" });
      return { kind: "nothing", reason: "pass-running", ingested: 0 };
    }
    // After it, the engine does only what is missing.
    const from = Date.now();
    await otherPassEnded(store, opts.signal);
    if (store.isClosed) return endedByClose();
    sink({
      event: "lcm",
      kind: "compaction-awaited",
      session,
      elapsedMs: Date.now() - from,
      timedOut: store.hasLiveRun(),
    });
  }
  // Nothing is awaited between that look and this line, so no other pass of this
  // process gets in between. And a pass that others wait for never waits itself: it
  // has its run from here on, and nothing below looks for another one.
  const { token } = store.openRun({ session });
  let isCommitted = false;
  try {
    const outcome = await runCompaction(
      store.forRun(token),
      {
        span: entries.map((entry) => ({
          entryId: entry.entryId,
          role: normalizeRole(entry.role),
          text: entry.text,
        })),
        ...(opts.previousSummary === undefined ? {} : { previousSummary: opts.previousSummary }),
        ...(opts.frontierFrom === undefined ? {} : { frontierFrom: opts.frontierFrom }),
        ...(opts.hostSummary === undefined ? {} : { hostSummary: opts.hostSummary }),
        ...(opts.notSaid === undefined ? {} : { notSaid: opts.notSaid }),
        ...(opts.targetTokens === undefined ? {} : { targetTokens: opts.targetTokens }),
      },
      llm,
      {
        // The pass stage is the engine's own vocabulary, so a direct pass labels
        // its completer rows and its engine rows alike.
        redact: makeRedactConfigAdapter({}),
        session,
        stage,
        ...(opts.refuseCuts === undefined ? {} : { refuseCuts: opts.refuseCuts }),
        ...(opts.summarizer?.mechanicalTools === undefined
          ? {}
          : { mechanicalTools: opts.summarizer.mechanicalTools }),
      },
    );
    if (outcome.kind === "stored" && outcome.isIncomplete === true) {
      const stored = outcome.leafSummaryIds.length + outcome.condensedSummaryIds.length;
      if (stored === 0) throw new PassIncomplete(tally.answers > 0);
      // They are paid for, and each one tells all of its messages.
      store.commitRun(token);
      isCommitted = true;
      record({
        outcome: "incomplete",
        leaf: outcome.leafSummaryIds.length,
        condensed: outcome.condensedSummaryIds.length,
        answers: tally.answers,
      });
      opts.signal?.throwIfAborted();
      throw new PassIncomplete(true);
    }
    // Without cuts, what is there after an abort is whole as well.
    if (opts.refuseCuts !== true) opts.signal?.throwIfAborted();
    if (outcome.kind === "stored") {
      // A stored outcome with no model answer is usually the ladder's
      // mechanical truncate. Committing it would report success for a
      // summarizer that never worked, so a pass abandons it and says so.
      // A span whose every node came from the configured mechanical path
      // needs no model call, so it commits without an answer.
      // So does a pass that asked nothing, because the store holds the whole span.
      if (tally.answers === 0 && (tally.asked > 0 || !isAllMechanical(outcome))) {
        throw new Error("lcm: the summarizer did not answer, so nothing was stored");
      }
      store.commitRun(token);
      isCommitted = true;
      record({
        outcome: "stored",
        leaf: outcome.leafSummaryIds.length,
        condensed: outcome.condensedSummaryIds.length,
        answers: tally.answers,
      });
    } else {
      record({ outcome: "nothing", answers: tally.answers, reason: outcome.reason });
    }
    opts.signal?.throwIfAborted();
    return outcome;
  } catch (error) {
    if (store.isClosed) return endedByClose();
    if (isCommitted) throw error;
    record({ outcome: "failed", answers: tally.answers, error: errorText(error) });
    const dropped = store.abandonRun(token);
    if (dropped > 0) {
      sink({
        event: "lcm",
        kind: "compaction-abandoned",
        session,
        stage,
        dropped,
      });
    }
    throw error;
  } finally {
    if (!store.isClosed) store.abandonRun(token);
  }
}

/** Every stored node came from the configured mechanical path, so zero
 * model answers is the expected shape, not a failed summarizer. Level-3
 * fallback leaves carry mechanical quality but are not counted in the
 * engine totals, so they still throw. */
function isAllMechanical(outcome: CompactionOutcome): boolean {
  if (outcome.kind !== "stored") return false;
  const leaves = outcome.leafSummaryIds.length;
  const condensed = outcome.condensedSummaryIds.length;
  return (
    leaves === (outcome.mechanicalLeaves ?? 0) && condensed === (outcome.mechanicalCondensed ?? 0)
  );
}
