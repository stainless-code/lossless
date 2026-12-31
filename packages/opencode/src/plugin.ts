import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  errorText,
  HEAL_SOURCE_MAX_TOKENS,
  SUMMARIZER_CALL_TOKENS,
  SUMMARIZER_PASS_TOKENS,
  createWindowLookup,
  LcmStore,
  ListedStores,
  makeLlm,
  makeRedactConfigAdapter,
  packageVersionNear,
  runHeal,
  type LlmComplete,
  type MetricsSink,
  type ThresholdConfig,
  cutMessageCount,
  cutNotice,
  cutText,
} from "lossless-core";

import { statusCommand, statusLine, passCommand, reportCommand } from "./command.ts";
import { createCheckpointWriter } from "./compaction.ts";
import { createContextProjector, type ProjectionOptions } from "./context.ts";
import { defaultSidecarDir, FALLBACK_SIDECAR_DIR } from "./default-sidecar-dir.ts";
import { followHistory } from "./history.ts";
import type { ModelRef, OpencodeContext, Registration, SessionMessageInfo } from "./host.ts";
import { compactionMark, mirror, mirrorBusEvent, toolEntry, userEntry } from "./ingest.ts";
import {
  backupCommand,
  diagnoseCommand,
  dumpCommand,
  exportCommand,
  gcCommand,
  healCommand,
  importCommand,
  migrateCommand,
  type LifecycleDeps,
} from "./lifecycle.ts";
import { storedEntries } from "./map.ts";
import { appendMetricRow } from "./metrics.ts";
import { opencodeModelHost, summarizerCatalogue } from "./model-host.ts";
import { createOwnership } from "./owner.ts";
import { runLosslessPass } from "./pass.ts";
import { DEFAULT_READER_TIMEOUT_MS, createReader } from "./reader.ts";
import { Sidecars } from "./sidecars.ts";
import { SUMMARIZER_HEAL_TOKENS, summarizerConfig } from "./summarizer.ts";
import { registerExpandQueryTool, registerRecallTools } from "./tools.ts";
import { markUndone, restoreListed, stageListed, stageUndo, unstageUndo } from "./undone.ts";

export const PLUGIN_ID = "opencode-lossless";

export interface OpencodeLosslessOptions {
  /** @default true */
  readonly enabled?: boolean;
  /** @default global sidecar dir, `./.lossless` only as fallback */
  readonly sidecarDir?: string;
  /** @default true
   * @example { assembly: false } */
  readonly assembly?: boolean;
  /** @default "auto" */
  readonly summarizer?: string | string[];
  /** @default 60000 */
  readonly summarizerTokensPerCall?: number;
  /** @default 250000 */
  readonly summarizerTokensPerPass?: number;
  /** @default 120000 */
  readonly summarizerTokensPerHeal?: number;
  /** @default [] */
  readonly mechanicalTools?: readonly string[];
  /** @default 0.7 */
  readonly swapAtRatio?: number;
  /** @default 0.85 */
  readonly recutAtRatio?: number;
  /** @default unset */
  readonly smartZone?: number;
  readonly zones?: Readonly<Record<string, ThresholdConfig>>;
  /** @default 20000 */
  readonly keepRecentTokens?: number;
  /** @default 1500 */
  readonly summaryTokens?: number;
  /** @default 8 x summaryTokens, clamped 3000..24000 */
  readonly healSourceTokens?: number;
  /** @default 128000 */
  readonly contextWindow?: number;
  /** @default 120000 */
  readonly readerTimeoutMs?: number;
}

const DEFAULT_SWAP_RATIO = 0.7;
const DEFAULT_RECUT_RATIO = 0.85;
const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
const DEFAULT_SUMMARY_TOKENS = 1500;
const DEFAULT_CONTEXT_WINDOW = 128_000;

export function pluginVersion(): string {
  return (
    packageVersionNear(fileURLToPath(import.meta.url), "opencode-lossless") ??
    "unknown (no package.json)"
  );
}

export function pluginLabel(): string {
  return `opencode-lossless ${pluginVersion()}`;
}

const HEAL = "/lossless-heal --apply";
const LEFT_TO_HOST =
  "Not in a session that the provider of your model has compacted itself: there only the search tools read them.";

