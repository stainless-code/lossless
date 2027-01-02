import { createHash } from "node:crypto";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type ExtensionAPI,
  type ExtensionContext,
  type ProjectedSessionEntry,
  type SessionEntry,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { errorText, lcmFilePath, lcmHomePath, lcmStoreDirs, withRepairedCuts } from "lossless-core";
import { LcmStore, normalizeRole } from "lossless-core";
import {
  ingestHistory,
  entryToText,
  isIngestible,
  nextIngestWatermark,
  payloadOf,
  computeRawIngestDelta,
  cutNotice,
  type IngestStats,
  type IngestWatermark,
  type IngestibleEntry,
} from "lossless-core";
import { runCompaction, type CompactionInput } from "lossless-core";
import { makeLlm, resetSummarizerState } from "lossless-core";
import {
  cutIndexFor,
  buildSynthetic,
  contextChars,
  projectionChars,
  type AlignedEntry,
} from "lossless-core";
import {
  CALIBRATION_MIN_SAMPLES,
  CALIBRATION_SAMPLE_CAP,
  calibrate,
  scaledBudget,
  STALE_REPORT_SHARE,
  tokensFromChars,
  type EstimateSample,
} from "lossless-core";
import {
  nextAction,
  cutMayReplace,
  effectiveThresholds,
  mergeZone,
  thresholdConflicts,
  type CommitState,
} from "lossless-core";
import { windowFromError } from "lossless-core";
import { WINDOW_SOURCE_PROVIDER } from "lossless-core";
import { appendMetric, usageRecord, type MetricSpan } from "lossless-core";
import {
  applyContextPolicy,
  resolveCompactionSpan,
  shouldKickBoundary,
  type FailedBoundary,
} from "lossless-core";
import { makeRedact } from "lossless-core";

import { takeFromOrigin } from "./fork.ts";
import { carriesCount, lastCount, piModelHost, piModelKey, piReader } from "./host.ts";
import {
  createGrepTool,
  createDescribeTool,
  createExpandQueryTool,
  type SessionRoots,
} from "./tools/recall.ts";
import { registerLcmCommand } from "./ui/command.ts";
import {
  type LcmConfig,
  readLcmConfig,
  writeLcmConfig,
  DEFAULT_CONFIG,
  passConditions,
  staleReason,
} from "./ui/config-io.ts";

interface SentRequest {
  model: string;
  /** The pin whose projection it carried, null for raw history, and undefined
   * when that is not known. */
  pin: CommitState | null | undefined;
}

interface LearnedModel {
  charsPerToken: number | null;
  /** The window a provider stated: Pi's belief is wrong in the state that
   * produced it, and the correction outlives the session. */
  window: number | null;
  samples: EstimateSample[];
}

let store: LcmStore | undefined;
let sessionPath = "";
let sessionFilePath: string | undefined;
let config: LcmConfig = {};
let commitState: CommitState | null = null;
/** The pin came out of the store, and no request has shown yet that it fits. */
let isPinRestored = false;
/** The first message behind the cut. Whoever has it has the same messages before it, while
 * another branch can have a message with the same text at the same place. */
let pinnedEntryId = "";
let clampNotified = false;
let hasToldUnlinked = false;
let pinnedModelKey = "";
let pinnedWindow = 0;
let overflowFloor: number | null = null;
let storeGeneration = 0;
let ingestWatermark: IngestWatermark | null = null;
let sessionTag = "";
/** The model of the last request, which is the one a provider error or a count
 * describes even when the user has picked another since. */
let requestModelKey = "";
let lastEstimateSample: (EstimateSample & { pin: CommitState | null }) | null = null;
/** Pi counts the raw history itself when no answer measured it. */
const RAW_ESTIMATE: SentRequest = { model: "", pin: null };
const UNKNOWN_REQUEST: SentRequest = { model: "", pin: undefined };
let sentRequest: SentRequest = RAW_ESTIMATE;
/** The last request Pi has a count for: a failed one leaves the older count in place. */
let measuredRequest: SentRequest = sentRequest;
const learnedModels = new Map<string, LearnedModel>();
let configProblems: string[] = [];
const failedBoundaries = new Map<string, FailedBoundary>();

function assertNever(outcome: never): undefined {
  throw new Error(`unhandled context outcome: ${JSON.stringify(outcome)}`);
}

function sessionRoots(): SessionRoots | undefined {
  if (sessionPath === "") return undefined;
  return {
    sessionsRoot: lcmHomePath("sessions"),
    storesDir: lcmStoreDirs(),
    // Pi starts an extension in the session's working directory, and the header
    // of every session file records the same path, which is what the filter
    // compares against.
    cwd: process.cwd(),
    excludeHash: sessionPath.slice(sessionPath.lastIndexOf("/") + 1).replace(/\.db$/, ""),
  };
}

function lcmDataPath(sessionFile: string | undefined): string {
  if (sessionFile) {
    const h = createHash("sha256").update(sessionFile).digest("hex").slice(0, 16);
    return lcmFilePath("lcm", `${h}.db`);
  }
  const h = createHash("sha256").update(`ephemeral:${process.cwd()}`).digest("hex").slice(0, 16);
  return lcmFilePath("lcm", `scratch-${h}.db`);
}

function openStore(): LcmStore | undefined {
  if (sessionPath === "") return undefined;
  if (!store) {
    store = new LcmStore(sessionPath);
    if (sessionFilePath !== undefined) store.recordSessionFile(sessionFilePath);
  }
  return store;
}

/** What this session knows about a model. A value holds once it is known, so a
 * budget does not move under a session while its calibration settles. */
