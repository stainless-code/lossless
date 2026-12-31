import { renderFrontier, type PlainSummary } from "./assembly.ts";
import { CHARS_PER_TOKEN, estimateTokens } from "./estimate-tokens.ts";
import { filePreviewText, maskedFile } from "./files.ts";
import { ingestEntries, type IngestibleEntry } from "./ingest.ts";
import {
  appendMetric,
  type CompactionNoopReason,
  type CompactionStage,
  type MetricSpan,
  type MetricsSink,
  type SummaryLevel,
  type SummaryStage,
} from "./metrics.ts";
import {
  type PassStore,
  type LcmRole,
  type StoredMessage,
  type SummaryNode,
  type SummaryQuality,
  TRUNCATED_SUMMARY_PREFIX,
  normalizeRole,
} from "./store.ts";
import {
  summarizeTerse,
  summarizeWithEscalation,
  deterministicTruncate,
  LEVEL3_TOKENS,
  type EscalationResult,
  type LlmComplete,
} from "./summarize.ts";
import {
  withPlace,
  clipSource,
  joinUnread,
  splitUnread,
  type Unread,
  type UnreadPart,
  withUnread,
} from "./unread.ts";
import { mechanicalMessageIds, normalizeMechanicalTools } from "./util/summarizer-config.ts";

const LEAF_CHUNK_TOKENS = 3000;
/** Deepest condensed node the DAG may grow. With MAX_DAG_FANOUT children this
 * covers 8^8 leaf chunks, so it is a structural assert, not a tuning knob: a
 * pass that cannot meet its budget reports `condensation-stalled` rather than
 * stopping here silently. */
export const MAX_DAG_DEPTH = 8;
export const MAX_DAG_FANOUT = 8;
/** Summaries one pass asks for at a time. Leaves cover disjoint ranges and the
 * groups of one batch cover disjoint nodes, so no call waits on another's text. */
export const PARALLEL_SUMMARIES = 4;
/** Chunks from before the span that a pass takes on, also when its own fill its limit. */
const OLDER_CHUNKS = 8;

export interface CompactionSpanEntry {
  entryId: string;
  role: LcmRole;
  text: string;
  payload?: string;
}

export interface CompactionInput {
  span: readonly CompactionSpanEntry[];
  /** What stands in the conversation for the messages before the span. */
  previousSummary?: string;
  targetTokens?: number;
  /** The first stored message of the branch. Once the store has summaries for all from
   * there to the span, they are the memory, and no text from before is kept. Leave it out
   * when the store does not hold every message in between. */
  frontierFrom?: string;
  /** The last summary that the host wrote by itself, and the first stored message that it
   * does not tell. It stays in front, whole, for as long as the store cannot tell all of
   * its messages. One that is ours was made of the same summaries, cuts included. */
  hostSummary?: { text: string; keptFrom: string; isOurs?: boolean };
  /** Stored entries in between that nobody has said: the texts of earlier compactions.
   * Their messages are told anyway. */
  notSaid?: readonly string[];
  /** Read at compaction time only; ingest stores every message verbatim. */
  mechanicalTools?: readonly string[];
}

export type CompactionOutcome =
  | {
      kind: "stored";
      summaryText: string;
      leafSummaryIds: number[];
      condensedSummaryIds: number[];
      ingested: number;
      /** Leaves stored without a model call on the configured mechanical path. */
      mechanicalLeaves?: number;
      /** Condensed nodes built without a model call from mechanical children. */
      mechanicalCondensed?: number;
      /** Only with `refuseCuts`: no model gave a usable answer for a part, or the text is
       * too long and cannot be merged. The nodes are whole summaries, and `summaryText`
       * is empty: the host has to write its own. */
      isIncomplete?: true;
    }
  /** No text, and why. A span another live run claimed, a span an existing node
   * already covers, and a span the store holds no row for are all states a pass
   * is allowed to find itself in, so the caller decides what to do with the state
   * instead of receiving a throw. A pass in this state stored nothing: every row
   * it writes sits inside the span it renders.
   */
  | {
      kind: "nothing";
      reason: CompactionNoopReason;
      ingested: number;
    };

/** What one chunk came to: the leaves this pass stored for it, and the text of
 * a leaf another live run holds over the same range. */
interface ChunkLeaves {
  stored: number[];
  claimed: PlainSummary[];
}