/** Wire lossless memory into an OpenCode v2 plugin context: mirror traffic into per-session sidecars and register recall tools plus lifecycle commands. Resolves to the cleanup that unregisters everything and closes the sidecars. */
export async function setupOpencodeLossless(
  ctx: OpencodeContext,
  rawOptions?: unknown,
): Promise<() => Promise<void>> {
  const options = readOptions(rawOptions);
  if (options.enabled === false) return async () => undefined;
  logSidecarDir(options.sidecarDir, options.sidecarSource);
  const problems = optionProblems(rawOptions, options).map(
    (problem) => `LCM options: ${problem} and has no effect`,
  );
  for (const problem of problems) console.warn(problem);
  const redact = makeRedactConfigAdapter(options);
  // A command answers with a prompt, which the model reads.
  const say = (sessionID: string, text: string): Promise<unknown> =>
    ctx.session.prompt({ sessionID, text: redact(text) });
  const sidecars = new Sidecars(options.sidecarDir);
  const ownership = createOwnership({
    sidecars,
    storage: ctx.storage,
    channel: ctx.app?.channel,
    warn: (text) => console.warn(text),
  });
  /** The sidecar of a session that this host is working on. */
  const sidecarOf = (sessionID: string): LcmStore => {
    const store = sidecars.for(sessionID);
    void ownership.claim(sessionID);
    return store;
  };
  const registrations: Registration[] = [];
  const windowOf = createWindowLookup(ctx, options.contextWindow);
  const record = (row: Record<string, unknown>): void => appendMetricRow(sidecars.dir, row);
  const failMirror = (sessionID: string, error: unknown): void => {
    appendMetricRow(sidecars.dir, {
      ts: Date.now(),
      session: sessionID,
      kind: "ingest",
      action: "fail",
      error: errorText(error),
    });
  };
  const reader = createReader({
    session: ctx.session,
    sidecars,
    redact,
    timeoutMs: options.readerTimeoutMs,
  });
  const restored = new Set<string>();
  /** Looking up what an undo covers, for the sessions where somebody asked for one. */
  const staging = new Map<string, Promise<void>>();
  const followUndo = async (
    sessionID: string,
    change: (store: LcmStore, history: readonly SessionMessageInfo[]) => Record<string, number>,
  ): Promise<boolean> => {
    try {
      const row = change(sidecarOf(sessionID), await ctx.session.context({ sessionID }));
      if (Object.values(row).some((count) => count > 0)) {
        record({ ts: Date.now(), session: sessionID, kind: "branch-removed", ...row });
      }
      return true;
    } catch (error) {
      failMirror(sessionID, error);
      return false;
    }
  };
  const lookAtStaged = async (sessionID: string, from: string): Promise<void> => {
    try {
      const history = await ctx.session.context({ sessionID });
      stageListed(sidecarOf(sessionID), history, from);
    } catch (error) {
      failMirror(sessionID, error);
    }
  };
  const revertEvent = (
    sessionID: string,
    type: string,
    data: { readonly to?: unknown; readonly revert?: { readonly messageID?: unknown } },
  ): void => {
    // After a restart nothing has opened the sidecar yet. A session without one gets none.
    if (!existsSync(sidecars.pathFor(sessionID))) return;
    const looked = staging.get(sessionID);
    staging.delete(sessionID);
    if (type === "session.revert.committed" && typeof data.to === "string") {
      const from = data.to;
      void Promise.resolve(looked).then(() =>
        followUndo(sessionID, (store, history) => {
          restored.delete(sessionID);
          return { removed: markUndone(store, sessionID, history, from) };
        }),
      );
    } else if (type === "session.revert.cleared") unstageUndo(sidecarOf(sessionID));
    else if (type === "session.revert.staged") {
      const from = data.revert?.messageID;
      if (typeof from !== "string") return;
      stageUndo(sidecarOf(sessionID), from);
      staging.set(sessionID, lookAtStaged(sessionID, from));
    }
  };
  /** Once for each prompt, before its first request. */
  const restoreOnce = async (sessionID: string): Promise<void> => {
    if (reader.isReader(sessionID) || restored.has(sessionID)) return;
    restored.add(sessionID);
    // In the server output: a prompt would reach the user, but also the model, for money.
    const store = sidecars.peek(sessionID);
    const cuts = store && cutNotice(store, HEAL, options.mechanicalTools, LEFT_TO_HOST);
    if (cuts) console.warn(`${cuts} Session ${sessionID}.`);
    if ((sidecars.peek(sessionID)?.removedMessageCount() ?? 0) === 0) return;
    const isDone = await followUndo(sessionID, (store, history) => ({
      restored: restoreListed(store, sessionID, history),
    }));
    // The next request tries again.
    if (!isDone) restored.delete(sessionID);
  };
  const checkpoint = options.assembly
    ? createCheckpointWriter({ ctx, options, sidecars, windowOf })
    : undefined;

  registrations.push(
    await ctx.session.hook("prompt", (event) => {
      if (reader.isReader(event.sessionID) && !reader.isActive(event.sessionID)) return;
      restored.delete(event.sessionID);
      try {
        mirror(sidecarOf(event.sessionID), userEntry(event.sessionID, event));
      } catch (error) {
        failMirror(event.sessionID, error);
      }
    }),
  );
  registrations.push(
    await ctx.tool.hook("execute.after", (event) => {
      if (reader.isReader(event.sessionID) && !reader.isActive(event.sessionID)) return;
      try {
        mirror(sidecarOf(event.sessionID), toolEntry(event));
      } catch (error) {
        failMirror(event.sessionID, error);
      }
    }),
  );
  registrations.push(
    await ctx.session.hook("compaction", async (event) => {
      if (reader.isReader(event.sessionID)) return;
      try {
        mirror(sidecarOf(event.sessionID), compactionMark(event.sessionID, event));
      } catch (error) {
        failMirror(event.sessionID, error);
      }
      await checkpoint?.apply(event);
    }),
  );
  registrations.push(
    await ctx.tool.transform((editor) => {
      registerRecallTools(editor, {
        store: (sessionId) =>
          sessionId === undefined ? undefined : sidecars.peek(reader.storeSession(sessionId)),
        redact,
        record,
        pastSessions: {
          list: (excludeSessionId) => sidecars.list(excludeSessionId),
          projectOf: async (sessionID) => {
            const { projectID, location } = await ctx.session.get({ sessionID });
            return {
              ...(projectID === undefined || projectID === "global" ? {} : { id: projectID }),
              ...(location?.directory === undefined ? {} : { directory: location.directory }),
            };
          },
        },
        sessionOf: (sessionID) => reader.storeSession(sessionID),
        isReader: (sessionID) => reader.isReader(sessionID),
      });
    }),
  );
  registrations.push(
    await ctx.command.transform((editor) => {
      editor.add(
        statusCommand({
          lines: () => [
            ...problems,
            ...sidecars.ids().map((id) => {
              const store = sidecars.peek(id);
              if (!store) return `${id}: no store`;
              const stats = store.stats();
              const cuts = cutMessageCount(store, options.mechanicalTools);
              const line = statusLine(id, sidecars.pathFor(id), {
                messages: stats.messages,
                summaries: stats.summaries,
              });
              return cuts === 0 ? line : `${line}\n${cutText(cuts, HEAL, LEFT_TO_HOST)}`;
            }),
          ],
          prompt: say,
        }),
      );
      editor.add(
        reportCommand({
          dir: sidecars.dir,
          prompt: say,
        }),
      );
    }),
  );

  // The host can ask for the commands again at any time, and these have to outlive that.
  const healingSessions = new Set<string>();
  const gcListed = new ListedStores();
  registrations.push(
    await ctx.command.transform((editor) => {
      const lifecycle: LifecycleDeps = {
        gcListed,
        sidecars,
        history: (sessionID) => ctx.session.context({ sessionID }),
        options: {
          assembly: options.assembly,
          sidecarSource: options.sidecarSource,
          swapAtRatio: options.swapAtRatio,
          recutAtRatio: options.recutAtRatio,
          keepRecentTokens: options.keepRecentTokens,
          ...(options.smartZone === undefined ? {} : { smartZone: options.smartZone }),
          ...summarizerConfig(options),
          summarizerTokensPerHeal: options.summarizerTokensPerHeal,
          ...(options.zones === undefined ? {} : { zones: options.zones }),
          ...(options.mechanicalTools === undefined
            ? {}
            : { mechanicalTools: options.mechanicalTools }),
        },
        version: pluginLabel,
        host: () => "opencode v2",
        prompt: say,
        record,
        sessionState: async (sessionID: string) => {
          try {
            await ctx.session.get({ sessionID });
            return "exists";
          } catch (error) {
            if ((error as Error | undefined)?.name !== "SessionNotFoundError") return "unknown";
          }
          // Another database says the same about a session it never had.
          return (await ownership.owns(sessionID)) ? "gone" : "not-ours";
        },
        model: async (sessionID: string) => sessionModel(await ctx.session.context({ sessionID })),
        window: windowOf,
        heal: async ({ sessionID, span, dryRun, maxNodes }) => {
          if (healingSessions.has(sessionID)) {
            throw new Error("a heal is already running for this session");
          }
          // A heal can outlive the plugin instance that started it. The host
          // reloads plugins on watched-file changes and closes sidecars, so the run
          // owns a separate connection for its duration.
          const runStore = new LcmStore(sidecars.pathFor(sessionID));
          if (runStore.hasLiveRun()) {
            runStore.close();
            throw new Error("a compaction pass is in flight; retry the heal");
          }
          healingSessions.add(sessionID);
          const sink: MetricsSink = (row) => record({ ...row });
          const input = {
            session: sessionID,
            targetTokens: options.summaryTokens,
            callBudgetTokens: options.summarizerTokensPerCall,
            maxTokens: options.summarizerTokensPerHeal,
            redact,
            ...(options.healSourceTokens === undefined
              ? {}
              : { sourceTokens: options.healSourceTokens }),
            ...(options.mechanicalTools === undefined
              ? {}
              : { mechanicalTools: options.mechanicalTools }),
            ...(maxNodes === undefined ? {} : { maxNodes }),
          };
          try {
            if (dryRun) {
              const noModel: LlmComplete = Object.assign(
                async (): Promise<string> => {
                  throw new Error("lcm: a heal dry run makes no model call");
                },
                { metrics: sink },
              );
              return await runHeal(runStore, { ...input, dryRun: true }, noModel);
            }
            const model = sessionModel(await ctx.session.context({ sessionID }));
            if (model === undefined) {
              throw new Error("this session has no model to repair summaries with");
            }
            const llm = makeLlm(
              opencodeModelHost(ctx, model, await summarizerCatalogue(ctx, options)),
              {
                ...summarizerConfig(options),
                summarizerTokensPerPass: options.summarizerTokensPerHeal,
              },
              {
                session: sessionID,
                stage: "heal",
                span: { firstEntryId: span.first, lastEntryId: span.last },
                sink,
              },
            );
            if (llm === null) throw new Error("no summarizer model is available for this repair");
            return await runHeal(runStore, input, llm);
          } finally {
            runStore.close();
            healingSessions.delete(sessionID);
          }
        },
      };
      for (const make of [
        backupCommand,
        exportCommand,
        importCommand,
        diagnoseCommand,
        dumpCommand,
        migrateCommand,
        gcCommand,
        healCommand,
      ]) {
        editor.add(make(lifecycle));
      }
    }),
  );

  if (!options.assembly) {
    registrations.push(await ctx.session.hook("context", (event) => restoreOnce(event.sessionID)));
  } else {
    const projector = createContextProjector({ ctx, options, sidecars, windowOf });
    registrations.push(
      await ctx.session.hook("context", async (event) => {
        // The reader child gets its instructions as the only system part.
        // The agent prompt and the parent projection stay out.
        if (reader.isReader(event.sessionID)) {
          reader.resetSystem(event.system);
          return;
        }
        await restoreOnce(event.sessionID);
        return projector.project(event);
      }),
    );
    registrations.push(
      await ctx.tool.transform((editor) => {
        registerExpandQueryTool(editor, reader, {
          record,
          sessionOf: (sessionID) => reader.storeSession(sessionID),
        });
      }),
    );
    registrations.push(
      await ctx.command.transform((editor) => {
        editor.add(
          passCommand({
            run: async (sessionID) => {
              const messages = await ctx.session.context({ sessionID });
              const mapped = storedEntries(sessionID, messages);
              const model = sessionModel(messages);
              if (model === undefined) {
                if (mapped.entries.length === 0) {
                  return { kind: "nothing", reason: "no-entries", ingested: 0 };
                }
                throw new Error("this session has no model to summarize with");
              }
              const store = sidecars.for(sessionID);
              const { rowsOf } = followHistory(store, mapped, (row) =>
                record({ ts: Date.now(), session: sessionID, ...row }),
              );
              return runLosslessPass(
                { store: () => store, ctx, model, record },
                sessionID,
                rowsOf(mapped.entries.map((entry) => entry.entryId)),
                {
                  targetTokens: options.summaryTokens,
                  stage: "direct",
                  summarizer: {
                    ...summarizerConfig(options),
                    ...(options.mechanicalTools === undefined
                      ? {}
                      : { mechanicalTools: options.mechanicalTools }),
                  },
                },
              );
            },
            prompt: say,
          }),
        );
      }),
    );
  }

  let stopped = false;
  let current: AsyncIterator<unknown> | undefined;
  let wake: ReturnType<typeof setTimeout> | undefined;
  const handle = (value: unknown): void => {
    if (stopped) return;
    let sessionId: string | undefined;
    try {
      const event = value as {
        readonly id?: unknown;
        readonly type?: unknown;
        readonly data?: unknown;
      };
      if (typeof event?.type !== "string") return;
      if (
        event.type !== "session.text.ended" &&
        event.type !== "session.compaction.ended" &&
        !event.type.startsWith("session.revert.")
      ) {
        return;
      }
      const data =
        typeof event.data === "object" && event.data !== null
          ? (event.data as {
              readonly sessionID?: unknown;
              readonly to?: unknown;
              readonly revert?: { readonly messageID?: unknown };
            })
          : undefined;
      sessionId = typeof data?.sessionID === "string" ? data.sessionID : undefined;
      if (sessionId === undefined) return;
      if (reader.isReader(sessionId) && !reader.isActive(sessionId)) return;
      if (event.type.startsWith("session.revert.")) {
        revertEvent(sessionId, event.type, data ?? {});
        return;
      }
      mirrorBusEvent(sidecarOf(sessionId), {
        id: typeof event.id === "string" ? event.id : undefined,
        type: event.type,
        data: event.data,
      });
    } catch (error) {
      if (sessionId !== undefined) failMirror(sessionId, error);
    }
  };
  const pump = (async () => {
    let backoff = 1_000;
    while (!stopped) {
      let iterator: AsyncIterator<unknown> | undefined;
      try {
        iterator = ctx.event.subscribe()[Symbol.asyncIterator]();
        current = iterator;
        while (!stopped) {
          const next = await iterator.next();
          if (next.done === true) break;
          backoff = 1_000;
          handle(next.value);
        }
      } catch {
        // The host documents the event stream as volatile. Resubscribe below.
        // Assistant text has no other boundary in this host.
      } finally {
        current = undefined;
        if (iterator !== undefined) {
          try {
            await iterator.return?.();
          } catch {}
        }
      }
      if (stopped) return;
      await new Promise<void>((resolve) => {
        wake = setTimeout(resolve, backoff);
      });
      backoff = Math.min(backoff * 2, 30_000);
    }
  })();
  void pump;

  return async () => {
    stopped = true;
    if (wake !== undefined) clearTimeout(wake);
    try {
      await current?.return?.();
    } catch {}
    for (const registration of registrations.splice(0).reverse()) {
      await registration.dispose();
    }
    sidecars.close();
  };
}

