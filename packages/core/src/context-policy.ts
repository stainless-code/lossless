import {
  contextChars,
  renderSummaries,
  tailKeyOf,
  type AlignedEntry,
  type AssemblyMsg,
  type RenderableSummary,
} from "./assembly.ts";
import type {
  AppliedSummary,
  AssemblyAction,
  CommitState,
  ResolvedThresholds,
  ThresholdConfig,
} from "./commit-policy.ts";
import { estimateTokens } from "./estimate-tokens.ts";
import { fmtTokens } from "./format.ts";
import { isIngestible } from "./ingest.ts";
import type { LcmMetricRecord } from "./metrics.ts";
import type { SummaryNode } from "./store.ts";

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export interface ContextPolicyInput {
  rawMessages: readonly AssemblyMsg[];
  getCtxEntries: () => readonly AlignedEntry[];
  occupancy: number;
  tokens: number;
  /** True when `tokens` is the estimator's count rather than Pi's, because the
   * reported figure described a context other than the one on hand. */
  tokensEstimated?: true;
  contextWindow: number;
  /** The window the ratio thresholds are measured against, when it differs from
   * Pi's belief: a correction from a provider's overflow error, or the one-shot
   * floor a refused request proved. The belief stays in `contextWindow` because a
   * correction is not a window change the pin should be dropped over. */
  thresholdWindow?: number;
  modelKey: string;
  zone?: string;
  thresholds: ThresholdConfig;
  keepRecentTokens: number;
  summaryTokens: number;
  clampNotified: boolean;
  commitState: CommitState | null;
  pinnedModelKey: string;
  pinnedWindow: number;
}

export type BailReason =
  | "nothing-to-age"
  | "no-boundary"
  | "tail-exceeds-entries"
  | "aged-empty"
  | "aged-unstored"
  | "monotonic-refused"
  | "tail-shrunk"
  | "tail-mismatch"
  | "projection-over-budget";

export type NonEmpty<T> = readonly [T, ...T[]];

export interface ContextPolicyBase {
  commitState: CommitState | null;
  metrics: LcmMetricRecord[];
  pinnedModelKey: string;
  pinnedWindow: number;
  clampNotified: boolean;
  clampWarning?: string;
}

export type ContextPolicyResult = ContextPolicyBase &
  (
    | { outcome: "quiet" }
    | { outcome: "reapply"; messages: AssemblyMsg[] }
    | { outcome: "swap"; messages: AssemblyMsg[] }
    | { outcome: "bail"; reason: BailReason; messages?: AssemblyMsg[] }
    | {
        outcome: "kick";
        reason: "summary-missing";
        aged: NonEmpty<AlignedEntry>;
        /** The span this kick is about, in the order the store resolves one. */
        span: { firstEntryId: string; lastEntryId: string };
        /** The oldest entry no replacement stands for yet. The adapter keys its
         * latch on it: the end of the span moves with every turn, so a latch
         * keyed there would allow a new pass per turn for as long as passes fail. */
        waitingFrom: string;
        messages?: AssemblyMsg[];
      }
  );

export interface ContextPolicyDeps {
  thresholds: (cfg: ThresholdConfig, window: number) => ResolvedThresholds;
  nextAction: (
    state: CommitState | null,
    occupancy: number,
    swap: number,
    recut: number,
  ) => AssemblyAction;
  cutIndexFor: (msgs: readonly AssemblyMsg[], keepRecentTokens: number) => number | null;
  cutMayReplace: (previous: CommitState | null, newCutCount: number) => boolean;
  frontier: (firstEntryId: string, lastEntryId: string) => SummaryNode[];
  /** For each stored row that these summaries hold, the place of the first one that
   * does. A span is not enough: a summary can lie around a message it does not
   * hold, and that message must not be replaced by it. */
  holders: (nodes: readonly SummaryNode[]) => ReadonlyMap<number, number>;
  /** Where the store holds each entry, without the ones it does not hold. Pi's
   * context array is not branch order (it hoists the newest compaction entry to
   * the front), so what a summary's span covers is decided by these rows. */
  rowsOf: (entryIds: readonly string[]) => ReadonlyMap<string, number>;
  buildSynthetic: (summaries: readonly RenderableSummary[]) => CommitState["synthetic"];
  /** The mask node text passes through on its way to a model. The store keeps
   * the bytes, so every read seam takes this rather than storing a masked
   * copy; `makeRedact` is the provider a real caller passes. */
  redact: (text: string) => string;
}