function learned(modelKey: string): LearnedModel {
  let model = learnedModels.get(modelKey);
  if (!model) {
    model = { charsPerToken: null, window: null, samples: [] };
    learnedModels.set(modelKey, model);
  }
  if (modelKey !== "" && (model.charsPerToken === null || model.window === null)) {
    const stored = store?.getModelState(modelKey);
    model.charsPerToken ??= stored?.charsPerToken ?? null;
    model.window ??= stored?.contextWindow ?? null;
  }
  return model;
}

const PIN_NOTE = "pi-pin";
/** When the last answer was written that counted a request with this pin. Any other count
 * is about something else: the raw history while assembly was off or the plugin was not
 * there, or a request before the cut. */
const COUNTED_NOTE = "pi-pin-counted";

/** All of them or none: a new pin beside the count of the old one would be trusted. */
function note(values: Readonly<Record<string, string | null>>): void {
  try {
    store?.transaction(() => {
      for (const [key, value] of Object.entries(values)) store?.setNote(key, value);
    });
  } catch {
    // The session goes on all the same. Only a restart would not know of this.
  }
}

/** What it takes to send the same projection again after a restart. Not its text: the
 * summaries are in the store, and the mask can be another one by then. */
interface SavedPin extends Pick<
  CommitState,
  "cutCount" | "tailKey" | "summaryId" | "appliedAtOccupancy"
> {
  applied: Array<Pick<CommitState["applied"][number], "id" | "tier">>;
  modelKey: string;
  window: number;
  entryId: string;
}

/** Every change of the pin goes through here, so that the next process begins where this
 * one ended. */
function setPin(next: CommitState | null): void {
  if (next === commitState) return;
  commitState = next;
  isPinRestored = false;
  const saved: SavedPin | null = next && {
    cutCount: next.cutCount,
    tailKey: next.tailKey,
    summaryId: next.summaryId,
    appliedAtOccupancy: next.appliedAtOccupancy,
    applied: next.applied.map(({ id, tier }) => ({ id, tier })),
    modelKey: pinnedModelKey,
    window: pinnedWindow,
    entryId: pinnedEntryId,
  };
  note({ [COUNTED_NOTE]: null, [PIN_NOTE]: saved && JSON.stringify(saved) });
}

function restorePin(db: LcmStore, redact: (text: string) => string): void {
  const json = db.note(PIN_NOTE);
  if (json === undefined) return;
  let saved: SavedPin;
  try {
    saved = JSON.parse(json) as SavedPin;
  } catch {
    return;
  }
  const applied = saved.applied.flatMap(({ id, tier }) => {
    const node = db.getSummary(id);
    if (node === undefined) return [];
    const { depth, text, thoroughText, firstEntryId, lastEntryId } = node;
    return {
      id,
      depth,
      text: redact(text),
      ...(thoroughText === undefined ? {} : { thoroughText: redact(thoroughText) }),
      firstEntryId,
      lastEntryId,
      tier,
    };
  });
  // Without one of them, its messages would be told by nobody.
  if (applied.length === 0 || applied.length < saved.applied.length) return;
  const { cutCount, tailKey, summaryId, appliedAtOccupancy } = saved;
  const synthetic = buildSynthetic(applied);
  pinnedEntryId = saved.entryId;
  commitState = { cutCount, tailKey, summaryId, appliedAtOccupancy, applied, synthetic };
  pinnedModelKey = saved.modelKey;
  pinnedWindow = saved.window;
  isPinRestored = true;
}

function startRequest(modelKey: string): void {
  sentRequest = { model: modelKey, pin: null };
  if (modelKey === requestModelKey) return;
  requestModelKey = modelKey;
  overflowFloor = null;
  lastEstimateSample = null;
}

function sampleEstimate(
  chars: number,
  reported: number,
  pin: CommitState | null,
  target: LcmStore | undefined,
): void {
  const previous = lastEstimateSample;
  lastEstimateSample = { chars, tokens: reported, pin };
  if (!previous || previous.pin !== pin || requestModelKey === "") return;
  const charsGrown = chars - previous.chars;
  const tokensGrown = reported - previous.tokens;
  if (charsGrown <= 0 || tokensGrown <= 0) return;
  const { samples, charsPerToken: known } = learned(requestModelKey);
  samples.push({ chars: charsGrown, tokens: tokensGrown });
  if (samples.length > CALIBRATION_SAMPLE_CAP) samples.shift();
  const charsPerToken = calibrate(samples);
  if (known === null || samples.length >= CALIBRATION_MIN_SAMPLES) {
    target?.setModelState(requestModelKey, { charsPerToken, samples: samples.length });
  }
  appendMetric({
    event: "lcm",
    kind: "estimate-calibrated",
    session: sessionTag,
    chars: charsGrown,
    tokens: tokensGrown,
    charsPerToken,
    samples: samples.length,
  });
}

function patchConfig(patch: Partial<LcmConfig>): void {
  config = { ...config, ...patch };
  try {
    writeLcmConfig(config);
  } catch {}
}

function activeEntryIds(
  sessionManager: { getBranch(fromId?: string): SessionEntry[] },
  leafId: string | null,
): Set<string> {
  return new Set((leafId === null ? [] : sessionManager.getBranch(leafId)).map((e) => e.id));
}

function reconcileBranch(
  sessionManager: { getBranch(fromId?: string): SessionEntry[] },
  oldLeafId: string | null,
  newLeafId: string | null,
): { removed: number; restored: number } {
  const db = store;
  if (!db) return { removed: 0, restored: 0 };
  const next = activeEntryIds(sessionManager, newLeafId);
  const previous = activeEntryIds(sessionManager, oldLeafId);
  const restored = db.setRemoved([...next], null);
  const removed = db.setRemoved(
    [...previous].filter((id) => !next.has(id)),
    Date.now(),
  );
  return { removed, restored };
}