export async function runCompaction(
  store: PassStore,
  input: CompactionInput,
  llm: LlmComplete,
  opts?: {
    leafChunkTokens?: number;
    maxChunks?: number;
    /** Masks stored text on its way to a model: the summarizer input, every
     * recall view, and the summary this pass stores. It never changes what is
     * written to the messages table. */
    redact?: (text: string) => string;
    /** Session tag for every metric this pass writes; without it a
     * fallback event cannot be attributed to a session. */
    session?: string;
    maxDepth?: number;
    stage?: CompactionStage;
    /** Empty keeps the LLM path. */
    mechanicalTools?: readonly string[];
    /** Store no cut text in place of a summary. For a host that drops the messages for
     * good and can summarize by itself. After the first one the pass asks no more. */
    refuseCuts?: boolean;
  },
): Promise<CompactionOutcome> {
  const targetTokens = input.targetTokens ?? 1500;
  const maxDepth = opts?.maxDepth ?? MAX_DAG_DEPTH;
  const leafChunkBudget = opts?.leafChunkTokens ?? LEAF_CHUNK_TOKENS;
  const redact = opts?.redact ?? ((t: string) => t);
  const session = opts?.session;
  const emit = llm.metrics ?? appendMetric;

  const ingestible: IngestibleEntry[] = input.span.map((e) => ({
    entryId: e.entryId,
    role: normalizeRole(e.role),
    text: e.text,
    timestamp: Date.now(),
    ...(e.payload === undefined ? {} : { payload: e.payload }),
  }));
  const ingestStats = ingestEntries(store, ingestible);
  const maxChunkChars = leafChunkBudget * CHARS_PER_TOKEN;

  // array can hand the entries in an order no row range expresses, and an empty
  // pair is a span with nothing stored to summarize.
  const bounds = store.spanBounds(input.span.map((e) => e.entryId));
  if (!bounds) return nothing("no-entries", ingestStats.inserted);
  const span: MetricSpan = [bounds.firstEntryId, bounds.lastEntryId];

  let hasRefused = false;
  const isRefused = (answer: EscalationResult | null): boolean => {
    if (opts?.refuseCuts !== true || answer?.isCut !== true) return false;
    hasRefused = true;
    return true;
  };

  let mechanicalLeafCount = 0;
  let mechanicalCondensedCount = 0;
  const mechanicalTools = normalizeMechanicalTools([
    ...(input.mechanicalTools ?? []),
    ...(opts?.mechanicalTools ?? []),
  ]);
  // A frontier is resolved by rows, and a caller's anchor is a claim about Pi's
  // branch that this store may hold no row for: a session the store first saw
  // after Pi compacted it, or a row retention removed. Every comparison in the
  // query is then null and the answer is no nodes, which leaves a pass that just
  // wrote memory rendering nothing. The span start is always a row, and a render
  // that begins there keeps `previousSummary` in front, which is the memory the
  // missing row stood for.
  const spanStart = bounds.firstEntryId;
  const notSaid = new Set(store.rowsOf(input.notSaid ?? []).values());
  const uncovered = (first: string, last: string): StoredMessage[] =>
    store.uncoveredMessagesInSpan(first, last).filter((message) => !notSaid.has(message.id));
  /** Whether nothing that was said lies between two stored messages. */
  const isNext: IsNext = (before, after) => {
    let next = before.id + 1;
    while (notSaid.has(next)) next += 1;
    return after.id === next;
  };
  const isBeforeSpan = (entryId: string): boolean => isBeforeOrAt(store, entryId, spanStart);
  const isRoot =
    input.frontierFrom !== undefined &&
    isBeforeSpan(input.frontierFrom) &&
    // Then the older text tells of messages that the branch does not have.
    !(input.previousSummary && input.frontierFrom === spanStart);
  const root = isRoot ? input.frontierFrom : undefined;
  const host =
    input.hostSummary && isBeforeSpan(input.hostSummary.keptFrom) ? input.hostSummary : undefined;
  /** The messages between there and the span that no summary holds. */
  const untold = (since: string): StoredMessage[] =>
    uncovered(since, spanStart).filter((message) => message.entryId !== spanStart);
  const uncoveredAll = uncovered(spanStart, bounds.lastEntryId);
  const payloadByEntry = new Map(input.span.map((e) => [e.entryId, e.payload]));
  const mechanicalIds = mechanicalMessageIds(uncoveredAll, mechanicalTools, payloadByEntry);
  const maxChunks = opts?.maxChunks ?? 24;
  // The split below multiplies ranges past the cap (alternating noisy and
  // ordinary messages split one chunk into one range each), so the cap applies
  // again after it: over the cap adjacent ranges merge and share one attempt.
  const chunks = mergeToLimit(
    mergeToLimit(chunkContiguous(uncoveredAll, leafChunkBudget, isNext), maxChunks, isNext).flatMap(
      (chunk) => splitByMechanical(chunk, mechanicalIds),
    ),
    maxChunks,
    isNext,
  );
  // A round without an answer leaves messages behind that no later span has again.
  const oldest = root ?? host?.keptFrom;
  const older =
    oldest === undefined ? [] : chunkContiguous(untold(oldest), leafChunkBudget, isNext);
  const olderNow = older.slice(-Math.max(OLDER_CHUNKS, maxChunks - chunks.length));
  const isWaiting = opts?.refuseCuts === true && opts.stage === "blocking";
  if (isWaiting && input.previousSummary) {
    // Every pass would add to that text. Better one new text of the host, and that is
    // known here, before anybody has paid for ours.
    const left = new Set(
      older
        .slice(0, older.length - olderNow.length)
        .flat()
        .map((m) => m.id),
    );
    const canTell = (since: string | undefined): boolean =>
      since !== undefined && untold(since).every((message) => !left.has(message.id));
    const isGrowing = !canTell(root) && !canTell(host?.keptFrom);
    if (isGrowing && estimateTokens(input.previousSummary) > targetTokens * 4) {
      return {
        kind: "stored",
        isIncomplete: true,
        summaryText: "",
        leafSummaryIds: [],
        condensedSummaryIds: [],
        ingested: ingestStats.inserted,
      };
    }
  }
  // Same redacted source the ladder would fall back to, stored without a call;
  // provenance keeps rows covered for heal.
  async function storeMechanicalLeaf(
    remaining: StoredMessage[],
    chunkHead: StoredMessage,
    chunkTail: StoredMessage,
    into: ChunkLeaves,
  ): Promise<void> {
    const started = Date.now();
    const fileRefs = store.filesForMessages(remaining.map((m) => m.id));
    const fileByMessage = new Map(fileRefs.map((r) => [r.messageId, r]));
    const source = remaining.map((m) => {
      const ref = fileByMessage.get(m.id);
      return {
        role: m.role,
        text: ref ? filePreviewText(maskedFile(ref, m.text, redact)) : redact(m.text),
      };
    });
    const sourceChars = source.reduce((n, m) => n + m.text.length, 0);
    const plain = source.map((m) => `[${m.role}]\n${m.text}`).join("\n\n");
    const truncated = deterministicTruncate(plain, LEVEL3_TOKENS);
    const stored = `${TRUNCATED_SUMMARY_PREFIX}\n${redact(truncated)}`;
    const tokens = estimateTokens(stored);
    const claimed = uncovered(chunkHead.entryId, chunkTail.entryId);
    const ours =
      claimed.length === remaining.length && claimed.every((m, i) => m.id === remaining[i]?.id);
    if (!ours) {
      remaining.length = 0;
      remaining.push(...claimed);
      if (remaining.length === 0) return;
      if (!remaining.every((m) => mechanicalIds.has(m.id))) return;
      await storeMechanicalLeaf(remaining, remaining[0]!, remaining[remaining.length - 1]!, into);
      return;
    }
    const inserted = store.insertSummary({
      kind: "leaf",
      text: stored,
      tokens,
      depth: 0,
      quality: "mechanical",
      firstEntryId: chunkHead.entryId,
      lastEntryId: chunkTail.entryId,
      messageIds: remaining.map((m) => m.id),
      fileIds: [...new Set(fileRefs.map((r) => r.fileId))],
    });
    const durationMs = Date.now() - started;
    if (!inserted.created) {
      reportSkippedExisting(
        inserted.id,
        inserted.existingTokens,
        session,
        "leaf",
        0,
        [chunkHead.entryId, chunkTail.entryId],
        tokens,
        durationMs,
        emit,
      );
      if (inserted.foreignLive) {
        into.claimed.push({
          id: inserted.id,
          depth: 0,
          firstEntryId: chunkHead.entryId,
          lastEntryId: chunkTail.entryId,
          text: inserted.existingText,
        });
      }
      if (
        inserted.own &&
        replaceIfSmaller(
          store,
          inserted.id,
          inserted.existingTokens,
          stored,
          tokens,
          "mechanical",
          session,
          "leaf",
          started,
          emit,
        )
      ) {
        into.stored.push(inserted.id);
        mechanicalLeafCount++;
        reportFallbackStored(
          "leaf",
          3,
          session,
          [chunkHead.entryId, chunkTail.entryId],
          sourceChars,
          inserted.id,
          emit,
          truncated === plain,
        );
      }
      return;
    }
    reportFallbackStored(
      "leaf",
      3,
      session,
      [chunkHead.entryId, chunkTail.entryId],
      sourceChars,
      inserted.id,
      emit,
      truncated === plain,
    );
    into.stored.push(inserted.id);
    mechanicalLeafCount++;
    emit({
      event: "lcm",
      kind: "summary-stored",
      stage: "leaf",
      level: 3,
      quality: "mechanical",
      depth: 0,
      tokens,
      summaryId: inserted.id,
      session,
      span: [chunkHead.entryId, chunkTail.entryId],
      durationMs,
    });
  }
  // Another writer can claim part of a chunk between the snapshot above and the
  // insert below, so the range is re-asked after the model answers and checked
  // with no await before the insert, leaving no gap for another claim.
  async function storeLeaf(rangeHead: string, rangeTail: string, into: ChunkLeaves): Promise<void> {
    let remaining = uncovered(rangeHead, rangeTail);
    while (remaining.length > 0) {
      const chunkHead = remaining[0];
      const chunkTail = remaining[remaining.length - 1];
      if (!chunkHead || !chunkTail) return;
      // A body that has a file handle is represented by the handle and its
      // description: the node names the file instead of summarizing the first
      // slice of it. The message row keeps every character, so nothing is lost
      // and the clip metric stays quiet.
      const refs = store.filesForMessages(remaining.map((m) => m.id));
      const refByMessage = new Map(refs.map((r) => [r.messageId, r]));
      if (
        mechanicalTools.length > 0 &&
        remaining.length > 0 &&
        remaining.every((m) => mechanicalIds.has(m.id))
      ) {
        await storeMechanicalLeaf(remaining, chunkHead, chunkTail, into);
        return;
      }
      let sourceClipped = false;
      let mixedSkipped = false;
      // A post-split re-cap can join noisy and ordinary runs, so a mixed
      // range keeps full provenance but prompts only ordinary messages.
      // Contiguous spans stay intact for the span index and the frontier.
      // Skipped noisy bodies count as clipped source, so the leaf stays
      // healable and never reads as clean.
      const unread: UnreadPart[] = [];
      const items = remaining.flatMap((m) => {
        if (mechanicalIds.has(m.id)) {
          mixedSkipped = true;
          return [];
        }
        const ref = refByMessage.get(m.id);
        // The summarizer never reads a stored body unmasked. The mask runs on
        // the whole body rather than on the clipped copy, so a value that
        // straddles the clip point cannot leak as a fragment.
        if (ref) {
          return [{ role: m.role, text: filePreviewText(maskedFile(ref, m.text, redact)) }];
        }
        const clipped = clipSource(redact(m.text), m, maxChunkChars);
        if (clipped.unread !== undefined) {
          sourceClipped = true;
          unread.push(withPlace(store, m.id, clipped.unread));
          emit({
            event: "lcm",
            kind: "summary-input-clipped",
            session,
            entryId: m.entryId,
            keptChars: maxChunkChars,
            droppedChars: clipped.unread.to - clipped.unread.from,
          });
        }
        return [{ role: m.role, text: clipped.text }];
      });
      const sourceChars = items.reduce((n, m) => n + m.text.length, 0);
      const started = Date.now();
      const answer = await summarizeWithEscalation(items, leafChunkBudget / 2, llm, session);
      if (isRefused(answer)) return;
      const { text, level } = answer;
      const claimed = uncovered(chunkHead.entryId, chunkTail.entryId);
      const ours =
        claimed.length === remaining.length && claimed.every((m, i) => m.id === remaining[i]?.id);
      if (!ours) {
        // Another run committed part of the range while the model ran, so this
        // text says too much. What is left gets its own, in one leaf even if a
        // summary now lies between: a frontier shows both.
        emit({
          event: "lcm",
          kind: "summary-skipped-covered",
          stage: "leaf",
          session,
          span: [chunkHead.entryId, chunkTail.entryId],
          messages: claimed.length,
        });
        remaining = claimed;
        continue;
      }
      const notes = { parts: unread, more: { messages: 0, missing: 0 } };
      const stored = storedSummaryText(text, level, redact, notes);
      const tokens = estimateTokens(stored);
      const quality = leafQuality(level, sourceClipped || mixedSkipped);
      const isWhole = isKeptWhole(answer) && !sourceClipped && !mixedSkipped && refs.length === 0;
      const inserted = store.insertSummary({
        kind: "leaf",
        text: stored,
        tokens,
        depth: 0,
        quality,
        firstEntryId: chunkHead.entryId,
        lastEntryId: chunkTail.entryId,
        messageIds: remaining.map((m) => m.id),
        fileIds: [...new Set(refs.map((r) => r.fileId))],
        ...(answer.thoroughText === undefined
          ? {}
          : { thoroughText: withUnread(answer.thoroughText, notes) }),
      });
      const durationMs = Date.now() - started;
      if (!inserted.created) {
        reportSkippedExisting(
          inserted.id,
          inserted.existingTokens,
          session,
          "leaf",
          0,
          [chunkHead.entryId, chunkTail.entryId],
          tokens,
          durationMs,
          emit,
        );
        if (inserted.foreignLive) {
          into.claimed.push({
            id: inserted.id,
            depth: 0,
            firstEntryId: chunkHead.entryId,
            lastEntryId: chunkTail.entryId,
            text: inserted.existingText,
          });
        }
        if (
          inserted.own &&
          replaceIfSmaller(
            store,
            inserted.id,
            inserted.existingTokens,
            stored,
            tokens,
            quality,
            session,
            "leaf",
            started,
            emit,
          )
        ) {
          into.stored.push(inserted.id);
          reportFallbackStored(
            "leaf",
            level,
            session,
            [chunkHead.entryId, chunkTail.entryId],
            sourceChars,
            inserted.id,
            emit,
            isWhole,
          );
        }
        return;
      }
      reportFallbackStored(
        "leaf",
        level,
        session,
        [chunkHead.entryId, chunkTail.entryId],
        sourceChars,
        inserted.id,
        emit,
        isWhole,
      );
      if (tokens > targetTokens || answer.retried) {
        reportOversize(
          "leaf",
          0,
          tokens,
          leafChunkBudget / 2,
          answer,
          [chunkHead.entryId, chunkTail.entryId],
          session,
          inserted.id,
          emit,
        );
      }
      into.stored.push(inserted.id);
      emit({
        event: "lcm",
        kind: "summary-stored",
        stage: "leaf",
        level,
        quality,
        depth: 0,
        tokens,
        summaryId: inserted.id,
        session,
        span: [chunkHead.entryId, chunkTail.entryId],
        durationMs,
      });
      return;
    }
  }
  const leavesOf = (parts: StoredMessage[][]): Promise<ChunkLeaves[]> =>
    sideBySide(parts, async (chunk) => {
      const into: ChunkLeaves = { stored: [], claimed: [] };
      const rangeHead = chunk[0];
      const rangeTail = chunk[chunk.length - 1];
      if (rangeHead && rangeTail && !hasRefused) {
        await storeLeaf(rangeHead.entryId, rangeTail.entryId, into);
      }
      return into;
    });
  const leaves = await leavesOf(chunks);
  if (!hasRefused && olderNow.length > 0) {
    leaves.push(...(await leavesOf(olderNow)));
    // Without them the older text stays in front, and the span has its summaries.
    hasRefused = false;
  }
  const leafIds = leaves.flatMap((chunk) => chunk.stored);

  const { from, front } = ((): { from: string; front?: string } => {
    if (root !== undefined && untold(root).length === 0) {
      const isCutBefore = (kept: string): boolean =>
        mechanicalTools.length === 0 &&
        kept !== root &&
        store
          .frontier(root, bounds.lastEntryId)
          .some((node) => isMechanicalNode(node) && !isBeforeOrAt(store, kept, node.firstEntryId));
      // A cut tells less than the host's text, but that one can be made from a cut as well,
      // and then it tells less than all the others. So both stay until the cut is
      // repaired, or another summary is made of it and its neighbours.
      return host && host.isOurs !== true && isCutBefore(host.keptFrom)
        ? { from: root, front: host.text }
        : { from: root };
    }
    if (host && untold(host.keptFrom).length === 0) {
      return { from: host.keptFrom, front: host.text };
    }
    return input.previousSummary
      ? { from: spanStart, front: input.previousSummary }
      : { from: root ?? spanStart };
  })();
  let frontier = store.frontier(from, bounds.lastEntryId);
  const condensedIds: number[] = [];
  let frontierTok = frontierTokens(frontier);
  /** The node this pass wrote for the group, or undefined when it wrote none. */
  async function storeCondensed(group: readonly SummaryNode[]): Promise<number | undefined> {
    const groupHead = group[0];
    if (!groupHead || hasRefused) return undefined;
    const depth = parentDepth(group);
    const started = Date.now();
    const end = endOf(group, placesOf(store, group));
    const span: [string, string] = [groupHead.firstEntryId, end.lastEntryId];
    const sourceChars = group.reduce((n, s) => n + s.text.length, 0);
    // No clean source in mechanical-only groups, so truncate without a call;
    // heal repairs leaves first, as with any tainted ancestor.
    const children = group.map((n) => splitUnread(n.text));
    const notes = joinUnread(children.map(({ unread }) => unread));
    const source = children.map(({ text }) => ({ role: "summary", text: redact(text) }));
    const mechanicalGroup = mechanicalTools.length > 0 && group.every((n) => isMechanicalNode(n));
    const answer = mechanicalGroup
      ? null
      : await summarizeWithEscalation(source, targetTokens, llm, session);
    if (isRefused(answer)) return undefined;
    const { text, level } =
      answer ??
      (() => {
        const plain = source.map((n) => `[summary]\n${n.text}`).join("\n\n");
        return { text: deterministicTruncate(plain, LEVEL3_TOKENS), level: 3 as const };
      })();
    const stored = storedSummaryText(text, level, redact, notes);
    const tokens = estimateTokens(stored);
    const quality = condensedQuality(level, group);
    const isWhole = answer !== null && isKeptWhole(answer);
    const inserted = store.insertSummary({
      kind: "condensed",
      text: stored,
      tokens,
      depth,
      quality,
      firstEntryId: span[0],
      lastEntryId: span[1],
      childSummaryIds: group.map((n) => n.id),
      // A parent inherits its children's handles, which is how a top-level
      // node answers "which files does this cover" without expanding.
      fileIds: store.fileIdsForSummaries(group.map((n) => n.id)),
      ...(answer?.thoroughText === undefined
        ? {}
        : { thoroughText: withUnread(answer.thoroughText, notes) }),
    });
    const durationMs = Date.now() - started;
    if (!inserted.created) {
      // A second pass condensed the same group: the span-unique index
      // discarded this row, which otherwise reads as a fresh insert.
      reportSkippedExisting(
        inserted.id,
        inserted.existingTokens,
        session,
        "condensed",
        depth,
        span,
        tokens,
        durationMs,
        emit,
      );
      if (
        inserted.own &&
        // The same span can also belong to a parent of other children.
        group.every((n) => store.parentSummaryIds(n.id).includes(inserted.id)) &&
        replaceIfSmaller(
          store,
          inserted.id,
          inserted.existingTokens,
          stored,
          tokens,
          quality,
          session,
          "condensed",
          started,
          emit,
        )
      ) {
        if (mechanicalGroup) mechanicalCondensedCount++;
        reportFallbackStored(
          "condensed",
          level,
          session,
          span,
          sourceChars,
          inserted.id,
          emit,
          isWhole,
        );
        return inserted.id;
      }
      return undefined;
    }
    if (mechanicalGroup) mechanicalCondensedCount++;
    reportFallbackStored(
      "condensed",
      level,
      session,
      span,
      sourceChars,
      inserted.id,
      emit,
      isWhole,
    );
    if (!mechanicalGroup && answer && (tokens > targetTokens || answer.retried)) {
      reportOversize(
        "condensed",
        depth,
        tokens,
        targetTokens,
        answer,
        span,
        session,
        inserted.id,
        emit,
      );
    }
    emit({
      event: "lcm",
      kind: "summary-stored",
      stage: "condensed",
      level,
      quality,
      depth,
      tokens,
      summaryId: inserted.id,
      session,
      span,
      durationMs,
    });
    return inserted.id;
  }
  let claimed = false;
  while (!hasRefused && frontier.length >= 2 && frontierTok > targetTokens) {
    const batch = condensationBatch(store, frontier, targetTokens, maxDepth);
    if (batch.length === 0) break;
    const written = await sideBySide(batch, storeCondensed);
    condensedIds.push(...written.filter((id) => id !== undefined));
    const before = frontier;
    frontier = store.frontier(from, bounds.lastEntryId);
    frontierTok = frontierTokens(frontier);
    // Another live run holds these groups and its rows stay hidden until it
    // commits, so asking again would condense the same nodes forever.
    claimed = frontier.length === before.length && frontier.every((n, i) => n.id === before[i]?.id);
    if (claimed) break;
  }

  // The loop is out of legal groups: a node covering the whole span has no
  // sibling to pair with, so the only way back under budget without growing the
  // DAG is to make that node smaller. Its text is already a summary, and any
  // overshoot counts, which is the same twice-the-target bar the final render
  // clips at, so the reduction hits exactly the nodes that would be cut.
  const lone = frontier.length === 1 ? frontier[0] : undefined;
  // A lone mechanical node under an opted-in list already stores the
  // truncate, so skip the re-summarize call.
  const loneMechanical = lone !== undefined && mechanicalTools.length > 0 && isMechanicalNode(lone);
  if (!hasRefused && lone && frontierTok > targetTokens * 2 && !loneMechanical) {
    const beforeTokens = lone.tokens;
    const started = Date.now();
    const whole = splitUnread(lone.text);
    const answer = await summarizeTerse(
      [{ role: "summary", text: redact(whole.text) }],
      targetTokens,
      llm,
      session,
    );
    const stored = storedSummaryText(answer.text, answer.level, redact, whole.unread);
    const tokens = estimateTokens(stored);
    const quality = reducedQuality(answer.level, lone.quality);
    if (
      // It is too long, but whole.
      !(opts?.refuseCuts === true && answer.isCut === true) &&
      replaceIfSmaller(
        store,
        lone.id,
        beforeTokens,
        stored,
        tokens,
        quality,
        session,
        lone.kind,
        started,
        emit,
      )
    ) {
      reportFallbackStored(
        lone.kind,
        answer.level,
        session,
        [lone.firstEntryId, lone.lastEntryId],
        lone.text.length,
        lone.id,
        emit,
        isKeptWhole(answer),
      );
      emit({
        event: "lcm",
        kind: "condensation-reduced",
        session,
        summaryId: lone.id,
        depth: lone.depth,
        level: answer.level,
        beforeTokens,
        afterTokens: tokens,
        targetTokens,
        frontierTokens: frontierTok,
      });
      frontier = store.frontier(from, bounds.lastEntryId);
      frontierTok = frontierTokens(frontier);
    }
  }

  const incomplete = (): CompactionOutcome => ({
    kind: "stored",
    isIncomplete: true,
    summaryText: "",
    leafSummaryIds: leafIds,
    condensedSummaryIds: condensedIds,
    ingested: ingestStats.inserted,
  });
  if (hasRefused) return incomplete();

  // The loop ends without meeting the budget exactly when no legal group is
  // left: one node covers the span, or no two adjacent nodes share a depth
  // (or none may grow past the cap). Silence here is indistinguishable from
  // "the frontier fits", so the stall records its reason.
  if (frontier.length > 0 && frontierTok > targetTokens) {
    emit({
      event: "lcm",
      kind: "condensation-stalled",
      reason: claimed ? "claimed" : stallReason(store, frontier),
      session,
      nodes: frontier.length,
      minDepth: Math.min(...frontier.map((n) => n.depth)),
      frontierTokens: frontierTok,
      targetTokens,
      cap: maxDepth,
    });
  }

  // A leaf of another live run is not in this run's frontier, so its text joins
  // here: the host can drop the messages for good once it has this answer. That
  // run can have committed in the meantime, hence the second look.
  const claimedLeaves = leaves
    .flatMap((chunk) => chunk.claimed)
    .filter((leaf) => store.getSummary(leaf.id)?.text !== leaf.text);
  const rendered = inRowOrder(store, [
    ...store.frontierAcross(from, bounds.lastEntryId),
    ...claimedLeaves,
  ]);
  if (rendered.length === 0) {
    // for, so a pass that stored anything renders something: nothing to render
    // means the span's messages were already memory.
    return nothing("covered", ingestStats.inserted);
  }
  let finalText = renderFrontier(rendered);
  const ownTokens = estimateTokens(finalText);
  if (front) finalText = `${front}\n\n${finalText}`;
  // A model reads this text next. Masked before the cut, like every source.
  finalText = redact(finalText);
  if (isWaiting) {
    // The host drops the messages for this text, so it is whole, or the host writes its
    // own. What it wrote before is not ours to shorten, and does not count. Ours is too
    // long only if it does not even halve what it stands for.
    const replaced =
      input.span.reduce((sum, entry) => sum + estimateTokens(entry.text), 0) +
      estimateTokens(input.previousSummary ?? "") -
      estimateTokens(front ?? "");
    if (ownTokens > Math.max(targetTokens * 2, replaced / 2)) return incomplete();
  } else if (estimateTokens(finalText) > targetTokens * 2) {
    const beforeTokens = estimateTokens(finalText);
    finalText = deterministicTruncate(finalText, targetTokens);
    // The blocking and async regimes hand this text to the model as the
    // whole memory of the span, so a clip here is a silent quality loss.
    emit({
      event: "lcm",
      kind: "summary-final-truncated",
      stage: opts?.stage ?? "direct",
      session,
      span,
      beforeTokens,
      afterTokens: estimateTokens(finalText),
    });
  }

  emit({
    event: "lcm",
    kind: "compaction-complete",
    session,
    leaves: leafIds.length,
    condensed: condensedIds.length,
    ingested: ingestStats.inserted,
    span,
  });

  return {
    kind: "stored",
    summaryText: finalText,
    leafSummaryIds: leafIds,
    condensedSummaryIds: condensedIds,
    ingested: ingestStats.inserted,
    mechanicalLeaves: mechanicalLeafCount,
    mechanicalCondensed: mechanicalCondensedCount,
  };
}