export interface FailedBoundary {
  attempts: number;
  lastAt: number;
}

export const KICK_MAX_ATTEMPTS = 3;
export const KICK_BACKOFF_MS = 10 * 60_000;

export function shouldKickBoundary(latch: FailedBoundary | undefined, now: number): boolean {
  if (!latch) return true;
  if (latch.attempts >= KICK_MAX_ATTEMPTS && now - latch.lastAt < KICK_BACKOFF_MS) return false;
  return true;
}

function nonEmpty<T>(items: readonly T[]): NonEmpty<T> | null {
  return items.length > 0 ? (items as NonEmpty<T>) : null;
}

export function applyContextPolicy(
  input: ContextPolicyInput,
  deps: ContextPolicyDeps,
): ContextPolicyResult {
  const { swap, recut, clamped } = deps.thresholds(
    input.thresholds,
    input.thresholdWindow ?? input.contextWindow,
  );
  const clampWarning =
    clamped && !input.clampNotified
      ? `LCM: configured threshold exceeds this model's ${fmtTokens(input.contextWindow)}-token window, ` +
        `clamped to swap ${(swap * 100).toFixed(0)}% / recut ${(recut * 100).toFixed(0)}%.`
      : undefined;

  // A pin cut for another model or window says nothing about this one.
  const pinned =
    input.commitState &&
    (input.modelKey !== input.pinnedModelKey || input.contextWindow !== input.pinnedWindow)
      ? null
      : input.commitState;

  const base: ContextPolicyBase = {
    commitState: pinned,
    metrics: [],
    pinnedModelKey: input.modelKey,
    pinnedWindow: input.contextWindow,
    clampNotified: input.clampNotified || clamped,
    clampWarning,
  };

  const action = deps.nextAction(pinned, input.occupancy, swap, recut);
  base.metrics.push({
    event: "lcm",
    kind: "context-decision",
    action,
    occupancy: round3(input.occupancy),
    tokens: input.tokens,
    tokensEstimated: input.tokensEstimated,
    window: input.contextWindow,
    soft: round3(swap),
    commit: round3(recut),
    zone: input.zone,
    committed: Boolean(pinned),
  });

  if (action === "quiet") return { ...base, outcome: "quiet" };

  // Captured before the paths below can clear the pin, so the row can say
  // whether this turn applied a new boundary or re-applied the pinned one. Read
  // the cut, not this field, to count compactions.
  const appliedCut = pinned?.cutCount ?? null;

  // The context hook is STATELESS per call: Pi reassembles event.messages
  // from session entries before every LLM request, so a previously
  // returned synthetic never persists into the next event.
  const rawMessages = input.rawMessages;

  // The frozen cut keeps the projection byte-identical (pure appends, cache-safe).
  if (pinned) {
    // cutCount is the number of aged messages the synthetic replaces, so
    // the first kept message is rawMessages[cutCount] and stays at that
    // index as turns append.
    const { cutCount } = pinned;
    if (cutCount >= rawMessages.length) {
      return { ...base, commitState: null, outcome: "bail", reason: "tail-shrunk" };
    }
    if (tailKeyOf(rawMessages[cutCount]) !== pinned.tailKey) {
      return { ...base, commitState: null, outcome: "bail", reason: "tail-mismatch" };
    }
    if (action === "stable") {
      return { ...base, outcome: "reapply", messages: pinnedProjection(pinned, rawMessages) };
    }
  }

  // A bailed recut keeps serving the verified pin: raw context at the
  // session's highest occupancy is the worst answer available here.
  const bail = (reason: BailReason): ContextPolicyResult => ({
    ...base,
    outcome: "bail",
    reason,
    ...(pinned ? { messages: pinnedProjection(pinned, rawMessages) } : {}),
  });

  const cut = deps.cutIndexFor(rawMessages, input.keepRecentTokens);
  if (cut === null) return bail("no-boundary");
  if (cut === 0) return bail("nothing-to-age");
  if (!deps.cutMayReplace(pinned, cut)) return bail("monotonic-refused");

  // Entry ids come from the session, not from event.messages (which carry no ids).
  const ctxEntries = input.getCtxEntries();
  const keptCount = rawMessages.length - cut;
  if (keptCount > ctxEntries.length) return bail("tail-exceeds-entries");
  const aged = nonEmpty(ctxEntries.slice(0, ctxEntries.length - keptCount));
  if (!aged) return bail("aged-empty");
  const span = spanOf(aged, deps.rowsOf);
  if (!span) return bail("aged-unstored");

  // Everything before this is replaced already.
  const from = appliedCut ?? 0;
  const kick = (): ContextPolicyResult => ({
    ...base,
    outcome: "kick",
    reason: "summary-missing",
    aged,
    span,
    waitingFrom: (aged[aged.length - cut + from] ?? aged[0]).entryId,
    ...(pinned ? { messages: pinnedProjection(pinned, rawMessages) } : {}),
  });

  const ready = readyRun(
    ctxEntries,
    aged.length,
    deps.frontier(span.firstEntryId, span.lastEntryId),
    deps,
  );
  const summary = ready?.nodes[ready.nodes.length - 1];
  const readyCut = ready ? ready.count - aged.length + cut : 0;
  // The standing replacement ends here already, so a pass has nothing to add.
  if (cut === from && readyCut < cut) return bail("nothing-to-age");
  if (!ready || !summary) return kick();
  // Every replacement costs the provider's cached prefix once, so a run that
  // stops short has to cover at least half of what is waiting. Raw history past
  // the re-cut line takes any run, because the next request may not fit.
  if (readyCut < cut) {
    if (readyCut <= from) return kick();
    // The cut is counted over entries. Where the host sends other messages than
    // it lists entries for, it would land on the wrong one.
    const tail = ctxEntries.slice(ready.count);
    if (tail.some((entry, i) => entry.role !== rawMessages[readyCut + i]?.role)) return kick();
    const replaced = contextChars(rawMessages.slice(from, readyCut));
    const waiting = contextChars(rawMessages.slice(from, cut));
    if (replaced * 2 < waiting && (pinned || input.occupancy < recut)) return kick();
  }

  // The projection is the frontier itself. A node that does not fit loses
  // text, never its id: evicting the oldest node dropped every pointer it
  // carried, and the model cannot name what it cannot see.
  const { applied, renderedTokens } = renderableFrontier(
    ready.nodes,
    input.summaryTokens,
    deps.redact,
  );
  if (renderedTokens > 2 * input.summaryTokens) {
    base.metrics.push({
      event: "lcm",
      kind: "projection-over-budget",
      nodes: applied.length,
      renderedTokens,
      budgetTokens: input.summaryTokens,
    });
    // A pass over what became old since also condenses these; without anything
    // new it has nothing to work on.
    return readyCut < cut ? kick() : bail("projection-over-budget");
  }

  const appliedAtOccupancy = round3(input.occupancy);
  const synthetic = deps.buildSynthetic(applied);
  base.metrics.push({
    event: "lcm",
    kind: "swap-applied",
    summaryId: summary.id,
    cutCount: readyCut,
    distinctBoundary: appliedCut === null || appliedCut !== readyCut,
    appliedAtOccupancy,
    nodes: applied.length,
    stubbed: applied.filter((n) => n.tier === "stub").length,
    renderedTokens,
    budgetTokens: input.summaryTokens,
  });

  return {
    ...base,
    commitState: {
      cutCount: readyCut,
      synthetic,
      summaryId: summary.id,
      applied,
      appliedAtOccupancy,
      tailKey: tailKeyOf(rawMessages[readyCut]),
    },
    outcome: "swap",
    messages: [synthetic, ...rawMessages.slice(readyCut)],
  };
}

