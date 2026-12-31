import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { errorText, lcmHomePath, lcmStoreDirs, ListedStores } from "lossless-core";
import { LcmStore, SCHEMA_VERSION } from "lossless-core";
import { exportTranscript, writeWholeFile } from "lossless-core";
import { importTranscript, parseExport, undoneNote } from "lossless-core";
import { buildReport, collectMetricsEvents, depthStats } from "lossless-core";
import { checkIntegrity, repairIntegrity } from "lossless-core";
import { appendMetric } from "lossless-core";
import {
  listDbFootprints,
  dbFootprint,
  retentionPlan,
  storeFate,
  UnreadablePlace,
  type DbFootprint,
  type RetentionPlan,
} from "lossless-core";
import { effectiveThresholds, mergeZone, type CommitState } from "lossless-core";
import { describeSummarizerChain, resolveModels } from "lossless-core";
import { fmtTokens } from "lossless-core";
import { buildDiagnoseBundle, readSessionFormat } from "lossless-core";
import {
  cutMessageCount,
  cutText,
  healNext,
  healPreview,
  leftOutNote,
  makeLlm,
  runHeal,
} from "lossless-core";
import { makeRedact } from "lossless-core";
import { storeGeneration } from "lossless-core";
import { sessionFactLines } from "lossless-core";
import type { HealOutcome, LlmComplete } from "lossless-core";

import { piHostLabel, piModelHost, piModelKey, pluginLabel } from "../host.ts";
import { LcmCockpit, type CockpitDeps } from "./cockpit.ts";
import {
  DEFAULT_CONFIG,
  DEFAULT_SUMMARIZER_TOKENS_PER_HEAL,
  type LcmConfig,
  lcmConfigPath,
} from "./config-io.ts";
import { dumpSidecar } from "./sidecar-dump.ts";

export interface LcmCommandDeps {
  getStore(): LcmStore | undefined;
  openStore(): LcmStore | undefined;
  getConfig: () => LcmConfig;
  patchConfig: (patch: Partial<LcmConfig>) => void;
  resetConfig: () => void;
  clearCommitState: () => void;
  getCommitState: () => CommitState | null;
  getDbPath(sessionFile: string | undefined): string;
  keepRecentTokens(modelKey: string): number;
  /** The calibrated heal target and source window. The command itself has no
   * session calibration, so Pi resolves both from the same sample. */
  healBudgets?: (modelKey: string) => {
    targetTokens: number;
    sourceTokens?: number;
    callBudgetTokens: number;
  };
}

export const LCM_SUBCOMMANDS = [
  "settings",
  "status",
  "backup",
  "export",
  "import",
  "report",
  "dump",
  "doctor",
  "diagnose",
  "gc",
  "migrate",
  "heal",
] as const;

/** `cockpit` is another name for `settings`. */
const KNOWN_SUBCOMMANDS: ReadonlySet<string> = new Set([...LCM_SUBCOMMANDS, "cockpit"]);

type SaveFlag = { kind: "path"; path: string } | { kind: "absent" } | { kind: "missing-path" };

const gcLines = (stores: ReadonlyArray<DbFootprint & { why: string }>): string =>
  stores.map((s) => `  ${s.name}: ${(s.sizeBytes / 1024).toFixed(0)} KB, ${s.why}`).join("\n");

function parseSaveFlag(flags: readonly string[]): SaveFlag {
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--save") {
      const next = flags[i + 1];
      return next === undefined ? { kind: "missing-path" } : { kind: "path", path: next };
    }
    if (flag?.startsWith("--save=")) {
      const path = flag.slice("--save=".length);
      return path === "" ? { kind: "missing-path" } : { kind: "path", path };
    }
  }
  return { kind: "absent" };
}

type MaxNodesFlag = { kind: "absent" } | { kind: "value"; value: number } | { kind: "invalid" };

function parseMaxNodesFlag(flags: readonly string[]): MaxNodesFlag {
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--max-nodes") {
      const next = flags[i + 1];
      if (next === undefined || next.startsWith("--")) return { kind: "invalid" };
      return maxNodesValue(next);
    }
    if (flag?.startsWith("--max-nodes=")) {
      return maxNodesValue(flag.slice("--max-nodes=".length));
    }
  }
  return { kind: "absent" };
}

