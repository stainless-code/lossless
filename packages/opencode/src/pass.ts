/** One lossless pass over a span the sidecar already holds. The store owns the
 * span, the run token, and the commit; this module only hands the engine the
 * model host and the summarizer chain the plugin configured. */

import {
  errorText,
  makeLlm,
  makeRedactConfigAdapter,
  normalizeRole,
  type CompactionInput,
  runCompaction,
  type AlignedEntry,
  type CompactionOutcome,
  type LcmStore,
  type MetricsSink,
  type ModelHost,
} from "lossless-core";

import type { ModelRef, OpencodeContext } from "./host.ts";
import { opencodeModelHost, summarizerCatalogue } from "./model-host.ts";
import { summarizerConfig, type SummarizerOptions } from "./summarizer.ts";

export interface PassDeps {
  /** The sidecar that holds this session's history. */
  readonly store: (sessionID: string) => LcmStore;
  /** The host context every summarizer call goes through. */
  readonly ctx: OpencodeContext;
  /** The session model, the chain's `auto` entry. */
  readonly model: ModelRef;
  /** Diagnostic sink. Optional so a pass unit test can run without a metrics
   * directory; production passes `appendMetricRow`. */
  readonly record?: (row: Record<string, unknown>) => void;
}

/** Which regime started this pass: the manual command is `direct`, the context
 * hook schedules `async`, and the blocking compaction boundary is `blocking`. */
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
  /** Which regime started this pass. `blocking` is the default; the manual
   * command passes `direct` and the context hook schedules `async` passes. */
  readonly stage?: PassStage;
  /** Checked before the pass starts. `generate.text` takes no signal, so a call
   * already running cannot be cancelled. */
  readonly signal?: AbortSignal;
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

/** What one pass saw the model answer. The engine's ladder turns a dead or
 * refused summarizer into a deterministic truncate and still reports
 * `stored`, so the tally is how a manual pass tells a written summary from a
 * mechanical one. */
interface ModelTally {
  asked: number;
  answers: number;
}

function tallyingHost(host: ModelHost<ModelRef>, tally: ModelTally): ModelHost<ModelRef> {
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

export async function runLosslessPass(
  deps: PassDeps,
  sessionID: string,
  entries: readonly AlignedEntry[],
  opts: PassOptions = {},
): Promise<CompactionOutcome> {
  opts.signal?.throwIfAborted();
  const started = Date.now();
  const stage = opts.stage ?? "blocking";
  // Every engine and completer row belongs to this pass, so they go through the
  // same record callback as the pass row. Without one this is a deliberate
  // no-op, never core's log: an OpenCode pass must not write the Pi metrics
  // file just because its test or caller supplied no sink.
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
      session: sessionID,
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
  const catalogue = await summarizerCatalogue(deps.ctx, summarizer);
  const llm = makeLlm(
    tallyingHost(opencodeModelHost(deps.ctx, deps.model, catalogue), tally),
    summarizerConfig(summarizer),
    {
      session: sessionID,
      stage,
      span: { firstEntryId: first.entryId, lastEntryId: last.entryId },
      sink,
    },
  );
  if (llm === null) throw new Error("lcm: no summarizer model is available for this pass");

  const store = deps.store(sessionID);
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
    while (!store.isClosed && isPassGettingOn(store)) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    }
    if (store.isClosed) return endedByClose();
    sink({
      event: "lcm",
      kind: "compaction-awaited",
      session: sessionID,
      elapsedMs: Date.now() - from,
      timedOut: store.hasLiveRun(),
    });
  }
  // Nothing is awaited between that look and this line, so no other pass of this
  // process gets in between. And a pass that others wait for never waits itself: it
  // has its run from here on, and nothing below looks for another one.
  const { token } = store.openRun({ session: sessionID });
  let isReported = false;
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
        session: sessionID,
        stage,
        refuseCuts: true,
        ...(opts.summarizer?.mechanicalTools === undefined
          ? {}
          : { mechanicalTools: opts.summarizer.mechanicalTools }),
      },
    );
    if (outcome.kind === "stored" && outcome.isIncomplete === true) {
      const [leaf, condensed] = [outcome.leafSummaryIds, outcome.condensedSummaryIds].map(
        (ids) => ids.length,
      ) as [number, number];
      // They are paid for, and each one tells all of its messages.
      if (leaf + condensed > 0) {
        store.commitRun(token);
        isReported = true;
        record({ outcome: "incomplete", leaf, condensed, answers: tally.answers });
      } else if (tally.answers === 0) {
        throw new Error("lcm: the summarizer did not answer, so nothing was stored");
      }
      throw new Error(
        "lcm: there is no complete summary, because the summarizer gave no answer for a part of the messages or the summaries are too long",
      );
    }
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
      record({
        outcome: "stored",
        leaf: outcome.leafSummaryIds.length,
        condensed: outcome.condensedSummaryIds.length,
        answers: tally.answers,
      });
    } else {
      record({ outcome: "nothing", answers: tally.answers, reason: outcome.reason });
    }
    return outcome;
  } catch (error) {
    if (store.isClosed) return endedByClose();
    if (isReported) throw error;
    record({ outcome: "failed", answers: tally.answers, error: errorText(error) });
    const dropped = store.abandonRun(token);
    if (dropped > 0) {
      sink({
        event: "lcm",
        kind: "compaction-abandoned",
        session: sessionID,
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