const FILE_PATH_ARGS = ["path", "file_path", "filePath"] as const;

function namedPath(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  for (const key of FILE_PATH_ARGS) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function toolCallPath(block: unknown): { id: string; path: string } | undefined {
  if (!block || typeof block !== "object") return undefined;
  const b = block as Record<string, unknown>;
  if (b.type !== "toolCall" && b.type !== "tool_use") return undefined;
  if (typeof b.id !== "string" || b.id.length === 0) return undefined;
  const path = namedPath(b.arguments ?? b.input);
  return path === undefined ? undefined : { id: b.id, path };
}

type EntryMessages = Pick<ProjectedSessionEntry, "sourceEntry" | "messages">;

function collectMessageEntries(entries: readonly SessionEntry[]): AlignedEntry[] {
  return alignEntries(
    entries.map((sourceEntry) => ({
      sourceEntry,
      messages: sessionEntryToContextMessages(sourceEntry),
    })),
  );
}

/** The entries behind the messages of a `context` event, one per message. Pi lists
 * entries that have none there: a message a retry took out again, a compaction
 * that a newer one replaced, and every system message. A cut counted over those
 * lands on the wrong message. */
function collectSentEntries(sessionManager: ExtensionContext["sessionManager"]): AlignedEntry[] {
  // Pi 0.x has no projection, and no edits that would need one.
  const aligned =
    "buildSessionProjection" in sessionManager
      ? alignEntries(sessionManager.buildSessionProjection().entries)
      : collectMessageEntries(
          (sessionManager as { buildContextEntries(): SessionEntry[] }).buildContextEntries(),
        );
  return aligned.filter((entry) => entry.role !== "system");
}

/** Where the memory of a branch begins for a compaction that starts at `spanStart`, and
 * the last summary that Pi wrote by itself. */
function memoryBefore(
  db: LcmStore,
  branch: readonly SessionEntry[],
  spanStart: string,
): Pick<CompactionInput, "frontierFrom" | "hostSummary"> {
  const places = new Map(branch.map((entry, at) => [entry.id, at]));
  const end = places.get(spanStart);
  if (end === undefined) return {};
  // Not every entry is stored: the first message of a branch is the system message.
  const told = collectMessageEntries(branch.slice(0, end)).filter(isIngestible);
  const rows = db.rowsOf(told.map((entry) => entry.entryId));
  /** The first stored message from there on, if none after it is missing in the store. */
  const from = (place: number): string | undefined => {
    const rest = told.filter((entry) => (places.get(entry.entryId) ?? 0) >= place);
    if (!rest.every((entry) => rows.has(entry.entryId))) return undefined;
    return rest[0]?.entryId ?? spanStart;
  };
  // A summary that comes first tells of messages that this session does not have.
  const frontierFrom = told[0]?.role === "compactionSummary" ? undefined : from(0);
  const written = branch.findLast(
    (entry) =>
      entry.type === "compaction" &&
      !(entry.fromHook === true && entry.summary.includes("[lcm:summary #")),
  );
  // Without the message it names, Pi goes on with what comes after the summary itself.
  const kept =
    written?.type === "compaction"
      ? (places.get(written.firstKeptEntryId) ?? (places.get(written.id) ?? 0) + 1)
      : undefined;
  const keptFrom = kept === undefined ? undefined : from(kept);
  return {
    ...(frontierFrom === undefined ? {} : { frontierFrom }),
    ...(written?.type !== "compaction" || keptFrom === undefined
      ? {}
      : { hostSummary: { text: written.summary, keptFrom } }),
  };
}

function alignEntries(entries: readonly EntryMessages[]): AlignedEntry[] {
  const paths = new Map<string, string>();
  for (const { messages } of entries) {
    for (const m of messages) {
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const block of m.content) {
        const call = toolCallPath(block);
        if (call) paths.set(call.id, call.path);
      }
    }
  }
  const out: AlignedEntry[] = [];
  for (const { sourceEntry: e, messages } of entries) {
    const written = Date.parse(e.timestamp);
    for (const m of messages) {
      const payload = messagePayloadOf(m);
      const hint = m.role === "toolResult" ? paths.get(m.toolCallId) : undefined;
      out.push({
        entryId: e.id,
        role: m.role,
        text: contextMessageText(m),
        ...(payload === undefined ? {} : { payload }),
        ...(hint === undefined ? {} : { fileHint: { path: hint } }),
        ...(Number.isFinite(written) ? { timestamp: written } : {}),
      });
    }
  }
  return out;
}

function externalizePolicy(): { largeFileChars: number } | undefined {
  if (config.externalizeFiles === false) return undefined;
  return { largeFileChars: config.largeFileChars ?? 32_000 };
}

function recordIngestStats(stats: IngestStats): void {
  for (const f of stats.files) {
    appendMetric({
      event: "lcm",
      kind: "file-externalized",
      session: sessionTag,
      entryId: f.entryId,
      fileId: f.fileId,
      path: f.path,
      fileKind: f.kind,
      bytes: f.bytes,
    });
  }
  for (const l of stats.largeInline) {
    appendMetric({
      event: "lcm",
      kind: "large-inline",
      session: sessionTag,
      entryId: l.entryId,
      chars: l.chars,
    });
  }
  for (const u of stats.unlinked) {
    appendMetric({
      event: "lcm",
      kind: "file-unlinked",
      session: sessionTag,
      entryId: u.entryId,
      reason: u.reason,
    });
  }
}

/** Said once for each opening of a session: every file that is read from then on meets
 * the same damage. */