function reportOversize(
  stage: "leaf" | "condensed",
  depth: number,
  tokens: number,
  targetTokens: number,
  answer: EscalationResult,
  span: [string, string],
  session: string | undefined,
  summaryId: number,
  emit: MetricsSink,
): void {
  emit({
    event: "lcm",
    kind: "summary-oversized",
    stage,
    depth,
    session,
    tokens,
    targetTokens,
    sourceTokens: answer.sourceTokens,
    retried: answer.retried,
    level: answer.level,
    span,
    summaryId,
  });
}

/** A discarded attempt much smaller than the stored row wins the span, unless
 * that row has a parent: a parent's text was derived from its children, so
 * rewriting a child under it leaves the parent describing text that is gone.
 * The displaced text is kept as the node's rich tier when there is none. */
const REPLACE_MARGIN = 0.75;
function replaceIfSmaller(
  store: PassStore,
  id: number,
  existingTokens: number,
  text: string,
  tokens: number,
  quality: SummaryQuality,
  session: string | undefined,
  stage: "leaf" | "condensed",
  started: number,
  emit: MetricsSink,
): boolean {
  if (existingTokens <= 0 || tokens > existingTokens * REPLACE_MARGIN) return false;
  if (store.parentSummaryIds(id).length > 0) return false;
  const displaced = store.getSummary(id);
  // A clean node is the best memory this span has, and a mechanical answer is
  // worse than every other verdict. Neither can displace a better row.
  if (displaced?.quality === "clean" && quality !== "clean") return false;
  if (displaced !== undefined && displaced.quality !== "mechanical" && quality === "mechanical") {
    return false;
  }
  store.updateSummaryText(id, text, tokens, quality);
  if (displaced !== undefined && displaced.thoroughText === undefined) {
    store.setThoroughText(id, displaced.text);
  }
  emit({
    event: "lcm",
    kind: "summary-replaced",
    stage,
    session,
    summaryId: id,
    beforeTokens: existingTokens,
    afterTokens: tokens,
    ...(displaced === undefined ? {} : { qualityBefore: displaced.quality }),
    qualityAfter: quality,
    durationMs: Date.now() - started,
  });
  return true;
}