export interface RuntimeOptions extends ProjectionOptions {
  readonly enabled: boolean;
  readonly sidecarDir: string;
  /** Where the sidecar dir came from. `explicit` when the option is set, else the default source. */
  readonly sidecarSource: string;
  readonly assembly: boolean;
  readonly readerTimeoutMs: number;
  readonly healSourceTokens?: number;
  readonly summarizerTokensPerCall: number;
  readonly summarizerTokensPerPass: number;
  readonly summarizerTokensPerHeal: number;
}

export function readOptions(raw: unknown): RuntimeOptions {
  const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const summarizer = readSummarizer(record.summarizer);
  const smartZone = positiveNumber(record.smartZone);
  const swapAtRatio = readRatio(record.swapAtRatio) ?? DEFAULT_SWAP_RATIO;
  const recutAtRatio = readRatio(record.recutAtRatio) ?? DEFAULT_RECUT_RATIO;
  const zones = readZones(record.zones);
  const healSourceTokens = readHealSourceTokens(record.healSourceTokens);
  const mechanicalTools = readMechanicalTools(record.mechanicalTools);
  const sidecar = readSidecarDir(record.sidecarDir);
  return {
    enabled: typeof record.enabled === "boolean" ? record.enabled : true,
    sidecarDir: sidecar.dir,
    sidecarSource: sidecar.source,
    assembly: record.assembly !== false,
    swapAtRatio,
    recutAtRatio,
    keepRecentTokens: positiveInteger(record.keepRecentTokens) ?? DEFAULT_KEEP_RECENT_TOKENS,
    summaryTokens: positiveInteger(record.summaryTokens) ?? DEFAULT_SUMMARY_TOKENS,
    ...(healSourceTokens === undefined ? {} : { healSourceTokens }),
    contextWindow: positiveInteger(record.contextWindow) ?? DEFAULT_CONTEXT_WINDOW,
    readerTimeoutMs: positiveInteger(record.readerTimeoutMs) ?? DEFAULT_READER_TIMEOUT_MS,
    summarizerTokensPerCall:
      positiveInteger(record.summarizerTokensPerCall) ?? SUMMARIZER_CALL_TOKENS,
    summarizerTokensPerPass:
      positiveInteger(record.summarizerTokensPerPass) ?? SUMMARIZER_PASS_TOKENS,
    summarizerTokensPerHeal:
      positiveInteger(record.summarizerTokensPerHeal) ?? SUMMARIZER_HEAL_TOKENS,
    ...(summarizer === undefined ? {} : { summarizer }),
    ...(smartZone === undefined ? {} : { smartZone }),
    ...(zones === undefined ? {} : { zones }),
    ...(mechanicalTools === undefined ? {} : { mechanicalTools }),
  };
}