function tellUnlinked(stats: IngestStats, ctx: ExtensionContext): void {
  const [first] = stats.unlinked;
  if (first === undefined || hasToldUnlinked) return;
  hasToldUnlinked = true;
  const text = `LCM: the messages of this session are stored, but not which files they show (${first.reason}). The store at ${sessionPath} may be damaged.`;
  if (ctx.hasUI) ctx.ui.notify(text, "warning");
  else console.error(text);
}

function reportIncomplete(
  stage: "blocking" | "async",
  outcome: { leafSummaryIds: readonly number[]; condensedSummaryIds: readonly number[] },
  span: MetricSpan,
): void {
  appendMetric({
    event: "lcm",
    kind: "compaction-incomplete",
    stage,
    session: sessionTag,
    leaves: outcome.leafSummaryIds.length,
    condensed: outcome.condensedSummaryIds.length,
    span,
  });
}

function messagePayloadOf(
  m: ReturnType<typeof sessionEntryToContextMessages>[number],
): string | undefined {
  switch (m.role) {
    case "bashExecution":
    case "branchSummary":
    case "compactionSummary":
      return undefined;
    default:
      return payloadOf(m.content);
  }
}

function toIngestible(e: AlignedEntry): IngestibleEntry {
  return {
    entryId: e.entryId,
    role: normalizeRole(e.role),
    text: e.text,
    timestamp: e.timestamp ?? Date.now(),
    ...(e.payload === undefined ? {} : { payload: e.payload }),
    ...(e.fileHint === undefined ? {} : { fileHint: e.fileHint }),
    piCompaction: e.role === "compactionSummary",
  };
}

function contextMessageText(m: ReturnType<typeof sessionEntryToContextMessages>[number]): string {
  switch (m.role) {
    case "bashExecution":
      return `$ ${m.command}\n${m.output}`;
    case "branchSummary":
    case "compactionSummary":
      return m.summary;
    default:
      return entryToText(m.content);
  }
}

function recordPiCompactions(
  entryIds: readonly string[],
  usage: { tokens: number | null; contextWindow: number } | undefined,
): void {
  for (const entryId of entryIds) {
    appendMetric({
      event: "lcm",
      kind: "pi-compaction",
      session: sessionTag,
      entryId,
      ...(typeof usage?.tokens === "number" ? { tokens: usage.tokens } : {}),
      ...(usage === undefined ? {} : { window: usage.contextWindow }),
    });
  }
}