/** A leaf that omitted listed noisy bodies is clipped, like a length clip:
 * the model did not see the full source, but heal reads the full rows. */
function leafQuality(level: SummaryLevel, sourceClipped: boolean): SummaryQuality {
  if (level === 3) return "mechanical";
  return sourceClipped ? "clipped" : "clean";
}

function condensedQuality(level: SummaryLevel, children: readonly SummaryNode[]): SummaryQuality {
  if (level === 3) return "mechanical";
  return children.some((child) => !isClean(child)) ? "derived" : "clean";
}

function reducedQuality(level: SummaryLevel, previous: SummaryQuality): SummaryQuality {
  if (level === 3) return "mechanical";
  return previous === "clean" ? "clean" : "derived";
}

/** A row can be clean by verdict and still carry the mechanical prefix when it
 * was imported or written before quality existed; compaction treats that as a
 * non-clean child. */
function isClean(node: SummaryNode): boolean {
  return node.quality === "clean" && !node.text.startsWith(TRUNCATED_SUMMARY_PREFIX);
}

function storedSummaryText(
  text: string,
  level: SummaryLevel,
  redact: (t: string) => string,
  unread: Unread,
): string {
  const told = level === 3 ? `${TRUNCATED_SUMMARY_PREFIX}\n${redact(text)}` : redact(text);
  return withUnread(told, unread);
}