function maxNodesValue(raw: string): MaxNodesFlag {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? { kind: "value", value } : { kind: "invalid" };
}

function writeDumpTarget(target: string, text: string): void {
  // Unique temp with exclusive creation, then an atomic rename: a planted
  // predictable path is never touched and the destination swaps at once.
  const dir = dirname(target);
  const base = basename(target);
  let tmp = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = join(
      dir,
      `.${base}.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e9)}.tmp`,
    );
    try {
      writeFileSync(candidate, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      tmp = candidate;
      break;
    } catch (error) {
      if ((error as { code?: string })?.code === "EEXIST") continue;
      // A write can create the private file and then fail (disk full), so
      // remove the candidate before surfacing the error. EEXIST keeps its
      // continue above and never unlinks a pre-existing collision.
      try {
        unlinkSync(candidate);
      } catch {}
      throw error;
    }
  }
  if (tmp === "") throw new Error(`LCM dump: cannot create temp file beside ${target}.`);
  try {
    try {
      chmodSync(tmp, 0o600);
    } catch {}
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

/** A dry run reads the plan and makes no provider call. The type still carries
 * the sink, so `runHeal` records its start and complete rows. */
const healDryRunLlm: LlmComplete = Object.assign(
  async (): Promise<string> => {
    throw new Error("lcm: a heal dry run never calls the model");
  },
  { metrics: appendMetric },
);

/** The window that swaps are measured against: a smaller one that a provider named
 * goes before what Pi believes. */
function windowInUse(store: LcmStore, modelKey: string, believed: number): number {
  const named = store.getModelState(modelKey)?.contextWindow ?? null;
  return named === null || believed === 0 ? believed : Math.min(believed, named);
}

function healNotice(outcome: HealOutcome): string {
  if (outcome.dryRun) return healPreview(outcome, "/lcm heal --apply");
  const left = leftOutNote(outcome.counts);
  const stop = outcome.stop === "done" ? "" : ` (stopped: ${outcome.stop})`;
  const changed = outcome.counts.changed === 0 ? "" : `, changed ${outcome.counts.changed}`;
  const blockedSource =
    outcome.counts.blockedSource === 0 ? "" : ` (${outcome.counts.blockedSource} source)`;
  return `LCM heal: repaired ${outcome.counts.repaired} clean, improved ${outcome.counts.improved}, failed ${outcome.counts.failed}, blocked ${outcome.counts.blocked}${blockedSource}${changed}, remaining ${outcome.counts.notAttempted}; ${outcome.calls} model call(s)${stop}.${healNext(outcome)}${left}`;
}

export function registerLcmCommand(
  pi: Pick<ExtensionAPI, "registerCommand">,
  deps: LcmCommandDeps,
): void {
  const healInFlight = new Set<string>();
  const gcListed = new ListedStores();
  pi.registerCommand("lcm", {
    description: `LCM ${LCM_SUBCOMMANDS.join(" | ")}`,
    handler: async (args, ctx) => {
      const config = deps.getConfig();
      const sub = (args ?? "").trim().split(/\s+/)[0] || "status";
      if (!KNOWN_SUBCOMMANDS.has(sub)) {
        ctx.ui.notify(
          `LCM: there is no \`/lcm ${sub}\`. Use one of ${LCM_SUBCOMMANDS.join(", ")}.`,
          "warning",
        );
        return;
      }
      const db = deps.getDbPath(ctx.sessionManager.getSessionFile() ?? undefined);

      // Import restores history, so it is the one subcommand that opens the store:
      // every other one reads what the session has already ingested.
      if (sub === "import") {
        const store = deps.openStore();
        if (!store) {
          ctx.ui.notify("LCM import: no live session to import into.", "warning");
          return;
        }
        const arg = (args ?? "").trim().split(/\s+/).slice(1)[0];
        if (!arg) {
          ctx.ui.notify("LCM import: name a file written by /lcm export.", "warning");
          return;
        }
        let text: string;
        try {
          text = readFileSync(arg, "utf8");
        } catch (error) {
          ctx.ui.notify(
            `LCM import: cannot read ${arg} (${error instanceof Error ? error.message : String(error)}).`,
            "warning",
          );
          return;
        }
        const parsed = parseExport(text);
        if ("error" in parsed) {
          appendMetric({ event: "lcm", kind: "import", db, refused: parsed.error });
          ctx.ui.notify(`LCM import refused: ${parsed.error}.`, "warning");
          return;
        }
        const known = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id));
        const active = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
        const result = importTranscript(store, parsed.rows, (entryId) =>
          active.has(entryId) ? "live" : known.has(entryId) ? "undone" : "unknown",
        );
        appendMetric({ event: "lcm", kind: "import", db, ...result });
        const counted = (count: number, one: string, many: string) =>
          `${count} ${count === 1 ? one : many}`;
        ctx.ui.notify(
          result.refused
            ? `LCM import refused: ${result.refused}.`
            : `LCM import: ${counted(result.messagesInserted, "message", "messages")} and ${counted(result.summariesInserted, "summary", "summaries")} restored; ${counted(result.messagesSkipped + result.summariesSkipped, "row", "rows")} already present.${undoneNote(result)}`,
          result.refused ? "warning" : "info",
        );
        return;
      }

      const store = deps.getStore();
      if (!store) {
        ctx.ui.notify(
          sub === "heal"
            ? "LCM heal: no store for this session yet: nothing has been ingested, and an ephemeral session never writes one."
            : "LCM: no store for this session yet: nothing has been ingested, and an ephemeral session never writes one.",
          sub === "heal" ? "warning" : "info",
        );
        return;
      }
      const s = store.stats();

      if (sub === "settings" || sub === "cockpit") {
        if (ctx.mode !== "tui") {
          ctx.ui.notify("LCM cockpit requires interactive mode (TUI).", "warning");
          return;
        }
        const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;
        const activeZone = () => {
          const mk = piModelKey(ctx);
          const z = mk ? deps.getConfig().zones?.[mk] : undefined;
          return z ? mk : undefined;
        };
        const cockpitDeps: CockpitDeps = {
          getConfig: deps.getConfig,
          patchConfig: deps.patchConfig,
          getStats: () => deps.getStore()?.stats(),
          getActiveZone: activeZone,
          getContextUsage: () => {
            const u = ctx.getContextUsage();
            return u ? { tokens: u.tokens ?? 0, contextWindow: u.contextWindow } : undefined;
          },
          getSessionLabel: () => {
            const f = sessionFile ?? "(ephemeral)";
            const parts = f.split("/");
            return parts[parts.length - 1] ?? f;
          },
          getModels: () => {
            const scoped = (ctx.scopedModels ?? []).map((e) => `${e.model.provider}/${e.model.id}`);
            if (scoped.length > 0) return scoped;
            try {
              return ctx.modelRegistry
                .getAvailable()
                .slice(0, 60)
                .map((m: { provider: string; id: string }) => `${m.provider}/${m.id}`);
            } catch {
              return [];
            }
          },
          onBackup: () => {
            const st = deps.getStore();
            if (!st) return;
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            st.backup(`${db}.backup-${stamp}`);
          },
          onClearCache: deps.clearCommitState,
          onResetDefaults: deps.resetConfig,
          onDoctor: () => {
            const st = deps.getStore()?.stats();
            if (!st) return;
            const chain = describeSummarizerChain(
              resolveModels(piModelHost(ctx), deps.getConfig()),
            );
            ctx.ui.notify(
              [
                `LCM doctor: ${st.messages} msgs, ${st.summaries} summaries, ${(st.dbBytes / 1024).toFixed(0)} KB, pinned projection ${deps.getCommitState() ? "yes" : "no"}, assembly ${deps.getConfig().assemblyEnabled === false ? "off" : "on"}`,
                chain.state,
                ...(chain.level === "warning" ? [`⚠ ${chain.warning}`] : []),
              ].join("\n"),
              chain.level,
            );
          },
        };
        await ctx.ui.custom<boolean>(
          (tui, theme, _keybindings, done) => {
            const cockpit = new LcmCockpit(cockpitDeps, theme);
            cockpit.onClose = () => done(true);
            return {
              render: (width: number) => cockpit.render(width),
              handleInput: (data: string) => {
                cockpit.handleInput(data);
                tui.requestRender();
              },
              invalidate: () => cockpit.invalidate(),
            };
          },
          { overlay: true },
        );
        return;
      }

      if (sub === "status") {
        const pin = deps.getCommitState();
        const cuts = cutMessageCount(store, config.mechanicalTools);
        const usage = ctx.getContextUsage();
        const believed = usage?.contextWindow ?? 0;
        const tokens = usage?.tokens ?? 0;
        const mk = piModelKey(ctx);
        const stored = store.getModelState(mk);
        const corrected = stored?.contextWindow ?? null;
        const window = windowInUse(store, mk, believed);
        const resolved =
          window > 0
            ? effectiveThresholds(mergeZone(config, config.zones?.[mk]), window)
            : undefined;
        ctx.ui.notify(
          [
            `LCM: ${s.messages}${s.removedMessages > 0 ? ` (${s.removedMessages} removed, retained)` : ""} messages, ${s.summaries} summaries, ${(s.dbBytes / 1024).toFixed(0)} KB`,
            `projection: ${pin ? `pinned at cut ${pin.cutCount} (applied at ${(pin.appliedAtOccupancy * 100).toFixed(0)}%)` : "none"}`,
            `context: ${window > 0 ? `${((tokens / window) * 100).toFixed(0)}% of ${fmtTokens(window)}` : "unknown"}`,
            `thresholds: ${resolved ? `swap ${(resolved.swap * 100).toFixed(0)}% / recut ${(resolved.recut * 100).toFixed(0)}%${resolved.clamped ? " (clamped)" : ""}` : "window unknown"}`,
            `window: ${
              corrected === null
                ? `${believed > 0 ? fmtTokens(believed) : "unknown"} (Pi's belief, uncorrected)`
                : `Pi believes ${believed > 0 ? fmtTokens(believed) : "unknown"}, corrected to ${fmtTokens(corrected)} (${stored?.windowSource ?? "stated"})`
            }`,
            ...(cuts === 0 ? [] : [cutText(cuts, "/lcm heal --apply")]),
          ].join("\n"),
          cuts === 0 ? "info" : "warning",
        );
        return;
      }

      if (sub === "backup") {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const target = `${db}.backup-${stamp}`;
        try {
          store.backup(target);
        } catch (error) {
          ctx.ui.notify(`LCM backup failed, nothing was written: ${errorText(error)}`, "warning");
          return;
        }
        ctx.ui.notify(`LCM backup written: ${target}`, "info");
        return;
      }

      if (sub === "export") {
        const arg = (args ?? "").trim().split(/\s+/).slice(1)[0];
        const target =
          arg && arg.length > 0
            ? arg
            : `lcm-export-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
        const out = exportTranscript(store);
        writeFileSync(target, `${out.toJSONL()}\n`, "utf8");
        try {
          chmodSync(target, 0o600);
        } catch {}
        ctx.ui.notify(
          `LCM export: ${out.messages.length} messages + ${out.summaries.length} summaries → ${resolve(target)}`,
          "info",
        );
        return;
      }

      if (sub === "gc") {
        const flags = (args ?? "").split(/\s+/).slice(1);
        const apply = flags.includes("--apply");
        const dirs = lcmStoreDirs();
        let plan: RetentionPlan;
        try {
          plan = retentionPlan({ dirs, liveDbPath: db, now: Date.now() });
        } catch (error) {
          if (!(error instanceof UnreadablePlace)) throw error;
          if (apply) gcListed.take([]);
          ctx.ui.notify(
            `LCM gc stopped, nothing was deleted: ${error.message}. The sessions in there can still exist.`,
            "warning",
          );
          return;
        }
        const kept =
          plan.kept.length === 0
            ? ""
            : `\nKept, because it is not certain that the session is gone:\n${gcLines(plan.kept)}`;
        // Also when nothing is left to remove: a list is good for one `--apply`.
        const taken = apply ? gcListed.take(plan.removable) : undefined;
        if (!apply) gcListed.show(plan.removable);
        if (plan.removable.length === 0) {
          ctx.ui.notify(`LCM gc: nothing to remove.${kept}`, "info");
          return;
        }
        if (!apply) {
          ctx.ui.notify(
            `LCM gc dry-run: ${plan.removable.length} removable DB(s):\n${gcLines(plan.removable)}${kept}\nRun \`/lcm gc --apply\` to export-then-delete (backups are never touched).`,
            "info",
          );
          return;
        }
        if (taken === undefined) {
          ctx.ui.notify(
            "LCM gc: nothing was deleted. Run `/lcm gc` first and look at its list: `--apply` deletes only what stands there.",
            "warning",
          );
          return;
        }
        const candidates = taken.listed;
        const others =
          taken.others === 0
            ? ""
            : `\nNot deleted, because \`/lcm gc\` did not list them before: ${taken.others}.`;
        // Beside the stores it protects, like `/lcm backup`, and never in the
        // directory Pi happened to be started from: this file holds stored bytes,
        // secrets included, and a project directory is where those get committed.
        // One file for each, because `/lcm import` reads one store from a file.
        const exportBase = join(
          lcmHomePath("lcm"),
          `lcm-export-gc-${new Date().toISOString().replace(/[:.]/g, "-")}`,
        );
        let removed = 0;
        const stayed: string[] = [];
        for (const c of candidates) {
          try {
            // A session can come back while the others are exported.
            const now = dbFootprint(c.path);
            if (!now) throw new Error("the store cannot be read any more");
            const fate = storeFate(now, Date.now());
            if (fate.kind !== "removable") {
              stayed.push(
                `  ${c.name}: ${fate.kind === "kept" ? fate.why : "its session is in use again"}`,
              );
              continue;
            }
            const candidateStore = new LcmStore(c.path);
            const part = exportTranscript(candidateStore).toJSONL();
            candidateStore.close();
            const exportTarget = `${exportBase}-${basename(c.name, ".db")}.jsonl`;
            writeWholeFile(exportTarget, `${part}\n`);
            unlinkSync(c.path);
            for (const rest of ["-wal", "-shm"]) rmSync(`${c.path}${rest}`, { force: true });
            removed++;
            appendMetric({
              event: "lcm",
              kind: "gc-deleted",
              db: c.path,
              reason: c.reason,
              sizeBytes: c.sizeBytes,
              exportedTo: exportTarget,
            });
          } catch (error) {
            appendMetric({
              event: "lcm",
              kind: "compaction-error",
              stage: "gc",
              db: c.path,
              error: errorText(error),
            });
            stayed.push(`  ${c.name}: ${errorText(error)}`);
          }
        }
        const exported =
          removed === 0
            ? ""
            : `\nEach one is exported to ${exportBase}-<store>.jsonl. \`/lcm import <file>\` in a new session brings back its messages and summaries, but not the longer texts behind the summaries, their file lists, the token ratio and the session it belonged to.`;
        ctx.ui.notify(
          `LCM gc: removed ${removed} of ${candidates.length} DB(s).${exported}${others}${stayed.length === 0 ? "" : `\nNot deleted:\n${stayed.join("\n")}`}`,
          stayed.length === 0 ? "info" : "warning",
        );
        return;
      }

      if (sub === "migrate") {
        const apply = (args ?? "").split(/\s+/).slice(1).includes("--apply");
        const stale: Array<{ path: string; name: string; generation: number; sizeBytes: number }> =
          [];
        let current = 0;
        let broken = 0;
        for (const fp of lcmStoreDirs().flatMap(listDbFootprints)) {
          if (fp.name.startsWith("scratch-")) continue;
          const generation = storeGeneration(fp.path);
          if (generation === undefined) broken++;
          else if (generation < SCHEMA_VERSION) stale.push({ ...fp, generation });
          else current++;
        }
        if (stale.length === 0) {
          ctx.ui.notify(
            `LCM migrate: nothing to do (${current} store(s) at generation ${SCHEMA_VERSION}${broken === 0 ? "" : `, ${broken} unreadable`}).`,
            "info",
          );
          return;
        }
        const summary = stale
          .map(
            (s) =>
              `  ${s.name}: generation ${s.generation} → ${SCHEMA_VERSION} (${(s.sizeBytes / 1024).toFixed(0)} KB)`,
          )
          .join("\n");
        if (!apply) {
          ctx.ui.notify(
            `LCM migrate dry-run: ${stale.length} store(s) older than generation ${SCHEMA_VERSION} (${current} already current${broken === 0 ? "" : `, ${broken} unreadable`}):\n${summary}\nRun \`/lcm migrate --apply\` to upgrade them in place. A store is a rebuildable index, and the upgrade is the same one its own session applies when it next opens.`,
            "info",
          );
          return;
        }
        let migrated = 0;
        let failed = 0;
        for (const s of stale) {
          try {
            const candidate = new LcmStore(s.path);
            const fromGeneration = candidate.generation;
            candidate.close();
            migrated++;
            appendMetric({
              event: "lcm",
              kind: "store-migrated",
              db: s.name,
              fromGeneration,
              toGeneration: SCHEMA_VERSION,
            });
          } catch (error) {
            failed++;
            appendMetric({
              event: "lcm",
              kind: "compaction-error",
              stage: "migrate",
              db: s.path,
              error: errorText(error),
            });
          }
        }
        ctx.ui.notify(
          `LCM migrate: upgraded ${migrated} of ${stale.length} store(s) to generation ${SCHEMA_VERSION}${failed === 0 ? "" : `, ${failed} failed`}. Cross-session search now reads them.`,
          "info",
        );
        return;
      }

      if (sub === "heal") {
        const flags = (args ?? "").trim().split(/\s+/).slice(1);
        const apply = flags.includes("--apply");
        const maxNodes = parseMaxNodesFlag(flags);
        if (maxNodes.kind === "invalid") {
          ctx.ui.notify(
            "LCM heal: --max-nodes takes a positive whole number, e.g. `/lcm heal --apply --max-nodes 8`.",
            "warning",
          );
          return;
        }
        const span = store.entrySpan();
        if (!span) {
          ctx.ui.notify("LCM heal: this session has no stored entries yet.", "info");
          return;
        }
        const session = basename(db);
        if (store.hasLiveRun()) {
          ctx.ui.notify(
            "LCM heal: a compaction pass is in flight; retry when it finishes.",
            "warning",
          );
          return;
        }
        if (healInFlight.has(session)) {
          ctx.ui.notify("LCM heal: a repair is already running for this session.", "warning");
          return;
        }
        const healTokens = config.summarizerTokensPerHeal ?? DEFAULT_SUMMARIZER_TOKENS_PER_HEAL;
        healInFlight.add(session);
        const budgets = deps.healBudgets?.(piModelKey(ctx)) ?? {
          targetTokens: config.summaryTokens ?? 1500,
          callBudgetTokens: config.summarizerTokensPerCall ?? 60_000,
        };
        const configuredSource = budgets.sourceTokens ?? config.healSourceTokens;
        const redact = makeRedact(deps.getConfig);
        const maxNodeInput = maxNodes.kind === "value" ? { maxNodes: maxNodes.value } : {};
        const budgetInput = {
          ...(config.mechanicalTools === undefined
            ? {}
            : { mechanicalTools: config.mechanicalTools }),
          maxTokens: healTokens,
          targetTokens: budgets.targetTokens,
          callBudgetTokens: budgets.callBudgetTokens,
          ...(configuredSource === undefined ? {} : { sourceTokens: configuredSource }),
        };
        try {
          if (apply) {
            const llm = makeLlm(
              piModelHost(ctx),
              {
                ...config,
                summarizerTokensPerPass:
                  config.summarizerTokensPerHeal ?? DEFAULT_SUMMARIZER_TOKENS_PER_HEAL,
              },
              {
                session,
                stage: "heal",
                span: { firstEntryId: span.first, lastEntryId: span.last },
                sink: appendMetric,
                redact,
              },
            );
            if (!llm) {
              ctx.ui.notify(
                "LCM heal: no summarizer model resolves for this session; nothing was repaired.",
                "warning",
              );
              return;
            }
            const outcome = await runHeal(
              store,
              { session, redact, ...budgetInput, ...maxNodeInput },
              llm,
            );
            ctx.ui.notify(healNotice(outcome), outcome.failed.length > 0 ? "warning" : "info");
            return;
          }
          const outcome = await runHeal(
            store,
            { session, redact, dryRun: true, ...budgetInput, ...maxNodeInput },
            healDryRunLlm,
          );
          ctx.ui.notify(healNotice(outcome), "info");
        } catch (error) {
          ctx.ui.notify(
            `LCM heal failed: ${error instanceof Error ? error.message : String(error)}`,
            "warning",
          );
        } finally {
          healInFlight.delete(session);
        }
        return;
      }

      if (sub === "report") {
        const all = (args ?? "").trim().split(/\s+/).includes("--all");
        const events = collectMetricsEvents();
        const tag = basename(db);
        ctx.ui.notify(
          buildReport(all ? events : events.filter((event) => event.session === tag)),
          "info",
        );
        return;
      }

      if (sub === "dump") {
        const flags = (args ?? "").trim().split(/\s+/).slice(1);
        const save = parseSaveFlag(flags);
        if (save.kind === "missing-path") {
          ctx.ui.notify(
            "LCM dump --save: name the file to write, e.g. `/lcm dump --save lcm-dump.txt`.",
            "warning",
          );
          return;
        }
        const includeRemoved = flags.includes("--include-removed");
        const savePath = save.kind === "path" ? save.path : undefined;
        const query = flags
          .filter((flag, index) => {
            if (flag.startsWith("--")) return false;
            if (save.kind === "path" && flags[index - 1] === "--save") return false;
            if (save.kind === "path" && flag === save.path && flags.includes("--save")) {
              return false;
            }
            return true;
          })
          .join(" ");
        const tag = basename(db);
        const result = dumpSidecar({
          path: db,
          sessionId: tag,
          redact: makeRedact(deps.getConfig),
          ...(includeRemoved ? { includeRemoved: true as const } : {}),
          metricRows: collectMetricsEvents().filter((e) => e.session === tag),
          ...(query.length > 0 ? { sampleQuery: query } : {}),
        });
        if (result.status === "skipped") {
          ctx.ui.notify(`LCM dump skipped: ${result.reason} (${result.detail}).`, "warning");
          return;
        }
        if (savePath !== undefined) {
          try {
            writeDumpTarget(savePath, `${result.text}\n`);
          } catch (error) {
            ctx.ui.notify(
              `LCM dump: cannot write ${savePath} (${error instanceof Error ? error.message : String(error)}).`,
              "warning",
            );
            return;
          }
          ctx.ui.notify(
            `LCM dump: wrote ${Buffer.byteLength(result.text, "utf8")} bytes to ${savePath} (mode 0600).`,
            "info",
          );
          return;
        }
        ctx.ui.notify(result.text, "info");
        return;
      }

      if (sub === "doctor") {
        const usage = ctx.getContextUsage();
        const mk = piModelKey(ctx);
        const window = windowInUse(store, mk, usage?.contextWindow ?? 0);
        const z = config.zones?.[mk];
        const pin = deps.getCommitState();
        const flags = (args ?? "").trim().split(/\s+/).slice(1);
        const repairs = flags.includes("--repair") ? repairIntegrity(store) : [];
        const integrity = checkIntegrity(store);
        const violations = integrity.findings.filter((f) => f.severity === "violation");
        const chain = describeSummarizerChain(resolveModels(piModelHost(ctx), config));
        const lines = [
          `LCM doctor: ${db}`,
          ...sessionFactLines({
            stats: s,
            integrity: { checks: integrity.checks, findings: integrity.findings, repairs },
            depthRows: depthStats(store.allSummaries()),
            pin,
            model: mk,
            window:
              window > 0
                ? { tokens: window, effective: effectiveThresholds(mergeZone(config, z), window) }
                : null,
            chain,
            zoneConfigured: z !== undefined,
            config,
            keepRecentTokens: deps.keepRecentTokens(mk),
            configPath: lcmConfigPath(),
          }),
        ];
        const footprints = lcmStoreDirs().flatMap(listDbFootprints);
        const totalBytes = footprints.reduce((n, f) => n + f.sizeBytes, 0);
        const backupCount = lcmStoreDirs()
          .flatMap((dir) => (existsSync(dir) ? readdirSync(dir) : []))
          .filter((name) => name.includes(".backup-")).length;
        lines.push(
          `store footprint: ${footprints.length} session DBs, ${(totalBytes / 1024 / 1024).toFixed(1)} MB total, ${backupCount} backup file(s) (never auto-deleted)`,
        );
        for (const f of footprints.slice(0, 20)) {
          const tag = f.path === db ? " (this session)" : "";
          const ageMs = Math.max(0, Date.now() - f.modifiedAt);
          const age =
            ageMs < 60_000
              ? "just now"
              : ageMs < 3_600_000
                ? `${Math.round(ageMs / 60_000)}m ago`
                : ageMs < 86_400_000
                  ? `${Math.round(ageMs / 3_600_000)}h ago`
                  : `${Math.round(ageMs / 86_400_000)}d ago`;
          lines.push(`  ${f.name}: ${(f.sizeBytes / 1024).toFixed(0)} KB, modified ${age}${tag}`);
        }
        if (footprints.length > 20) lines.push(`  … ${footprints.length - 20} more`);
        ctx.ui.notify(
          lines.join("\n"),
          chain.level === "warning" || violations.length > 0 ? "warning" : "info",
        );
        return;
      }

      if (sub === "diagnose") {
        // The block is bytes a reporter may have to copy, and a copy of a
        // notification carries the host's line breaks. `--save` is the path
        // that never wraps; both forms write the same block the notify would.
        const save = parseSaveFlag((args ?? "").trim().split(/\s+/).slice(1));
        if (save.kind === "missing-path") {
          ctx.ui.notify(
            "LCM diagnose --save: name the file to write, e.g. `/lcm diagnose --save lcm-diagnose.txt`.",
            "warning",
          );
          return;
        }
        const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;
        const usage = ctx.getContextUsage();
        const mk = piModelKey(ctx);
        const window = windowInUse(store, mk, usage?.contextWindow ?? 0);
        const z = config.zones?.[mk];
        const integrity = checkIntegrity(store);
        const chain = describeSummarizerChain(resolveModels(piModelHost(ctx), config));
        const effective = { ...DEFAULT_CONFIG, ...config };
        const tag = basename(db);
        const bundle = buildDiagnoseBundle({
          versions: { plugin: pluginLabel, host: piHostLabel },
          runtime: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            mode: ctx.mode,
          },
          session: {
            store: tag,
            file: sessionFile === undefined ? "(none)" : basename(sessionFile),
            format: readSessionFormat(sessionFile),
          },
          facts: {
            stats: s,
            integrity: { checks: integrity.checks, findings: integrity.findings, repairs: [] },
            depthRows: depthStats(store.allSummaries()),
            pin: deps.getCommitState(),
            model: mk,
            window:
              window > 0
                ? { tokens: window, effective: effectiveThresholds(mergeZone(config, z), window) }
                : null,
            chain,
            zoneConfigured: z !== undefined,
            config: effective,
            keepRecentTokens: deps.keepRecentTokens(mk),
          },
          config: { effective: JSON.stringify(effective), path: lcmConfigPath() },
          metrics: collectMetricsEvents().filter((e) => e.session === tag),
          redact: makeRedact(deps.getConfig),
          home: homedir(),
        });
        const level =
          chain.level === "warning" || integrity.findings.some((f) => f.severity === "violation")
            ? "warning"
            : "info";
        if (save.kind === "path") {
          try {
            writeFileSync(save.path, `${bundle}\n`, "utf8");
            chmodSync(save.path, 0o600);
          } catch (error) {
            ctx.ui.notify(
              `LCM diagnose: cannot write ${save.path} (${error instanceof Error ? error.message : String(error)}).`,
              "warning",
            );
            return;
          }
          ctx.ui.notify(
            `LCM diagnose: wrote ${Buffer.byteLength(bundle, "utf8")} bytes to ${save.path} (mode 0600); the block is in the file, not in this notification.`,
            level,
          );
          return;
        }
        ctx.ui.notify(bundle, level);
        return;
      }
    },
  });
}