export default function (pi: ExtensionAPI) {
  const loaded = readLcmConfig();
  config = loaded.config;
  configProblems = loaded.problems;
  const redact = makeRedact(() => config);

  const getStore = () => store;
  const keepRecent = (modelKey: string) =>
    scaledBudget(config.keepRecentTokens ?? 20_000, learned(modelKey).charsPerToken);

  pi.on("session_start", async (_event, ctx) => {
    storeGeneration++;
    ingestWatermark = null;
    failedBoundaries.clear();
    clampNotified = false;
    hasToldUnlinked = false;
    commitState = null;
    isPinRestored = false;
    pinnedModelKey = "";
    pinnedWindow = 0;
    overflowFloor = null;
    resetSummarizerState();
    const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;
    sessionPath = lcmDataPath(sessionFile);
    sessionFilePath = sessionFile;
    sessionTag = sessionPath.split("/").pop() ?? "";
    requestModelKey = piModelKey(ctx);
    lastEstimateSample = null;
    sentRequest = { model: requestModelKey, pin: null };
    learnedModels.clear();
    store?.close();
    store = undefined;
    if (configProblems.length > 0) {
      if (ctx.hasUI) {
        ctx.ui.notify(configProblems.map((p) => `LCM: lcm.json ${p}`).join("\n"), "warning");
      } else {
        appendMetric({
          event: "lcm",
          kind: "config-problem",
          problems: configProblems,
          session: sessionTag,
        });
      }
    }
    const entries = ctx.sessionManager.getEntries();
    const collected = collectMessageEntries(entries);
    const ingestible = collected.map(toIngestible);
    const opened = ingestible.some(isIngestible) ? openStore() : undefined;
    if (opened) {
      const stats = ingestHistory(opened, ingestible, {
        externalize: externalizePolicy(),
      });
      opened.setTimestamps(
        collected.flatMap(({ entryId, timestamp }) =>
          timestamp === undefined ? [] : [{ entryId, timestamp }],
        ),
      );
      recordIngestStats(stats);
      tellUnlinked(stats, ctx);
      recordPiCompactions(stats.piCompactions, ctx.getContextUsage?.());
    }
    ingestWatermark = nextIngestWatermark(collected);
    if (opened) {
      const activeIds = activeEntryIds(ctx.sessionManager, ctx.sessionManager.getLeafId());
      const abandoned = entries.filter((e) => !activeIds.has(e.id)).map((e) => e.id);
      if (abandoned.length > 0) opened.setRemoved(abandoned, Date.now());
      const origin = ctx.sessionManager.getHeader?.()?.parentSession;
      const taken = origin && takeFromOrigin(opened, lcmDataPath(origin), [PIN_NOTE, COUNTED_NOTE]);
      if (taken) {
        appendMetric({ event: "lcm", kind: "fork-summaries", session: sessionTag, ...taken });
      }
      restorePin(opened, redact);
    }
    // Without a note of it, what the last answer counted is not known once there are
    // summaries. Then the first request is judged by an estimate of what it sends.
    const inherited = lastCount(ctx.sessionManager.getBranch());
    const mayBeShort = opened !== undefined && opened.stats().summaries > 0;
    const isOfPin =
      inherited.kind === "answer" && opened?.note(COUNTED_NOTE) === String(inherited.at);
    const sentBefore = commitState && isOfPin ? commitState : mayBeShort ? undefined : null;
    measuredRequest =
      inherited.kind === "answer" ? { model: inherited.model, pin: sentBefore } : RAW_ESTIMATE;
    if (ctx.hasUI) {
      const cuts = opened && cutNotice(opened, "/lcm heal --apply", config.mechanicalTools);
      if (cuts) ctx.ui.notify(cuts, "warning");
      for (const w of thresholdConflicts(config)) ctx.ui.notify(w, "warning");
      const mk = piModelKey(ctx);
      const z = config.zones?.[mk];
      if (z) for (const w of thresholdConflicts(z, `zones["${mk}"]`)) ctx.ui.notify(w, "warning");
    }
  });

  pi.on("session_tree", async (event, ctx) => {
    measuredRequest = UNKNOWN_REQUEST;
    lastEstimateSample = null;
    if (!store) return;
    const { removed, restored } = reconcileBranch(
      ctx.sessionManager,
      event.oldLeafId,
      event.newLeafId,
    );
    if (removed > 0 || restored > 0) {
      appendMetric({
        event: "lcm",
        kind: "branch-removed",
        session: sessionTag,
        removed,
        restored,
      });
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    pendingPass = null;
    // The answer is out, and the next `pi -p` would pay for the same summaries again. A
    // terminal that somebody closes does not wait, and keeps what is finished.
    if (ctx.mode === "print" || ctx.mode === "json") await awaitPassInFlight();
    keepFinished?.();
    // An open request would keep the process, although its answer has no place any more.
    passStop?.abort();
    passStop = null;
    storeGeneration++;
    ingestWatermark = null;
    failedBoundaries.clear();
    store?.close();
    store = undefined;
    sessionPath = "";
    commitState = null;
  });

  pi.on("message_end", async (event, _ctx) => {
    if (event.message.role !== "assistant") return;
    if (carriesCount(event.message)) {
      measuredRequest = sentRequest;
      if (sentRequest.pin && sentRequest.pin === commitState) {
        note({ [COUNTED_NOTE]: String(event.message.timestamp) });
      }
    }
    const named = windowFromError(event.message.errorMessage);
    if (named !== null && named !== learned(requestModelKey).window) {
      learned(requestModelKey).window = named;
      if (store && requestModelKey !== "") {
        store.setModelWindow(requestModelKey, named, WINDOW_SOURCE_PROVIDER);
      }
      appendMetric({
        event: "lcm",
        kind: "window-corrected",
        session: sessionTag,
        model: requestModelKey,
        window: named,
        source: WINDOW_SOURCE_PROVIDER,
      });
    }
    const record = usageRecord(event.message.usage);
    if (record) appendMetric({ ...record, session: sessionTag });
  });

  pi.on("turn_end", async (_event, ctx) => {
    const raw = ctx.sessionManager.getEntries();
    const probe = computeRawIngestDelta(raw, ingestWatermark);
    const delta = collectMessageEntries(probe.reset ? raw : raw.slice(probe.startIndex));
    const ingestible = delta.map(toIngestible);
    const hasIngestible = ingestible.some(isIngestible);
    if (ingestWatermark !== null && probe.reset && hasIngestible) {
      appendMetric({
        event: "lcm",
        kind: "ingest-rescan",
        session: sessionTag,
        watermark: ingestWatermark.id,
        entries: raw.length,
      });
      if (ctx.hasUI) {
        ctx.ui.notify(
          `LCM: watermark ${ingestWatermark.id} not found, rescanned ${raw.length} entries`,
          "warning",
        );
      }
    }
    const opened = hasIngestible ? openStore() : undefined;
    if (opened) {
      const stats = ingestHistory(opened, ingestible, {
        externalize: externalizePolicy(),
      });
      recordIngestStats(stats);
      tellUnlinked(stats, ctx);
      recordPiCompactions(stats.piCompactions, ctx.getContextUsage?.());
    }
    ingestWatermark = nextIngestWatermark(delta) ?? ingestWatermark;
    if (ctx.hasUI && store) {
      const s = store.stats();
      ctx.ui.setWidget("lcm", [
        `lcm: ${s.messages} msgs · ${s.summaries} summaries · ${(s.dbBytes / 1024).toFixed(0)} KB`,
      ]);
    }
  });

  pi.on("context", async (event, ctx) => {
    const mk = piModelKey(ctx);
    startRequest(mk);
    if (!store || config.assemblyEnabled === false) return;
    const db = store;

    const usage = ctx.getContextUsage();
    if (!usage || usage.tokens == null || !usage.contextWindow) return;
    const effectiveWindow = Math.min(
      usage.contextWindow,
      learned(mk).window ?? Number.POSITIVE_INFINITY,
      overflowFloor ?? Number.POSITIVE_INFINITY,
    );
    // One turn, and this is the turn: Pi retries the refused request after
    // compacting, and a floor that outlived its retry would tax every later turn.
    overflowFloor = null;
    let listed: AlignedEntry[] | undefined;
    const sent = (): AlignedEntry[] => (listed ??= collectSentEntries(ctx.sessionManager));
    // On another branch the summaries tell of other messages than those that it would hide.
    // Counted from the start: another extension can have added a message at the end.
    if (commitState) {
      const entryId = sent()[commitState.cutCount]?.entryId;
      if (entryId === undefined || entryId !== pinnedEntryId) setPin(null);
    }
    const held = mk === pinnedModelKey && usage.contextWindow === pinnedWindow ? commitState : null;
    const projected = held && projectionChars(held, event.messages);
    // Then this request is decided as one without a pin, instead of sending everything.
    if (isPinRestored && held && projected === null) setPin(null);
    isPinRestored = false;
    const pin = projected === null ? null : held;
    const chars = projected ?? contextChars(event.messages);
    const estimated = tokensFromChars(chars);
    const measured =
      lastCount(ctx.sessionManager.getBranch()).kind === "discarded"
        ? RAW_ESTIMATE
        : measuredRequest;
    const comparable = measured.pin === pin;
    // A projection is part of the raw history, so a count of the other one is too
    // high for a projection, and too low for the raw history unless it exceeds
    // the estimate.
    const stale = comparable
      ? usage.tokens < estimated * STALE_REPORT_SHARE
      : pin !== null || usage.tokens < estimated;
    const tokens = stale ? estimated : usage.tokens;
    const occupancy = tokens / effectiveWindow;
    if (comparable && !stale && measured.model === mk) sampleEstimate(chars, usage.tokens, pin, db);
    const zone = config.zones?.[mk];
    const merged = mergeZone(config, zone);

    const result = applyContextPolicy(
      {
        rawMessages: event.messages,
        getCtxEntries: sent,
        occupancy,
        tokens,
        tokensEstimated: stale ? true : undefined,
        contextWindow: usage.contextWindow,
        thresholdWindow: effectiveWindow,
        modelKey: mk,
        zone: zone ? mk : undefined,
        thresholds: merged,
        keepRecentTokens: keepRecent(mk),
        summaryTokens: scaledBudget(config.summaryTokens ?? 1500, learned(mk).charsPerToken),
        clampNotified,
        commitState,
        pinnedModelKey,
        pinnedWindow,
      },
      {
        thresholds: effectiveThresholds,
        nextAction,
        cutIndexFor,
        cutMayReplace,
        frontier: (firstEntryId, lastEntryId) => db.readyFrontier(firstEntryId, lastEntryId),
        rowsOf: (entryIds) => db.rowsOf(entryIds),
        holders: (nodes) => db.holders(nodes),
        buildSynthetic,
        redact,
      },
    );

    pinnedModelKey = result.pinnedModelKey;
    pinnedWindow = result.pinnedWindow;
    if (result.outcome === "swap" && result.commitState) {
      pinnedEntryId = sent()[result.commitState.cutCount]?.entryId ?? "";
    }
    setPin(result.commitState);
    sentRequest = { model: mk, pin: commitState };
    clampNotified = result.clampNotified;
    for (const m of result.metrics) appendMetric({ ...m, session: sessionTag });
    if (result.clampWarning && ctx.hasUI) ctx.ui.notify(result.clampWarning, "warning");

    switch (result.outcome) {
      case "quiet":
        return;
      case "swap":
        failedBoundaries.clear();
        return { messages: result.messages as AgentMessage[] };
      case "reapply":
        return { messages: result.messages as AgentMessage[] };
      case "bail":
      case "kick": {
        appendMetric({
          event: "lcm",
          kind: "swap-blocked",
          session: sessionTag,
          reason: result.reason,
          occupancy: Math.round(occupancy * 1000) / 1000,
          tokens,
        });
        if (result.outcome === "kick") {
          const boundary = result.waitingFrom;
          if (shouldKickBoundary(failedBoundaries.get(boundary), Date.now())) {
            kickAsyncCompaction(ctx, branchOrdered(ctx, result.aged), boundary);
          } else {
            appendMetric({
              event: "lcm",
              kind: "swap-blocked",
              session: sessionTag,
              reason: "kick-backoff",
              entryId: boundary,
              occupancy: Math.round(occupancy * 1000) / 1000,
            });
          }
        }
        if (result.messages) return { messages: result.messages as AgentMessage[] };
        return;
      }
      default:
        return assertNever(result);
    }
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (event.reason === "overflow") {
      overflowFloor = event.preparation.tokensBefore;
      appendMetric({
        event: "lcm",
        kind: "window-floor",
        session: sessionTag,
        tokens: event.preparation.tokensBefore,
        window: learned(requestModelKey).window,
      });
    }
    if (!store) return;
    try {
      const { preparation, branchEntries } = event;
      const db = store;
      const previousSummary =
        preparation.previousSummary && withRepairedCuts(db, preparation.previousSummary, redact);
      const previousCompaction = branchEntries.findLast((e) => e.type === "compaction");
      const branchMsgs = collectMessageEntries(branchEntries);
      const effectiveSpan = resolveCompactionSpan(branchMsgs, {
        startEntryId: previousCompaction?.firstKeptEntryId,
        firstKeptEntryId: preparation.firstKeptEntryId,
      });
      if (effectiveSpan.length === 0) return;

      const firstSpanEntry = effectiveSpan[0];
      const lastSpanEntry = effectiveSpan[effectiveSpan.length - 1];
      if (!firstSpanEntry || !lastSpanEntry) return;
      const llm = makeLlm(piModelHost(ctx), config, {
        session: sessionTag,
        stage: "blocking",
        span: { firstEntryId: firstSpanEntry.entryId, lastEntryId: lastSpanEntry.entryId },
        redact,
      });
      if (!llm) return; // falls back to Pi default; makeLlm recorded why

      await awaitPassInFlight();
      const { charsPerToken } = learned(piModelKey(ctx));

      const outcome = await (async () => {
        const { token, dropped } = store.openRun({ session: sessionTag });
        try {
          const result = await runCompaction(
            store.forRun(token),
            {
              span: effectiveSpan.map((e) => ({
                entryId: e.entryId,
                role: normalizeRole(e.role),
                text: e.text,
                ...(e.payload === undefined ? {} : { payload: e.payload }),
              })),
              previousSummary,
              targetTokens: scaledBudget(config.summaryTokens ?? 1500, charsPerToken),
              ...memoryBefore(db, branchEntries, firstSpanEntry.entryId),
              // Of the whole session: one on a branch that was left stays stored as well,
              // and tells of messages that are not in this branch.
              notSaid: ctx.sessionManager
                .getEntries()
                .filter((entry) => entry.type === "compaction")
                .map((entry) => entry.id),
            },
            llm,
            {
              leafChunkTokens: scaledBudget(config.leafChunkTokens ?? 3000, charsPerToken),
              redact,
              session: sessionTag,
              stage: "blocking",
              refuseCuts: true,
              ...(config.mechanicalTools === undefined
                ? {}
                : { mechanicalTools: config.mechanicalTools }),
            },
          );
          const closed = store.commitRun(token);
          if (dropped + closed.dropped > 0) {
            appendMetric({
              event: "lcm",
              kind: "compaction-abandoned",
              session: sessionTag,
              stage: "blocking",
              dropped: dropped + closed.dropped,
            });
          }
          return result;
        } finally {
          const dropped = store.abandonRun(token);
          if (dropped > 0) {
            appendMetric({
              event: "lcm",
              kind: "compaction-abandoned",
              session: sessionTag,
              stage: "blocking",
              dropped,
            });
          }
        }
      })();

      setPin(null);
      if (outcome.kind === "stored" && outcome.isIncomplete) {
        reportIncomplete("blocking", outcome, [firstSpanEntry.entryId, lastSpanEntry.entryId]);
        if (ctx.hasUI) {
          ctx.ui.notify(
            "LCM: there is no complete summary for this compaction, so Pi writes its own. Every message is still stored.",
            "warning",
          );
        }
        return;
      }
      if (outcome.kind === "nothing") {
        appendMetric({
          event: "lcm",
          kind: "compaction-noop",
          stage: "blocking",
          session: sessionTag,
          reason: outcome.reason,
          ingested: outcome.ingested,
          span: [firstSpanEntry.entryId, lastSpanEntry.entryId],
        });
      }
      if (outcome.kind === "stored" && ctx.hasUI) {
        const leaves = outcome.leafSummaryIds.length;
        const condensed = outcome.condensedSummaryIds.length;
        if (leaves + condensed > 0) {
          ctx.ui.notify(
            `LCM compaction: ${outcome.ingested} messages → ${leaves} leaf + ${condensed} condensed summaries`,
            "info",
          );
        }
      }
      const summary = outcome.kind === "stored" ? outcome.summaryText : previousSummary;
      if (!summary) return;
      return {
        compaction: {
          summary: redact(summary),
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
        },
      };
    } catch (error) {
      appendMetric({
        event: "lcm",
        kind: "compaction-error",
        stage: "blocking",
        session: sessionTag,
        error: errorText(error),
        spanEnd: event.preparation.firstKeptEntryId,
      });
      return undefined;
    }
  });

  let passInFlight: Promise<unknown> | null = null;
  /** Commits the summaries that the pass in flight has finished. Each one stands for its own
   * messages, so the next pass goes on behind them. */
  let keepFinished: (() => void) | null = null;
  let passStop: AbortController | null = null;
  let passStartedAt = 0;
  let passToken = 0;
  let pendingPass: {
    aged: AlignedEntry[];
    boundary: string;
    session: string;
    generation: number;
    queued: number;
    ctx: ExtensionContext;
  } | null = null;
  const HUNG_CALL_SLOT_TTL_MS = 5 * 60_000;
  const PASS_AWAIT_TIMEOUT_MS = 20_000;

  async function awaitPassInFlight(): Promise<void> {
    const pass = passInFlight;
    if (!pass) return;
    const started = Date.now();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      pass.then(
        () => {},
        () => {},
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, PASS_AWAIT_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    appendMetric({
      event: "lcm",
      kind: "compaction-awaited",
      session: sessionTag,
      elapsedMs: Date.now() - started,
      timedOut,
    });
  }

  function startPass(ctx: ExtensionContext, aged: AlignedEntry[], boundary: string): void {
    const db = store;
    const lastAged = aged[aged.length - 1];
    if (!db || !lastAged) return;
    failedBoundaries.set(boundary, {
      attempts: (failedBoundaries.get(boundary)?.attempts ?? 0) + 1,
      lastAt: Date.now(),
    });
    const span: MetricSpan = [(aged[0] ?? lastAged).entryId, lastAged.entryId];
    const stop = new AbortController();
    const llm = makeLlm(piModelHost(ctx, stop.signal), config, {
      signal: stop.signal,
      session: sessionTag,
      stage: "async",
      span: { firstEntryId: span[0], lastEntryId: span[1] },
      redact,
    });
    if (!llm) return;
    const generation = storeGeneration;
    const { token: runToken, dropped: reaped } = db.openRun({ session: sessionTag });
    const token = ++passToken;
    const conditions = passConditions(config);
    const kickedUnder = piModelKey(ctx);
    const { charsPerToken } = learned(kickedUnder);
    passStop = stop;
    passStartedAt = Date.now();
    const staleNow = () =>
      staleReason(
        { model: kickedUnder, settings: conditions },
        { model: pinnedModelKey, settings: passConditions(config) },
      );
    keepFinished = () => {
      try {
        if (generation === storeGeneration && !staleNow()) db.commitRun(runToken);
      } catch {
        // They are paid for again then, as if Pi had crashed.
      }
    };
    // Deliberately NOT bound to ctx.signal: this must survive the turn.
    passInFlight = runCompaction(
      db.forRun(runToken),
      {
        span: aged.map((e) => ({
          entryId: e.entryId,
          role: normalizeRole(e.role),
          text: e.text,
          ...(e.payload === undefined ? {} : { payload: e.payload }),
        })),
        targetTokens: scaledBudget(conditions.summaryTokens, charsPerToken),
      },
      llm,
      {
        leafChunkTokens: scaledBudget(conditions.leafChunkTokens, charsPerToken),
        maxChunks: conditions.maxAsyncChunks,
        redact,
        session: sessionTag,
        stage: "async",
        // Without a whole summary the messages stay in the context.
        refuseCuts: true,
        ...(config.mechanicalTools === undefined
          ? {}
          : { mechanicalTools: config.mechanicalTools }),
      },
    )
      .then((outcome) => {
        if (generation !== storeGeneration) return;
        if (outcome.kind === "nothing") {
          appendMetric({
            event: "lcm",
            kind: "compaction-noop",
            stage: "async",
            session: sessionTag,
            reason: outcome.reason,
            ingested: outcome.ingested,
            span,
          });
          return;
        }
        const stale = staleNow();
        if (!stale) {
          const closed = db.commitRun(runToken);
          if (reaped + closed.dropped > 0) {
            appendMetric({
              event: "lcm",
              kind: "compaction-abandoned",
              session: sessionTag,
              stage: "async",
              dropped: reaped + closed.dropped,
            });
          }
          if (outcome.isIncomplete) reportIncomplete("async", outcome, span);
          return;
        }
        const dropped = db.abandonRun(runToken);
        appendMetric({
          event: "lcm",
          kind: "compaction-stale",
          session: sessionTag,
          reason: stale.reason,
          changed: stale.changed,
          stage: "async",
          entryId: lastAged.entryId,
          span,
          dropped,
        });
      })
      .catch((error: unknown) => {
        if (generation !== storeGeneration) return;
        appendMetric({
          event: "lcm",
          kind: "compaction-error",
          stage: "async",
          session: sessionTag,
          entryId: lastAged.entryId,
          error: errorText(error),
        });
      })
      .finally(() => {
        const dropped = db.abandonRun(runToken);
        if (dropped > 0 && generation === storeGeneration) {
          appendMetric({
            event: "lcm",
            kind: "compaction-abandoned",
            session: sessionTag,
            stage: "async",
            dropped,
          });
        }
        if (token !== passToken) return;
        passInFlight = null;
        keepFinished = null;
        drainPendingPass();
      });
  }

  function drainPendingPass(): void {
    const pending = pendingPass;
    if (!pending) return;
    pendingPass = null;
    const lastAged = pending.aged[pending.aged.length - 1];
    if (!lastAged) return;
    const reset = !store || pending.generation !== storeGeneration;
    if (reset || !shouldKickBoundary(failedBoundaries.get(pending.boundary), Date.now())) {
      appendMetric({
        event: "lcm",
        kind: "compaction-queued-dropped",
        session: pending.session,
        entryId: lastAged.entryId,
        reason: reset ? "store-reset" : "kick-backoff",
      });
      return;
    }
    appendMetric({
      event: "lcm",
      kind: "compaction-queued",
      session: pending.session,
      entryId: lastAged.entryId,
      queued: pending.queued,
    });
    startPass(pending.ctx, pending.aged, pending.boundary);
  }

  function clearHungPass(now: number): void {
    if (!passInFlight || now - passStartedAt < HUNG_CALL_SLOT_TTL_MS) return;
    passToken++;
    // What it has finished is paid for. Its open request would keep a `pi -p` at the end.
    keepFinished?.();
    passStop?.abort();
    passStop = null;
    passInFlight = null;
    keepFinished = null;
    appendMetric({
      event: "lcm",
      kind: "compaction-timeout-cleared",
      session: sessionTag,
      elapsedMs: now - passStartedAt,
    });
  }

  function branchOrdered(ctx: ExtensionContext, aged: readonly AlignedEntry[]): AlignedEntry[] {
    const rank = new Map(ctx.sessionManager.getBranch().map((e, i) => [e.id, i]));
    return aged
      .map((entry, index) => ({ entry, key: rank.get(entry.entryId) ?? rank.size + index }))
      .sort((a, b) => a.key - b.key)
      .map(({ entry }) => entry);
  }

  function kickAsyncCompaction(
    ctx: ExtensionContext,
    aged: AlignedEntry[],
    boundary: string,
  ): void {
    if (!store || aged.length === 0) return;
    clearHungPass(Date.now());
    if (passInFlight) {
      pendingPass = {
        aged,
        boundary,
        session: sessionTag,
        generation: storeGeneration,
        queued: (pendingPass?.queued ?? 0) + 1,
        ctx,
      };
      return;
    }
    startPass(ctx, aged, boundary);
  }

  pi.registerTool(
    createGrepTool({ store: getStore, session: () => sessionTag, redact, sessions: sessionRoots }),
  );
  pi.registerTool(createDescribeTool({ store: getStore, session: () => sessionTag, redact }));
  pi.registerTool(
    createExpandQueryTool({
      store: getStore,
      session: () => sessionTag,
      redact,
      sessions: sessionRoots,
      reader: (ctx, signal) => piReader(ctx, signal),
    }),
  );

  registerLcmCommand(pi, {
    getStore,
    openStore,
    getConfig: () => config,
    patchConfig,
    resetConfig: () => {
      config = { ...DEFAULT_CONFIG };
      configProblems = [];
      try {
        writeLcmConfig(config);
      } catch {}
      setPin(null);
    },
    clearCommitState: () => {
      setPin(null);
    },
    getCommitState: () => commitState,
    getDbPath: (sessionFile) => lcmDataPath(sessionFile),
    keepRecentTokens: keepRecent,
    healBudgets: (modelKey) => {
      const { charsPerToken } = learned(modelKey);
      const targetTokens = scaledBudget(config.summaryTokens ?? 1500, charsPerToken);
      const sourceTokens =
        config.healSourceTokens === undefined
          ? undefined
          : scaledBudget(config.healSourceTokens, charsPerToken);
      return {
        targetTokens,
        callBudgetTokens: config.summarizerTokensPerCall ?? 60_000,
        ...(sourceTokens === undefined ? {} : { sourceTokens }),
      };
    },
  });
}