function reportFallbackStored(
  stage: SummaryStage,
  level: SummaryLevel,
  session: string | undefined,
  span: MetricSpan,
  sourceChars: number,
  summaryId: number,
  emit: MetricsSink,
  isWhole: boolean,
): void {
  if (level !== 3) return;
  emit({
    event: "lcm",
    kind: "summary-fallback-stored",
    stage,
    session,
    span,
    sourceChars,
    summaryId,
    ...(isWhole ? { isWhole } : {}),
  });
}

/** The model has answered, and no answer was shorter than the source. So the source stands
 * there itself, without a cut. */
function isKeptWhole({ level, isCut }: { level: SummaryLevel; isCut?: boolean }): boolean {
  return level === 3 && isCut !== true;
}

function reportSkippedExisting(
  id: number,
  existingTokens: number,
  session: string | undefined,
  stage: "leaf" | "condensed",
  depth: number,
  span: [string, string],
  attemptedTokens: number,
  durationMs: number,
  emit: MetricsSink,
): void {
  emit({
    event: "lcm",
    kind: "summary-skipped-existing",
    stage,
    session,
    summaryId: id,
    depth,
    span,
    attemptedTokens,
    existingTokens,
    durationMs,
  });
}

function nothing(reason: CompactionNoopReason, ingested: number): CompactionOutcome {
  return { kind: "nothing", reason, ingested };
}