const OPTION_KEYS: Readonly<Record<keyof OpencodeLosslessOptions, true>> = {
  enabled: true,
  sidecarDir: true,
  assembly: true,
  summarizer: true,
  summarizerTokensPerCall: true,
  summarizerTokensPerPass: true,
  summarizerTokensPerHeal: true,
  mechanicalTools: true,
  swapAtRatio: true,
  recutAtRatio: true,
  smartZone: true,
  zones: true,
  keepRecentTokens: true,
  summaryTokens: true,
  healSourceTokens: true,
  contextWindow: true,
  readerTimeoutMs: true,
};
const ZONE_KEYS: Readonly<Record<keyof ThresholdConfig, true>> = {
  smartZone: true,
  swapAtRatio: true,
  swapAtTokens: true,
  recutAtRatio: true,
  recutAtTokens: true,
};

const LIST_OPTIONS: ReadonlySet<string> = new Set(["summarizer", "mechanicalTools"]);

/** What was configured and `readOptions` did not take, one line each. */
function optionProblems(raw: unknown, taken: RuntimeOptions): string[] {
  const problems: string[] = [];
  const unusable = (name: string, value: unknown): void => {
    problems.push(`${name} has an unusable value (${JSON.stringify(value)})`);
  };
  const compare = (prefix: string, known: object, given: object, used: object): void => {
    for (const [key, value] of Object.entries(given)) {
      if (value === undefined) continue;
      const name = prefix === "" ? key : `${prefix}.${key}`;
      const result = (used as Record<string, unknown>)[key];
      if (!Object.hasOwn(known, key)) problems.push(`${name} is not an option of this plugin`);
      else if (key === "zones" && isObject(value)) {
        for (const [model, zone] of Object.entries(value)) {
          const at = `zones[${JSON.stringify(model)}]`;
          if (isObject(zone)) compare(at, ZONE_KEYS, zone, taken.zones?.[model] ?? {});
          else unusable(at, zone);
        }
      } else if (LIST_OPTIONS.has(key)) {
        const entries: unknown[] = [value].flat();
        // An empty list of tools is the default. An empty chain names no model.
        if (key === "summarizer" && entries.length === 0) unusable(name, value);
        for (const entry of entries) {
          if (typeof entry !== "string" || entry.trim().length === 0) unusable(name, entry);
        }
      } else if (result !== value) {
        unusable(name, value);
      }
    }
  };
  if (isObject(raw)) compare("", OPTION_KEYS, raw, taken);
  return problems;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSidecarDir(raw: unknown): { dir: string; source: string } {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return { dir: raw, source: "explicit" };
  }
  const resolved = defaultSidecarDir();
  return { dir: resolved.dir, source: resolved.source };
}