/** The aged entries' own ends in the store's order, or null when it holds none. */
function spanOf(
  aged: readonly AlignedEntry[],
  rowsOf: ContextPolicyDeps["rowsOf"],
): { firstEntryId: string; lastEntryId: string } | null {
  const ids = [...rowsOf(aged.map((entry) => entry.entryId))]
    .sort(([, a], [, b]) => a - b)
    .map(([entryId]) => entryId);
  const first = ids[0];
  const last = ids[ids.length - 1];
  return first && last ? { firstEntryId: first, lastEntryId: last } : null;
}

/** The longest run of ready summaries that can replace the start of the context,
 * and how many of its entries that is, at most `limit`. The old part grows with
 * every turn, so summaries usually end a little before it does. A run is usable
 * when it covers every entry up to its end and none behind it: nothing is
 * missing between the summaries and the rest, and nothing is sent twice. */
function readyRun(
  entries: readonly AlignedEntry[],
  limit: number,
  frontier: readonly SummaryNode[],
  { rowsOf, holders }: Pick<ContextPolicyDeps, "rowsOf" | "holders">,
): { nodes: readonly SummaryNode[]; count: number } | null {
  const entryRows = rowsOf(entries.map((entry) => entry.entryId));
  const ends = rowsOf(frontier.map((node) => node.lastEntryId));
  const held = holders(frontier);
  // The first node that holds each entry. An entry with nothing to store needs none.
  const nodeOf = entries.map((entry) => {
    const row = entryRows.get(entry.entryId);
    if (row === undefined) return isIngestible(entry) ? Number.POSITIVE_INFINITY : -1;
    return held.get(row) ?? Number.POSITIVE_INFINITY;
  });
  for (let used = frontier.length; used > 0; used--) {
    const open = nodeOf.findIndex((node) => node >= used);
    const count = open < 0 ? limit : Math.min(open, limit);
    const sentTwice = nodeOf.slice(count).some((node) => node >= 0 && node < used);
    const end = lastOf(frontier.slice(0, used), ends);
    // A host message can be stored as several rows, and a summary can end
    // between two of them.
    const endsWhole = entries.slice(0, count).some((entry) => entry.entryId === end);
    const orphansResult = count < limit && entries[count]?.role === "toolResult";
    if (!sentTwice && endsWhole && !orphansResult) return { nodes: frontier.slice(0, used), count };
  }
  return null;
}