type IsNext = (before: StoredMessage, after: StoredMessage) => boolean;

function chunkContiguous(
  messages: readonly StoredMessage[],
  budget: number,
  isNext: IsNext,
): StoredMessage[][] {
  const chunks: StoredMessage[][] = [];
  let current: StoredMessage[] = [];
  let currentTokens = 0;
  for (const m of messages) {
    const t = estimateTokens(m.text);
    const previous = current.at(-1);
    if (previous && (!isNext(previous, m) || currentTokens + t > budget)) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(m);
    currentTokens += t;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Whether the first of two stored messages is the older one, or both are the same. */
function isBeforeOrAt(store: PassStore, first: string, second: string): boolean {
  return store.spanBounds([first, second])?.firstEntryId === first;
}

function inRowOrder(store: PassStore, summaries: readonly PlainSummary[]): PlainSummary[] {
  const rows = store.rowsOf(summaries.map((summary) => summary.firstEntryId));
  return [...summaries].sort(
    (a, b) => (rows.get(a.firstEntryId) ?? 0) - (rows.get(b.firstEntryId) ?? 0),
  );
}

/** Only neighbours merge, even if that leaves more chunks than the limit: a leaf
 * around an already summarized message can only be sent together with it. */
function mergeToLimit(
  chunks: StoredMessage[][],
  maxChunks: number,
  isNext: IsNext,
): StoredMessage[][] {
  if (chunks.length <= maxChunks) return chunks;
  const per = Math.ceil(chunks.length / maxChunks);
  const merged: StoredMessage[][] = [];
  let taken = per;
  for (const chunk of chunks) {
    const last = merged[merged.length - 1];
    const [end, start] = [last?.at(-1), chunk[0]];
    if (last && end && start && taken < per && isNext(end, start)) {
      last.push(...chunk);
      taken++;
    } else {
      merged.push([...chunk]);
      taken = 1;
    }
  }
  return merged;
}

function frontierTokens(frontier: readonly SummaryNode[]): number {
  return estimateTokens(renderFrontier(frontier));
}

/** The rows a summary begins and ends at. */
interface Place {
  first: number;
  last: number;
}
type Places = ReadonlyMap<SummaryNode, Place>;

function placesOf(store: PassStore, nodes: readonly SummaryNode[]): Map<SummaryNode, Place> {
  const rows = store.rowsOf(nodes.flatMap((node) => [node.firstEntryId, node.lastEntryId]));
  const rowOf = (entryId: string) => rows.get(entryId) ?? 0;
  return new Map(
    nodes.map((node) => [node, { first: rowOf(node.firstEntryId), last: rowOf(node.lastEntryId) }]),
  );
}

/** The one of these summaries that ends last. The last one can lie inside an
 * earlier one. */
function endOf(group: readonly SummaryNode[], places: Places): SummaryNode {
  const lastRow = (node: SummaryNode) => places.get(node)?.last ?? Number.POSITIVE_INFINITY;
  return group.reduce((end, node) => (lastRow(node) >= lastRow(end) ? node : end));
}

/** The next group to condense: the oldest one in the shallowest run of two or
 * more, capped at MAX_DAG_FANOUT. Shallowest first keeps the tree balanced and
 * the depth cap unreachable, since a parent mixing depths grows the frontier
 * instead of shrinking it. */
export function condensationGroup(
  frontier: readonly SummaryNode[],
  opts?: {
    maxDepth?: number;
    places?: Places;
    /** False for a group whose parent the store would refuse. */
    isFree?: (group: readonly SummaryNode[]) => boolean;
  },
): SummaryNode[] | undefined {
  const maxDepth = opts?.maxDepth ?? MAX_DAG_DEPTH;
  const runs = runsOf(frontier, opts?.places ?? new Map());
  for (const { nodes } of runs.toSorted((a, b) => a.depth - b.depth)) {
    for (let start = 0; start + 2 <= nodes.length; start++) {
      for (let size = Math.min(MAX_DAG_FANOUT, nodes.length - start); size >= 2; size--) {
        const group = nodes.slice(start, start + size);
        // The cap filters candidates; it never ends the pass by itself.
        if (parentDepth(group) <= maxDepth && (opts?.isFree?.(group) ?? true)) return group;
      }
    }
  }
  return undefined;
}

function parentDepth(group: readonly SummaryNode[]): number {
  return Math.max(...group.map((node) => node.depth)) + 1;
}

/** Every group the pass is sure to condense, in the order it would pick them one
 * at a time. A chosen group stands in as an empty parent, the smallest it can
 * be: a frontier still over target with that stand-in is over target whatever
 * the parent says, so the next group is needed too. A group that would contain
 * a stand-in needs text no one has written yet, so it waits for the next batch. */
function condensationBatch(
  store: PassStore,
  frontier: readonly SummaryNode[],
  targetTokens: number,
  maxDepth: number,
): SummaryNode[][] {
  const batch: SummaryNode[][] = [];
  const pending = new Set<SummaryNode>();
  const places = placesOf(store, frontier);
  const isFree = (group: readonly SummaryNode[]) =>
    !store.hasParentOver(group[0]!.firstEntryId, endOf(group, places).lastEntryId);
  let rest = [...frontier];
  while (rest.length >= 2 && frontierTokens(rest) > targetTokens) {
    const group = condensationGroup(rest, { maxDepth, places, isFree });
    const head = group?.[0];
    if (!group || !head || group.some((node) => pending.has(node))) break;
    batch.push(group);
    const end = endOf(group, places);
    const parent: SummaryNode = {
      ...head,
      depth: parentDepth(group),
      lastEntryId: end.lastEntryId,
      text: "",
    };
    pending.add(parent);
    places.set(parent, { first: places.get(head)!.first, last: places.get(end)!.last });
    rest = rest.flatMap((node) => (node === head ? [parent] : group.includes(node) ? [] : [node]));
  }
  return batch;
}

/** Run every item, at most `PARALLEL_SUMMARIES` at once, and answer in item
 * order whichever finished first. After a failure nothing
 * new starts, and the failure is thrown only once the calls in flight are done:
 * a call that outlived the pass would write into a run already abandoned. */
async function sideBySide<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const queue = items.entries();
  const results: R[] = [];
  const failures: unknown[] = [];
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) {
      try {
        results[index] = await run(item);
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) return;
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_SUMMARIES, items.length) }, worker));
  if (failures.length > 0) throw failures[0];
  return results;
}