function logSidecarDir(dir: string, source: string): void {
  try {
    console.log(`LCM sidecar dir: ${dir} (${source})`);
  } catch {}
  if (source === "explicit" || source === "fallback") return;
  try {
    if (resolve(FALLBACK_SIDECAR_DIR) === resolve(dir)) return;
    const entries = readdirSync(FALLBACK_SIDECAR_DIR);
    if (entries.length === 0) return;
    console.warn(
      `LCM sidecar: legacy ${resolve(FALLBACK_SIDECAR_DIR)} holds ${entries.length} file(s) ` +
        `and is not read. Sidecars now live in ${dir} (${source}). Nothing was moved. ` +
        `To keep the old dir set sidecarDir to "./.lossless". See /lossless-migrate.`,
    );
  } catch {}
}

function readSummarizer(raw: unknown): string | string[] | undefined {
  if (typeof raw === "string") return raw.trim().length === 0 ? undefined : raw;
  if (!Array.isArray(raw)) return undefined;
  const chain = raw.filter((entry): entry is string => typeof entry === "string");
  return chain.length === 0 ? undefined : chain;
}

function readMechanicalTools(raw: unknown): string[] | undefined {
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : undefined;
  if (list === undefined) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (name.length === 0) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.length === 0 ? undefined : out;
}

function positiveNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

function positiveInteger(raw: unknown): number | undefined {
  const value = positiveNumber(raw);
  return value !== undefined && Number.isInteger(value) ? value : undefined;
}

/** Above the call cap a value is a typo, not a paid call. Fall back instead of clamping. */
function readHealSourceTokens(raw: unknown): number | undefined {
  const value = positiveInteger(raw);
  return value !== undefined && value <= HEAL_SOURCE_MAX_TOKENS ? value : undefined;
}

function readRatio(raw: unknown): number | undefined {
  const value = positiveNumber(raw);
  return value !== undefined && value <= 1 ? value : undefined;
}

function readZones(raw: unknown): Record<string, ThresholdConfig> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const zones: Record<string, ThresholdConfig> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    const smartZone = positiveInteger(record.smartZone);
    const swapAtRatio = readRatio(record.swapAtRatio);
    const swapAtTokens = positiveInteger(record.swapAtTokens);
    const recutAtRatio = readRatio(record.recutAtRatio);
    const recutAtTokens = positiveInteger(record.recutAtTokens);
    if (
      smartZone === undefined &&
      swapAtRatio === undefined &&
      swapAtTokens === undefined &&
      recutAtRatio === undefined &&
      recutAtTokens === undefined
    ) {
      continue;
    }
    zones[key] = {
      ...(smartZone === undefined ? {} : { smartZone }),
      ...(swapAtRatio === undefined ? {} : { swapAtRatio }),
      ...(swapAtTokens === undefined ? {} : { swapAtTokens }),
      ...(recutAtRatio === undefined ? {} : { recutAtRatio }),
      ...(recutAtTokens === undefined ? {} : { recutAtTokens }),
    };
  }
  return Object.keys(zones).length === 0 ? undefined : zones;
}

function sessionModel(messages: readonly SessionMessageInfo[]): ModelRef | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const model = messages[index]?.model;
    if (model === undefined) continue;
    if (model.providerID.length === 0 || model.id.length === 0) continue;
    return {
      providerID: model.providerID,
      id: model.id,
      ...(model.variant === undefined ? {} : { variant: model.variant }),
    };
  }
  return undefined;
}

const definition = {
  id: PLUGIN_ID,
  setup: (ctx: OpencodeContext) => setupOpencodeLossless(ctx, ctx.options),
};

export default definition;