/** The entry the last of these summaries ends at. One that starts later can lie
 * inside an earlier one. */
function lastOf(
  nodes: readonly SummaryNode[],
  ends: ReadonlyMap<string, number>,
): string | undefined {
  let last: string | undefined;
  for (const { lastEntryId } of nodes) {
    if (last === undefined || (ends.get(lastEntryId) ?? 0) > (ends.get(last) ?? 0)) {
      last = lastEntryId;
    }
  }
  return last;
}

function pinnedProjection(state: CommitState, rawMessages: readonly AssemblyMsg[]): AssemblyMsg[] {
  return [state.synthetic, ...rawMessages.slice(state.cutCount)];
}

/** The frontier as the projection renders it: every node redacted on its way to
 * a model, and the degradation ladder walked only until the render fits the
 * summary budget. A summary is shortened to a line only above twice that budget: the
 * engine is content with a single one of that size and does not make it smaller. The blocking compaction hook calls this too, so the text it
 * hands the host is the text the projection would have sent. */
export function renderableFrontier(
  frontier: readonly SummaryNode[],
  summaryTokens: number,
  redact: (text: string) => string,
): { applied: AppliedSummary[]; renderedTokens: number } {
  const applied: AppliedSummary[] = frontier.map(
    ({ id, depth, text, thoroughText, firstEntryId, lastEntryId }) => ({
      id,
      depth,
      text: redact(text),
      ...(thoroughText === undefined ? {} : { thoroughText: redact(thoroughText) }),
      firstEntryId,
      lastEntryId,
      tier: "rich",
    }),
  );
  let renderedTokens = estimateTokens(renderSummaries(applied));
  const shorten = (tier: "terse" | "stub", most: number): void => {
    for (const node of applied) {
      if (renderedTokens <= most) return;
      if (tier === "terse" && node.thoroughText === undefined) continue;
      node.tier = tier;
      renderedTokens = estimateTokens(renderSummaries(applied));
    }
  };
  shorten("terse", summaryTokens);
  shorten("stub", 2 * summaryTokens);
  return { applied, renderedTokens };
}

export interface CompactionBounds {
  startEntryId?: string;
  firstKeptEntryId: string;
}

/** Blocking-regime span (session_before_compact), computed the way Pi's
 * prepareCompaction does: branch entries from the previous compaction's first
 * kept entry up to but excluding the new one, minus compaction rows. Entry ids,
 * not message text, so bash and branch-summary rows align. An unknown
 * firstKeptEntryId yields an empty span, so the caller falls back to Pi. */
export function resolveCompactionSpan(
  branchMsgs: readonly AlignedEntry[],
  bounds: CompactionBounds,
): AlignedEntry[] {
  const end = branchMsgs.findIndex((e) => e.entryId === bounds.firstKeptEntryId);
  if (end <= 0) return [];
  let start = bounds.startEntryId
    ? branchMsgs.findIndex((e) => e.entryId === bounds.startEntryId)
    : 0;
  if (start < 0) {
    const lastCompaction = branchMsgs.findLastIndex((e) => e.role === "compactionSummary");
    start = lastCompaction + 1;
  }
  return branchMsgs.slice(start, end).filter((e) => e.role !== "compactionSummary");
}