function stallReason(
  store: PassStore,
  frontier: readonly SummaryNode[],
): "depth-cap" | "no-same-depth-run" {
  const places = placesOf(store, frontier);
  return condensationGroup(frontier, { maxDepth: Number.POSITIVE_INFINITY, places })
    ? "depth-cap"
    : "no-same-depth-run";
}

/** Neighbours of one depth. A summary that lies inside an earlier one goes with
 * its neighbours on both sides, whatever its depth: between two parents it would
 * keep them apart for ever. */
function runsOf(
  frontier: readonly SummaryNode[],
  places: Places,
): Array<{ depth: number; nodes: SummaryNode[] }> {
  const runs: Array<{ depth: number; nodes: SummaryNode[] }> = [];
  let end = Number.NEGATIVE_INFINITY;
  let inside: SummaryNode[] = [];
  for (const node of frontier) {
    const last = places.get(node)?.last;
    const run = runs.at(-1);
    if (run && last !== undefined && last <= end) {
      run.nodes.push(node);
      inside.push(node);
      continue;
    }
    if (run?.depth === node.depth) run.nodes.push(node);
    else runs.push({ depth: node.depth, nodes: [...inside, node] });
    end = Math.max(end, last ?? end);
    inside = [];
  }
  return runs;
}

/** Mechanical by verdict, or by the stored truncate marker old rows keep. */
function isMechanicalNode(node: SummaryNode): boolean {
  return node.quality === "mechanical" || node.text.startsWith(TRUNCATED_SUMMARY_PREFIX);
}

/** Split a chunk so a noisy result isolates from the prose around it. */
function splitByMechanical(
  chunk: StoredMessage[],
  mechanicalIds: ReadonlySet<number>,
): StoredMessage[][] {
  if (chunk.length === 0 || mechanicalIds.size === 0) return chunk.length === 0 ? [] : [chunk];
  const runs: StoredMessage[][] = [];
  let current: StoredMessage[] = [];
  let currentFlag: boolean | undefined;
  for (const m of chunk) {
    const flag = mechanicalIds.has(m.id);
    if (current.length === 0) {
      current = [m];
      currentFlag = flag;
    } else if (flag === currentFlag) {
      current.push(m);
    } else {
      runs.push(current);
      current = [m];
      currentFlag = flag;
    }
  }
  if (current.length > 0) runs.push(current);
  return runs;
}
