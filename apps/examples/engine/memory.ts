import {
  applyContextPolicy,
  buildSynthetic,
  contextChars,
  cutIndexFor,
  cutMayReplace,
  effectiveThresholds,
  ingestEntries,
  makeLlm,
  nextAction,
  projectionChars,
  redactSecrets,
  runCompaction,
  shouldKickBoundary,
  tokensFromChars,
} from "lossless-core";
import type {
  AlignedEntry,
  AssemblyMsg,
  CommitState,
  FailedBoundary,
  IngestibleEntry,
  LcmStore,
  ModelHost,
} from "lossless-core";

export interface MemoryOptions {
  store: LcmStore;
  host: ModelHost<string>;
  /** How many tokens your model can read at once. */
  contextWindow: number;
  /** How many tokens at the end stay as they are. */
  keepRecentTokens: number;
}

export function createMemory({
  store,
  host,
  contextWindow,
  keepRecentTokens,
}: MemoryOptions) {
  // What was replaced last time. Keep it while the session runs.
  let commitState: CommitState | null = null;
  let pinned = {
    pinnedModelKey: "",
    pinnedWindow: 0,
    clampNotified: false,
  };
  let pass: Promise<void> | undefined;
  const failures = new Map<string, FailedBoundary>();

  /** Writes summaries in the background, for the next request. */
  async function summarize(
    aged: readonly AlignedEntry[],
    entries: readonly IngestibleEntry[],
  ) {
    const old = entries.slice(0, aged.length);
    const span = {
      firstEntryId: old[0]!.entryId,
      lastEntryId: old.at(-1)!.entryId,
    };
    const llm = makeLlm(
      host,
      {},
      { session: "s1", span, sink: () => {} },
    );
    if (!llm) throw new Error("There is no model for summaries");
    const { token } = store.openRun();
    try {
      await runCompaction(store.forRun(token), { span: old }, llm, {
        redact: redactSecrets,
      });
      store.commitRun(token);
    } finally {
      store.abandonRun(token); // Does nothing after a commit.
    }
  }

  /** Takes the whole session before a request. Send the result. */
  function prepare(entries: readonly IngestibleEntry[]) {
    ingestEntries(store, [...entries]);
    const all: AssemblyMsg[] = entries.map(
      ({ role, text: content }) => ({
        role,
        content,
      }),
    );
    const chars =
      (commitState && projectionChars(commitState, all)) ??
      contextChars(all);
    const tokens = tokensFromChars(chars);
    const modelKey = host.session()?.key ?? "";

    const result = applyContextPolicy(
      {
        rawMessages: all,
        getCtxEntries: () => entries,
        occupancy: tokens / contextWindow,
        tokens,
        contextWindow,
        modelKey,
        // 70% and 85%. Or for example { smartZone: 110_000 }.
        thresholds: {},
        keepRecentTokens,
        summaryTokens: 1500,
        commitState,
        ...pinned,
      },
      {
        thresholds: effectiveThresholds,
        nextAction,
        cutIndexFor,
        cutMayReplace,
        frontier: (first, last) => store.readyFrontier(first, last),
        rowsOf: (ids) => store.rowsOf(ids),
        holders: (summaries) => store.holders(summaries),
        buildSynthetic,
        redact: redactSecrets,
      },
    );
    ({ commitState } = result);
    const { pinnedModelKey, pinnedWindow, clampNotified } = result;
    pinned = { pinnedModelKey, pinnedWindow, clampNotified };

    if (result.outcome === "kick" && !pass) {
      const { aged, waitingFrom } = result;
      const failed = failures.get(waitingFrom);
      if (shouldKickBoundary(failed, Date.now())) {
        pass = summarize(aged, entries)
          .catch(() => {
            failures.set(waitingFrom, {
              attempts: (failed?.attempts ?? 0) + 1,
              lastAt: Date.now(),
            });
          })
          .finally(() => (pass = undefined));
      }
    }
    const send = ("messages" in result && result.messages) || all;
    return {
      outcome: result.outcome,
      send,
      tokens: tokensFromChars(contextChars(send)),
    };
  }

  return { prepare, idle: () => pass ?? Promise.resolve() };
}
