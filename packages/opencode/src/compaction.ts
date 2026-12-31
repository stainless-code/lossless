/** The blocking boundary: when the host is about to compact, hand it the DAG
 * frontier as the checkpoint summary instead of letting it call a summarizer.
 * The host stores the summary and the marker on the compaction message, and the
 * next `session.context` hook adopts that checkpoint (see `./context.ts`).
 *
 * Every decision is made from the stored history, the way the projection makes
 * it, so the text the host stores is the text the projection would have sent:
 * the aged prefix is cut with `cutIndexFor` over the same stored entries, and
 * the render goes through the same frontier, redaction, and budget ladder. If
 * the frontier does not cover the aged span the hook runs one pass and waits
 * for it, because a checkpoint that omitted the boundary would silently drop
 * the messages it stands for.
 *
 * Nothing here may throw into the host: a hook that fails must leave `result`
 * unset so the host compacts natively, and record why in the metrics sink. */

import { createHash } from "node:crypto";

import {
  errorText,
  buildSynthetic,
  contextChars,
  cutIndexFor,
  makeRedactConfigAdapter,
  estimateTokens,
  renderableFrontier,
  renderFrontier,
  renderSummaries,
  tokensFromChars,
  type WindowOf,
  withRepairedCuts,
} from "lossless-core";

import { checkpointText } from "./checkpoint.ts";
import type { ProjectionOptions } from "./context.ts";
import { followHistory } from "./history.ts";
import type { OpencodeContext, SessionCompactionEvent } from "./host.ts";
import { storedEntries } from "./map.ts";
import { isCovered, memoryBefore, noteFront, notSaidIn, summariesFor } from "./memory.ts";
import { appendMetricRow } from "./metrics.ts";
import { runLosslessPass } from "./pass.ts";
import type { Sidecars } from "./sidecars.ts";
import { summarizerConfig } from "./summarizer.ts";

export interface CheckpointDeps {
  readonly ctx: OpencodeContext;
  readonly options: ProjectionOptions;
  readonly sidecars: Sidecars;
  readonly windowOf: WindowOf;
}

export interface CheckpointWriter {
  /** Fills `event.result` when the sidecar covers the aged span. */
  apply(event: SessionCompactionEvent): Promise<void>;
}

interface Row {
  readonly action: "checkpoint" | "skip" | "fail";
  readonly occupancy: number;
  readonly tokens: number;
  readonly cutCount?: number;
  readonly summaryIds?: readonly number[];
  /** Chars of the summary text handed to the host. */
  readonly chars?: number;
  readonly source?: "frontier" | "pass";
  readonly reason?: string;
  readonly error?: string;
}

export function createCheckpointWriter(deps: CheckpointDeps): CheckpointWriter {
  // The plugin reader never sets `redactSecrets`, so this always redacts;
  // the flag check lives in the shared adapter, not at each call site.
  const redact = makeRedactConfigAdapter(deps.options);

  async function apply(event: SessionCompactionEvent): Promise<void> {
    const sessionID = event.sessionID;
    try {
      await write(event);
    } catch (error) {
      appendRow(deps.sidecars.dir, sessionID, {
        action: "fail",
        occupancy: 0,
        tokens: 0,
        reason: "unexpected",
        error: errorText(error),
      });
    }
  }

  async function write(event: SessionCompactionEvent): Promise<void> {
    const sessionID = event.sessionID;
    const stored = await deps.ctx.session.context({ sessionID });
    const mapped = storedEntries(sessionID, stored);
    const contextWindow = await deps.windowOf(event.model);
    const tokens = mapped.tokens ?? tokensFromChars(contextChars(mapped.raw));
    const occupancy = round3(tokens / contextWindow);
    const fail = (reason: string, error?: unknown): void => {
      appendRow(deps.sidecars.dir, sessionID, {
        action: "fail",
        occupancy,
        tokens,
        reason,
        ...(error === undefined ? {} : { error: errorText(error) }),
      });
    };

    // Another plugin already supplied this compaction. Its summary is not ours
    // to replace.
    if (event.result !== undefined) {
      appendRow(deps.sidecars.dir, sessionID, {
        action: "skip",
        occupancy,
        tokens,
        reason: "already-claimed",
      });
      return;
    }

    // A window of the provider has no text that ours could follow.
    if (mapped.hostCheckpoint && mapped.summary === undefined) {
      appendRow(deps.sidecars.dir, sessionID, {
        action: "skip",
        occupancy,
        tokens,
        reason: "host-checkpoint",
      });
      return;
    }

    const messageID = stored[0]?.id;
    const outgoing =
      mapped.summary === undefined || messageID === undefined
        ? undefined
        : checkpointText(event.messages, { messageID }, redact);
    if (mapped.summary !== undefined && outgoing === undefined) {
      fail("checkpoint-unmapped");
      return;
    }

    // Also when the host compacts by itself now: what is stored is what ours can replace
    // its text with later.
    const store = deps.sidecars.for(sessionID);
    const { rowsOf } = followHistory(store, mapped, (row) =>
      appendMetricRow(deps.sidecars.dir, { ts: Date.now(), session: sessionID, ...row }),
    );
    const memory = memoryBefore(store, sessionID, mapped, outgoing);
    if (memory === undefined) {
      fail("checkpoint-unmapped");
      return;
    }

    const cut = cutIndexFor(mapped.raw, deps.options.keepRecentTokens);
    if (cut === null) {
      appendRow(deps.sidecars.dir, sessionID, {
        action: "skip",
        occupancy,
        tokens,
        reason: "no-boundary",
      });
      return;
    }
    if (cut === 0) {
      appendRow(deps.sidecars.dir, sessionID, {
        action: "skip",
        occupancy,
        tokens,
        reason: "nothing-to-age",
      });
      return;
    }
    const aged = rowsOf(mapped.entries.slice(0, cut).map((entry) => entry.entryId));
    const first = aged[0];
    const last = aged[aged.length - 1];
    if (first === undefined || last === undefined) {
      fail("aged-empty");
      return;
    }
    const notSaid = new Set(notSaidIn(store, sessionID));
    // The messages that the last compaction kept are only in its text, and go now.
    const kept =
      memory.keptSince === undefined
        ? []
        : store
            .messagesInSpan(memory.keptSince, first.entryId)
            .filter(
              ({ entryId, removedAt }) =>
                removedAt === undefined && entryId !== first.entryId && !notSaid.has(entryId),
            );
    const span = {
      firstEntryId: kept[0]?.entryId ?? first.entryId,
      lastEntryId: last.entryId,
    };
    const mayBeCut = (deps.options.mechanicalTools ?? []).length > 0;
    const look = () => summariesFor(store, memory, span, { mayBeCut, notSaid });
    let found = look();
    let budget = deps.options.summaryTokens;
    /** The model keeps only this text, so no summary may be shortened to a line. */
    const isWhole = (): boolean =>
      isCovered(store, found.nodes, found.span, notSaid) &&
      renderableFrontier(found.nodes, budget, redact).applied.every((node) => node.tier !== "stub");
    let source: "frontier" | "pass" = "frontier";
    // Ours take the place of an older text as soon as they tell of all its messages.
    const canReplace = found.front !== undefined && memory.root !== undefined;
    if (canReplace || !isWhole()) {
      source = "pass";
      try {
        const outcome = await runLosslessPass(
          {
            store: () => store,
            ctx: deps.ctx,
            model: event.model,
            record: (row) => appendMetricRow(deps.sidecars.dir, row),
          },
          sessionID,
          [...kept, ...aged],
          {
            ...(memory.root === undefined ? {} : { frontierFrom: memory.root }),
            ...(memory.front === undefined
              ? {}
              : { hostSummary: memory.front, previousSummary: memory.front.text }),
            notSaid: [...notSaid],
            targetTokens: deps.options.summaryTokens,
            stage: "blocking",
            summarizer: {
              ...summarizerConfig(deps.options),
              ...(deps.options.mechanicalTools === undefined
                ? {}
                : { mechanicalTools: deps.options.mechanicalTools }),
            },
          },
        );
        // Reading the store would fail now. The host compacts by itself this time.
        if (outcome.kind === "nothing" && outcome.reason === "store-closed") {
          appendRow(deps.sidecars.dir, sessionID, {
            action: "skip",
            occupancy,
            tokens,
            reason: "store-closed",
          });
          return;
        }
        found = look();
        // The engine has merged what it can, and refuses a text that is too long. What it
        // hands over is not to be shortened here.
        budget = Math.max(budget, Math.ceil(estimateTokens(renderFrontier(found.nodes)) / 2));
      } catch (error) {
        found = look();
        if (!canReplace || !isWhole()) {
          fail("pass-failed", error);
          return;
        }
      }
      if (!isWhole()) {
        fail("uncovered-after-pass");
        return;
      }
    }

    const { applied } = renderableFrontier(found.nodes, budget, redact);
    const { front } = found;
    const before = front && withRepairedCuts(store, redact(front.text), redact);
    const ours =
      front?.isOurs === true ? renderSummaries(applied) : buildSynthetic(applied).content;
    const text = before === undefined ? ours : `${before}\n\n${ours}`;
    noteFront(store, front);
    const keptRaw = mapped.raw[cut];
    const keptSource = keptRaw === undefined ? undefined : mapped.sources.get(keptRaw);
    const keepID = mapped.hostOnlyBefore.get(cut) ?? keptSource?.id;
    event.result = {
      summary: text,
      metadata: {
        lcm: true,
        summaryIds: applied.map((node) => node.id),
        cutCount: cut,
        checkpoint: digest(text),
        ...(keepID === undefined ? {} : { keepID }),
        ...(front === undefined || before === undefined
          ? {}
          : {
              front: {
                chars: before.length,
                keptFrom: front.keptFrom,
                isOurs: front.isOurs,
                isWhole: front.isWhole,
              },
            }),
      },
    };
    appendRow(deps.sidecars.dir, sessionID, {
      action: "checkpoint",
      occupancy,
      tokens,
      cutCount: cut,
      summaryIds: applied.map((node) => node.id),
      chars: text.length,
      source,
    });
  }

  return { apply };
}

/** A stable identity for the stored checkpoint text: the next context hook
 * recognizes its own boundary by the marker, not by comparing summaries. */
function digest(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}

function appendRow(dir: string, session: string, row: Row): void {
  appendMetricRow(dir, { ts: Date.now(), session, kind: "compaction-checkpoint", ...row });
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
