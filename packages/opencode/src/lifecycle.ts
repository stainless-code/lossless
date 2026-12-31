import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  errorText,
  healNext,
  healPreview,
  leftOutNote,
  LcmStore,
  makeRedactConfigAdapter,
  SCHEMA_VERSION,
  buildDiagnoseBundle,
  checkIntegrity,
  depthStats,
  dbFootprint,
  effectiveThresholds,
  exportThenDrop,
  exportTranscript,
  importTranscript,
  undoneNote,
  mergeZone,
  modelKey,
  parseExport,
  repairIntegrity,
  storeGeneration,
  type DiagnoseBundleInput,
  type FactConfig,
  type HealOutcome,
  type ThresholdConfig,
  type ListedStores,
} from "lossless-core";

import type { CommandDefinition, ModelRef, SessionMessageInfo } from "./host.ts";
import { storedEntries } from "./map.ts";
import { readMetricRows } from "./metrics.ts";
import { dumpSidecar } from "./sidecar-dump.ts";
import { sessionIdsIn, type SidecarRef, type Sidecars } from "./sidecars.ts";
import { summarizerConfig, type SummarizerOptions } from "./summarizer.ts";
import { hostSaysOf } from "./undone.ts";

export interface LifecycleOptions extends SummarizerOptions {
  readonly assembly: boolean;
  readonly swapAtRatio: number;
  readonly recutAtRatio: number;
  readonly keepRecentTokens: number;
  /** Where the sidecar dir came from. Diagnose prints it. `explicit` when the option is set, else the default source. */
  readonly sidecarSource?: string;
  readonly healSourceTokens?: number;
  readonly smartZone?: number;
  readonly zones?: Readonly<Record<string, ThresholdConfig>>;
  readonly redactSecrets?: boolean;
}

export interface HealRunRequest {
  readonly sessionID: string;
  readonly store: LcmStore;
  readonly span: { readonly first: string; readonly last: string };
  readonly dryRun: boolean;
  readonly maxNodes?: number;
}

/** `not-ours` is a session the host does not have, whose sidecar does not carry the
 * mark of the host's database. Another database can have it. */
export type SessionState = "exists" | "gone" | "unknown" | "not-ours";

export interface LifecycleDeps {
  readonly sidecars: Sidecars;
  readonly options: LifecycleOptions;
  readonly version: () => string;
  readonly host: () => string;
  readonly prompt: (sessionID: string, text: string) => Promise<unknown>;
  /** The messages the host has for a session, since its last compaction. */
  readonly history?: (sessionID: string) => Promise<readonly SessionMessageInfo[]>;
  readonly record: (row: Record<string, unknown>) => void;
  readonly heal: (request: HealRunRequest) => Promise<HealOutcome>;
  /** Whether the host still has a session, or is known to have had it. */
  readonly sessionState: (sessionID: string) => Promise<SessionState>;
  /** What the last list of gc has shown. */
  readonly gcListed: ListedStores;
  /** How long gc waits for one of those answers. Five seconds by default. */
  readonly sessionStateMs?: number;
  readonly model?: (sessionID: string) => Promise<ModelRef | undefined>;
  readonly window?: (model: ModelRef) => Promise<number>;
}

const STAMP = (): string => new Date().toISOString().replace(/[:.]/g, "-");

function argsOf(text: string): string[] {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens[0]?.startsWith("/lossless-")) tokens.shift();
  return tokens;
}

function valueOf(args: readonly string[], name: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline !== undefined) return inline.slice(name.length + 1);
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  // `--save --repair` is a missing value, not a file named `--repair`.
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function currentStore(deps: LifecycleDeps, sessionID: string): LcmStore | undefined {
  if (!existsSync(deps.sidecars.pathFor(sessionID))) return undefined;
  return deps.sidecars.for(sessionID);
}

function chmodFile(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {}
}

function writeDumpTarget(target: string, text: string): void {
  // Exclusive create plus atomic rename. The code never touches a planted path.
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
      // Only unlink what `wx` created. An EEXIST collision belongs to someone else.
      try {
        unlinkSync(candidate);
      } catch {}
      throw error;
    }
  }
  if (tmp === "") throw new Error(`LCM dump: cannot create temp file beside ${target}.`);
  try {
    chmodFile(tmp);
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(value);
}

function maskSidecarDir(dir: string, home: string): string {
  if (dir === home || dir.startsWith(`${home}/`)) return `~${dir.slice(home.length)}`;
  if (isAbsolutePath(dir)) return "<path>";
  return dir;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function backupCommand(deps: LifecycleDeps): CommandDefinition {
  return {
    name: "lossless-backup",
    description: "Write a timestamped copy of this session's sidecar beside it.",
    execute: async (input) => {
      const store = currentStore(deps, input.sessionID);
      if (store === undefined) {
        await deps.prompt(input.sessionID, "LCM backup: no stored history for this session yet.");
        return;
      }
      try {
        const arg = argsOf(input.prompt.text)[0];
        const target =
          arg === undefined
            ? `${deps.sidecars.pathFor(input.sessionID)}.backup-${STAMP()}`
            : resolve(arg);
        store.backup(target);
        chmodFile(target);
        await deps.prompt(input.sessionID, `LCM backup written: ${target}`);
      } catch (error) {
        await deps.prompt(
          input.sessionID,
          `LCM backup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

export function exportCommand(deps: LifecycleDeps): CommandDefinition {
  return {
    name: "lossless-export",
    description: "Write this session's verbatim transcript and summaries as JSONL.",
    execute: async (input) => {
      const store = currentStore(deps, input.sessionID);
      if (store === undefined) {
        await deps.prompt(input.sessionID, "LCM export: no stored history for this session yet.");
        return;
      }
      try {
        const arg = argsOf(input.prompt.text)[0];
        const target =
          arg === undefined
            ? join(deps.sidecars.dir, `lossless-export-${STAMP()}.jsonl`)
            : resolve(arg);
        const out = exportTranscript(store);
        writeFileSync(target, `${out.toJSONL()}\n`, { encoding: "utf8", mode: 0o600 });
        chmodFile(target);
        await deps.prompt(
          input.sessionID,
          `LCM export: ${out.messages.length} messages + ${out.summaries.length} summaries -> ${target} (mode 0600).`,
        );
      } catch (error) {
        await deps.prompt(
          input.sessionID,
          `LCM export failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

export function importCommand(deps: LifecycleDeps): CommandDefinition {
  return {
    name: "lossless-import",
    description: "Restore rows from a JSONL file written by lossless-export.",
    execute: async (input) => {
      const args = argsOf(input.prompt.text);
      const arg = args[0];
      if (arg === undefined) {
        await deps.prompt(
          input.sessionID,
          "LCM import: name a file written by /lossless-export, e.g. `/lossless-import lossless-export.jsonl`.",
        );
        return;
      }
      try {
        const parsed = parseExport(readFileSync(resolve(arg), "utf8"));
        if ("error" in parsed) {
          await deps.prompt(input.sessionID, `LCM import refused: ${parsed.error}.`);
          return;
        }
        const entryIds = parsed.rows.flatMap((row) =>
          row.rowType === "message" ? [row.entryId] : [],
        );
        // Without the history the file alone counts, and the answer says what it lacks.
        const history = (await deps.history?.(input.sessionID).catch(() => undefined)) ?? [];
        const result = importTranscript(
          deps.sidecars.for(input.sessionID),
          parsed.rows,
          hostSaysOf(input.sessionID, history, entryIds),
        );
        if (result.refused !== undefined) {
          await deps.prompt(input.sessionID, `LCM import refused: ${result.refused}.`);
          return;
        }
        await deps.prompt(
          input.sessionID,
          `LCM import: ${result.messagesInserted} messages inserted, ${result.messagesSkipped} skipped; ${result.summariesInserted} summaries inserted, ${result.summariesSkipped} skipped.${undoneNote(result)}`,
        );
      } catch (error) {
        await deps.prompt(
          input.sessionID,
          `LCM import failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

export function diagnoseCommand(deps: LifecycleDeps): CommandDefinition {
  const redact = makeRedactConfigAdapter(deps.options);
  return {
    name: "lossless-diagnose",
    description: "Build a pasteable, redacted diagnostics block for this session.",
    execute: async (input) => {
      const store = currentStore(deps, input.sessionID);
      if (store === undefined) {
        await deps.prompt(input.sessionID, "LCM diagnose: no stored history for this session yet.");
        return;
      }
      try {
        const args = argsOf(input.prompt.text);
        let repairs: string[] = [];
        if (args.includes("--repair")) {
          try {
            repairs = repairIntegrity(store);
          } catch (error) {
            repairs = [`repair failed: ${error instanceof Error ? error.message : String(error)}`];
          }
        }
        const stats = store.stats();
        const integrity = checkIntegrity(store);
        let model: ModelRef | undefined;
        try {
          model = await deps.model?.(input.sessionID);
        } catch {}
        const modelLabel = model === undefined ? "(session model)" : modelKey(model);
        const zone = model === undefined ? undefined : deps.options.zones?.[modelLabel];
        let windowTokens: number | undefined;
        if (model !== undefined && deps.window !== undefined) {
          try {
            windowTokens = await deps.window(model);
          } catch {}
        }
        const effective =
          windowTokens === undefined
            ? null
            : effectiveThresholds(mergeZone(deps.options, zone), windowTokens);
        const chain = {
          level: "info" as const,
          state: `summarizer: ${Array.isArray(deps.options.summarizer) ? deps.options.summarizer.join(" -> ") : (deps.options.summarizer ?? "auto")}`,
        };
        const config: FactConfig = {
          assemblyEnabled: deps.options.assembly,
          swapAtRatio: deps.options.swapAtRatio,
          recutAtRatio: deps.options.recutAtRatio,
          ...(deps.options.smartZone === undefined ? {} : { smartZone: deps.options.smartZone }),
        };
        const inputBundle: DiagnoseBundleInput = {
          versions: { plugin: deps.version, host: deps.host },
          runtime: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            mode: "plugin",
          },
          session: {
            store: basename(deps.sidecars.pathFor(input.sessionID)),
            file: "(opencode v2 session)",
            format: "opencode v2",
          },
          facts: {
            stats,
            integrity: { checks: integrity.checks, findings: integrity.findings, repairs },
            depthRows: depthStats(store.allSummaries()),
            pin: null,
            model: modelLabel,
            window:
              windowTokens === undefined || effective === null
                ? null
                : { tokens: windowTokens, effective },
            chain,
            zoneConfigured: zone !== undefined,
            config,
            keepRecentTokens: deps.options.keepRecentTokens,
          },
          config: {
            effective: JSON.stringify({
              assembly: deps.options.assembly,
              swapAtRatio: deps.options.swapAtRatio,
              recutAtRatio: deps.options.recutAtRatio,
              keepRecentTokens: deps.options.keepRecentTokens,
              ...(deps.options.smartZone === undefined
                ? {}
                : { smartZone: deps.options.smartZone }),
              ...summarizerConfig(deps.options),
              ...(deps.options.summarizerTokensPerHeal === undefined
                ? {}
                : { summarizerTokensPerHeal: deps.options.summarizerTokensPerHeal }),
              ...(deps.options.healSourceTokens === undefined
                ? {}
                : { healSourceTokens: deps.options.healSourceTokens }),
              ...(deps.options.zones === undefined ? {} : { zones: deps.options.zones }),
            }),
            path: "opencode.json plugin options",
          },
          metrics: readMetricRows(deps.sidecars.dir).filter(
            (row): row is Record<string, unknown> =>
              isRecord(row) && row.session === input.sessionID,
          ),
          redact,
          home: homedir(),
        };
        const bundle = buildDiagnoseBundle(inputBundle);
        const body = `sidecar: ${maskSidecarDir(deps.sidecars.dir, inputBundle.home)} (${deps.options.sidecarSource ?? "explicit"})\n${bundle}`;
        if (args.includes("--save") && !valueOf(args, "--save")) {
          await deps.prompt(
            input.sessionID,
            "LCM diagnose --save: name the file to write, e.g. `/lossless-diagnose --save lossless-diagnose.txt`.",
          );
          return;
        }
        const save = valueOf(args, "--save");
        if (save !== undefined) {
          const target = resolve(save);
          writeFileSync(target, `${body}\n`, { encoding: "utf8", mode: 0o600 });
          chmodFile(target);
          await deps.prompt(
            input.sessionID,
            `LCM diagnose: wrote ${Buffer.byteLength(body, "utf8")} bytes to ${target} (mode 0600).`,
          );
          return;
        }
        await deps.prompt(input.sessionID, body);
      } catch (error) {
        await deps.prompt(
          input.sessionID,
          `LCM diagnose failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

export function migrateCommand(deps: LifecycleDeps): CommandDefinition {
  return {
    name: "lossless-migrate",
    description: "Upgrade older-schema sidecars in place; dry-run unless --apply is passed.",
    execute: async (input) => {
      const args = argsOf(input.prompt.text);
      const apply = args.includes("--apply");
      const live = new Set(deps.sidecars.ids().map((id) => deps.sidecars.pathFor(id)));
      const currentPath = deps.sidecars.pathFor(input.sessionID);
      const refs = [
        ...(existsSync(currentPath)
          ? [{ id: basename(currentPath, ".sqlite"), path: currentPath }]
          : []),
        ...deps.sidecars.list(input.sessionID),
      ].filter((ref) => !live.has(ref.path));
      const stale: Array<{ id: string; path: string; generation: number }> = [];
      let current = live.size;
      let broken = 0;
      for (const ref of refs) {
        const generation = storeGeneration(ref.path);
        if (generation === undefined) broken++;
        else if (generation < SCHEMA_VERSION) stale.push({ ...ref, generation });
        else current++;
      }
      if (stale.length === 0) {
        await deps.prompt(
          input.sessionID,
          `LCM migrate: nothing to do (${current} sidecar(s) at generation ${SCHEMA_VERSION}${broken === 0 ? "" : `, ${broken} unreadable`}).`,
        );
        return;
      }
      const summary = stale
        .map((ref) => `  ${ref.id}: generation ${ref.generation} -> ${SCHEMA_VERSION}`)
        .join("\n");
      if (!apply) {
        await deps.prompt(
          input.sessionID,
          `LCM migrate dry-run: ${stale.length} sidecar(s) older than generation ${SCHEMA_VERSION} (${current} current${broken === 0 ? "" : `, ${broken} unreadable`}):\n${summary}\nRun \`/lossless-migrate --apply\` to upgrade them in place.`,
        );
        return;
      }
      let migrated = 0;
      let failed = 0;
      for (const ref of stale) {
        try {
          const store = new LcmStore(ref.path);
          store.close();
          migrated++;
          deps.record({
            kind: "migrate",
            action: "migrated",
            session: ref.id,
            fromGeneration: ref.generation,
            toGeneration: SCHEMA_VERSION,
          });
        } catch (error) {
          failed++;
          deps.record({
            kind: "migrate",
            action: "failed",
            session: ref.id,
            error: errorText(error),
          });
        }
      }
      await deps.prompt(
        input.sessionID,
        `LCM migrate: upgraded ${migrated} of ${stale.length} sidecar(s) to generation ${SCHEMA_VERSION}${failed === 0 ? "" : `, ${failed} failed`}.`,
      );
    },
  };
}

/** A `--session` target younger than this is treated as possibly live in another process. */
export const GC_RECENCY_GRACE_MINUTES = 60;
/** Candidates younger than this carry a warning naming up to 5 ids. */
export const GC_WARN_YOUNG_HOURS = 24;
const GC_GRACE_MS = GC_RECENCY_GRACE_MINUTES * 60_000;
const GC_YOUNG_MS = GC_WARN_YOUNG_HOURS * 3_600_000;
/** Kept sidecars that one answer names. The model reads every line of it. */
const GC_KEPT_LINES = 20;

function gcYoungWarning(ids: readonly string[]): string | undefined {
  if (ids.length === 0) return undefined;
  const shown = ids.slice(0, 5).join(", ");
  return `Note: ${ids.length} sidecar(s) younger than 24 hour(s): ${shown}${ids.length > 5 ? ", ..." : ""}. Confirm no other opencode process is using them before --apply.`;
}

function gcSkippedLine(ids: readonly string[]): string {
  return `Skipped ${ids.length} sidecar(s) active within the last 60 minute(s). Pass --session <id> to target one explicitly: ${ids.join(", ")}.`;
}

export function gcCommand(deps: LifecycleDeps): CommandDefinition {
  return {
    name: "lossless-gc",
    description: "List old sidecars whose session is gone, or with --apply export and delete them.",
    execute: async (input) => {
      const args = argsOf(input.prompt.text);
      const apply = args.includes("--apply");
      const force = args.includes("--force");
      if (args.includes("--session") && valueOf(args, "--session") === undefined) {
        await deps.prompt(input.sessionID, "LCM gc: --session takes a session id.");
        return;
      }
      if (args.includes("--older-than") && valueOf(args, "--older-than") === undefined) {
        await deps.prompt(input.sessionID, "LCM gc: --older-than takes a number of days.");
        return;
      }
      const sessionId = valueOf(args, "--session");
      if (force && sessionId === undefined) {
        await deps.prompt(input.sessionID, "LCM gc: --force needs --session <id>.");
        return;
      }
      const live = new Set(deps.sidecars.ids().map((id) => deps.sidecars.pathFor(id)));
      if (sessionId !== undefined && live.has(deps.sidecars.pathFor(sessionId))) {
        await deps.prompt(
          input.sessionID,
          `LCM gc: session ${sessionId} is open in this process. The command never deletes an open sidecar.`,
        );
        return;
      }
      const rawDays = valueOf(args, "--older-than") ?? "30";
      const days = Number.parseFloat(rawDays.replace(/d$/u, ""));
      if (!Number.isFinite(days) || days < 0) {
        await deps.prompt(input.sessionID, "LCM gc: --older-than takes a number of days.");
        return;
      }
      if (days <= 0 && sessionId === undefined) {
        await deps.prompt(
          input.sessionID,
          "LCM gc: --older-than 0 needs --session <id>. Without --session it would match every other sidecar, including ones live in another process.",
        );
        return;
      }
      const refs = deps.sidecars.list(input.sessionID).filter((ref) => !live.has(ref.path));
      const selected =
        sessionId === undefined ? refs : refsOf(refs, sessionId, deps.sidecars.pathFor(sessionId));
      if (sessionId !== undefined && selected.length === 0) {
        await deps.prompt(
          input.sessionID,
          `LCM gc: no sidecar for session ${sessionId}. The current session is never a candidate.`,
        );
        return;
      }
      const ageMsOf = (mtimeMs: number): number => Math.max(0, Date.now() - mtimeMs);
      const isRecent = (mtimeMs: number): boolean => !force && ageMsOf(mtimeMs) < GC_GRACE_MS;
      const skip = (session: string, reason: string): void =>
        deps.record({ kind: "gc", action: "skipped", session, reason });
      const entries = selected.flatMap((ref) => {
        const found = dbFootprint(ref.path);
        return found === undefined
          ? []
          : [{ ref, size: found.sizeBytes, mtimeMs: found.modifiedAt }];
      });
      if (sessionId !== undefined && entries.length === 0) {
        await deps.prompt(
          input.sessionID,
          `LCM gc: nothing eligible for session ${sessionId} (sidecar unreadable).`,
        );
        return;
      }

      const waitMs = deps.sessionStateMs ?? SESSION_STATE_MS;
      let isSilent = false;
      /** After one question without an answer the others are not asked: each one would
       * take as long again. */
      const stateOf = async (id: string): Promise<SessionState | "silent"> => {
        if (isSilent) return "silent";
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<"silent">((resolve) => {
          timer = setTimeout(() => resolve("silent"), waitMs);
        });
        const state = await Promise.race([deps.sessionState(id), late]).finally(() =>
          clearTimeout(timer),
        );
        isSilent ||= state === "silent";
        return state;
      };

      /** Why a sidecar stays, or undefined. `--force` is for one that nobody can tell
       * about. It never takes the sidecar of a session that OpenCode still has: a
       * server that works with it would go on writing into the deleted file. */
      const keptBecause = async (ref: SidecarRef): Promise<string | undefined> => {
        try {
          const states = await Promise.all(sessionIdsOf(ref).map(stateOf));
          if (states.includes("exists")) return STILL_THERE;
          if (states.includes("silent")) return SILENT;
          if (states.includes("unknown"))
            return "OpenCode could not say whether it still has this session";
          return states.includes("not-ours") && !force ? NOT_OURS : undefined;
        } catch (error) {
          return `it could not be checked: ${errorText(error)}`;
        }
      };
      const recent: string[] = [];
      const kept: Array<{ id: string; why: string }> = [];
      let candidates: typeof entries = [];
      for (const entry of entries) {
        const { ref, mtimeMs } = entry;
        const isOld = ageMsOf(mtimeMs) >= days * 86_400_000;
        if (sessionId === undefined && !isRecent(mtimeMs) && !isOld) continue;
        // One that is named gets the whole answer, before its age is looked at.
        const why =
          sessionId === undefined && isRecent(mtimeMs) ? undefined : await keptBecause(ref);
        if (why !== undefined) {
          skip(ref.id, why);
          kept.push({ id: ref.id, why });
        } else if (isRecent(mtimeMs)) {
          skip(ref.id, "recency-grace");
          recent.push(ref.id);
        } else candidates.push(entry);
      }
      if (sessionId !== undefined && candidates.length === 0) {
        const minutes = Math.floor(ageMsOf(entries[0]!.mtimeMs) / 60_000);
        const why = kept[0]?.why;
        const command = `--session ${sessionId} --force --apply`;
        await deps.prompt(
          input.sessionID,
          why === undefined
            ? `LCM gc: session ${sessionId} was active ${minutes} minute(s) ago. It may be live in another process. Re-run with ${command} to delete it anyway.`
            : `LCM gc: nothing was deleted. Session ${sessionId}: ${why}.${why === STILL_THERE ? " Delete the session in OpenCode first if you want its sidecar gone." : ""}${why === NOT_OURS ? ` If no other OpenCode uses this folder, re-run with ${command} to delete it.` : ""}`,
        );
        return;
      }

      const keptLines = (): string => {
        if (kept.length === 0) return "";
        const more = kept.length - GC_KEPT_LINES;
        return [
          "\nKept, because it is not known that the session is gone:",
          ...kept.slice(0, GC_KEPT_LINES).map(({ id, why }) => `  ${id}: ${why}`),
          ...(more > 0 ? [`  … and ${more} more`] : []),
          ...(kept.some(({ why }) => why === NOT_OURS)
            ? [
                "A sidecar gets its mark when its session is next used. An old one without a mark stays until you delete it with `--session <id> --force --apply`.",
              ]
            : []),
        ].join("\n");
      };
      // Also when nothing is left to remove: a list is good for one `--apply`. A session that
      // the command names itself needs none.
      const isFromList = apply && sessionId === undefined;
      const taken = isFromList
        ? deps.gcListed.take(candidates.map((one) => ({ path: one.ref.path, one })))
        : undefined;
      if (!apply) deps.gcListed.show(candidates.map(({ ref }) => ref));
      // With the flags of this one, or it would look for others than the ones in the list.
      const flags = ["--session", "--older-than"].flatMap((name) => {
        const value = valueOf(args, name);
        return value === undefined ? [] : [name, value];
      });
      const again = ["/lossless-gc", ...flags, ...(force ? ["--force"] : [])].join(" ");
      if (candidates.length === 0) {
        await deps.prompt(
          input.sessionID,
          `LCM gc: nothing eligible. ${refs.length} other sidecar(s), none older than ${days} day(s) whose session is gone.${recent.length === 0 ? "" : ` ${gcSkippedLine(recent)}`}${keptLines()}`,
        );
        return;
      }
      const young = gcYoungWarning(
        candidates.filter(({ mtimeMs }) => ageMsOf(mtimeMs) < GC_YOUNG_MS).map(({ ref }) => ref.id),
      );
      if (!apply) {
        const lines = candidates.map(
          ({ ref, size, mtimeMs }) =>
            `  ${ref.id}: ${(size / 1024).toFixed(0)} KB, ${(ageMsOf(mtimeMs) / 86_400_000).toFixed(1)} day(s) old`,
        );
        await deps.prompt(
          input.sessionID,
          `LCM gc dry-run: ${candidates.length} sidecar(s) removable:\n${lines.join("\n")}${young === undefined ? "" : `\n${young}`}${recent.length === 0 ? "" : `\n${gcSkippedLine(recent)}`}${keptLines()}\nRun \`${again} --apply\` to export then delete them. Backups are never touched.`,
        );
        return;
      }

      let others = 0;
      if (isFromList) {
        if (taken === undefined) {
          await deps.prompt(
            input.sessionID,
            `LCM gc: nothing was deleted. Run \`${again}\` first and look at its list: \`--apply\` deletes only what stands there.`,
          );
          return;
        }
        candidates = taken.listed.map(({ one }) => one);
        ({ others } = taken);
      }
      // One file for each, because `/lossless-import` reads one session from a file.
      const exportBase = join(deps.sidecars.dir, `lossless-export-gc-${STAMP()}`);
      let removed = 0;
      const failed: string[] = [];
      for (const { ref } of candidates) {
        try {
          // A session can come back while the others are exported.
          const fresh = dbFootprint(ref.path);
          if (fresh === undefined) throw new Error("sidecar unreadable before delete");
          if (isRecent(fresh.modifiedAt)) {
            skip(ref.id, "recency-grace");
            recent.push(ref.id);
            continue;
          }
          const why = await keptBecause(ref);
          if (why !== undefined) {
            skip(ref.id, why);
            kept.push({ id: ref.id, why });
            continue;
          }
          const exportedTo = `${exportBase}-${basename(ref.path, ".sqlite")}.jsonl`;
          exportThenDrop(ref.path, exportedTo);
          removed++;
          deps.record({
            kind: "gc",
            action: "deleted",
            session: ref.id,
            sizeBytes: fresh.sizeBytes,
            exportedTo,
          });
        } catch (error) {
          failed.push(`  ${ref.id}: ${errorText(error)}`);
          deps.record({
            kind: "gc",
            action: "failed",
            session: ref.id,
            error: errorText(error),
          });
        }
      }
      const exported =
        removed === 0
          ? ""
          : ` Each one is exported to ${exportBase}-<session>.jsonl. \`/lossless-import <file>\` in a new session brings back its messages and summaries, but not the longer texts behind the summaries or their file lists.`;
      await deps.prompt(
        input.sessionID,
        `LCM gc: removed ${removed} of ${candidates.length} sidecar(s).${exported}${others === 0 ? "" : ` Not deleted, because \`/lossless-gc\` did not list them before: ${others}.`}${young === undefined ? "" : ` ${young}`}${recent.length === 0 ? "" : ` ${gcSkippedLine(recent)}`}${failed.length === 0 ? "" : `\nNot deleted, because something went wrong:\n${failed.join("\n")}`}${keptLines()}`,
      );
    },
  };
}

const SESSION_STATE_MS = 5_000;
const SILENT = "OpenCode did not answer whether it still has this session";
const STILL_THERE = "OpenCode still has this session";
const NOT_OURS =
  "it does not carry the mark of this OpenCode database, so another one can have the session";

/** The sidecar of a session, or the one that a listing shows under this name. */
function refsOf(refs: readonly SidecarRef[], name: string, path: string): readonly SidecarRef[] {
  const own = refs.filter((ref) => ref.path === path);
  return own.length > 0 ? own : refs.filter((ref) => ref.id === name);
}

/** Never empty: a sidecar of which nobody asks the host would count as left behind. */
function sessionIdsOf(ref: SidecarRef): readonly string[] {
  const ids = sessionIdsIn(ref.path) ?? [];
  return ids.length === 0 ? [ref.id] : ids;
}

export function healCommand(deps: LifecycleDeps): CommandDefinition {
  return {
    name: "lossless-heal",
    description:
      "Repair mechanically truncated summaries from their stored sources; dry-run unless --apply is passed.",
    execute: async (input) => {
      const args = argsOf(input.prompt.text);
      if (args.includes("--max-nodes") && valueOf(args, "--max-nodes") === undefined) {
        await deps.prompt(input.sessionID, "LCM heal: --max-nodes takes a positive whole number.");
        return;
      }
      const rawMaxNodes = valueOf(args, "--max-nodes");
      const maxNodes = rawMaxNodes === undefined ? undefined : Number(rawMaxNodes);
      if (maxNodes !== undefined && (!Number.isInteger(maxNodes) || maxNodes <= 0)) {
        await deps.prompt(input.sessionID, "LCM heal: --max-nodes takes a positive whole number.");
        return;
      }
      const store = currentStore(deps, input.sessionID);
      if (store === undefined) {
        await deps.prompt(input.sessionID, "LCM heal: no stored history for this session yet.");
        return;
      }
      const span = store.entrySpan();
      if (span === undefined) {
        await deps.prompt(input.sessionID, "LCM heal: this session has no stored entries yet.");
        return;
      }
      try {
        const outcome = await deps.heal({
          sessionID: input.sessionID,
          store,
          span,
          dryRun: !args.includes("--apply"),
          ...(maxNodes === undefined ? {} : { maxNodes }),
        });
        const history = await deps.history?.(input.sessionID).catch(() => undefined);
        const { hostCheckpoint, summary } = storedEntries(input.sessionID, history ?? []);
        const isNative = hostCheckpoint && summary === undefined;
        await deps.prompt(input.sessionID, healReport(outcome, isNative));
      } catch (error) {
        await deps.prompt(
          input.sessionID,
          `LCM heal failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

export function dumpCommand(deps: LifecycleDeps): CommandDefinition {
  const redact = makeRedactConfigAdapter(deps.options);
  return {
    name: "lossless-dump",
    description:
      "Print a read-only dump of this session's sidecar. It holds history, sampled summaries and messages, and metrics.",
    execute: async (input) => {
      const args = argsOf(input.prompt.text);
      const includeRemoved = args.includes("--include-removed");
      if (args.includes("--save") && valueOf(args, "--save") === undefined) {
        await deps.prompt(
          input.sessionID,
          "LCM dump --save: name the file to write, e.g. `/lossless-dump --save lossless-dump.txt`.",
        );
        return;
      }
      const save = valueOf(args, "--save");
      const query = args.filter((arg) => !arg.startsWith("--") && arg !== save).join(" ");
      const result = dumpSidecar({
        path: deps.sidecars.pathFor(input.sessionID),
        sessionId: input.sessionID,
        redact,
        ...(includeRemoved ? { includeRemoved: true as const } : {}),
        metricRows: readMetricRows(deps.sidecars.dir).filter(
          (row): row is Record<string, unknown> => isRecord(row),
        ),
        ...(query.length > 0 ? { sampleQuery: query } : {}),
      });
      if (result.status === "skipped") {
        await deps.prompt(
          input.sessionID,
          `LCM dump skipped: ${result.reason} (${result.detail}).`,
        );
        return;
      }
      if (save !== undefined) {
        try {
          const target = resolve(save);
          writeDumpTarget(target, `${result.text}\n`);
          await deps.prompt(
            input.sessionID,
            `LCM dump: wrote ${Buffer.byteLength(result.text, "utf8")} bytes to ${target} (mode 0600).`,
          );
        } catch (error) {
          await deps.prompt(
            input.sessionID,
            `LCM dump failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return;
      }
      await deps.prompt(input.sessionID, result.text);
    },
  };
}

/** `isNative`: the provider has compacted the session. There is no text of it, so Lossless
 * leaves the later compactions alone. */
export function healReport(outcome: HealOutcome, isNative = false): string {
  const instead = isNative
    ? " The provider of your model has compacted this session itself, so Lossless leaves its compactions alone. The model does not get the repaired summaries by itself, but the search tools read them."
    : undefined;
  if (outcome.dryRun) {
    const isNeeded = outcome.counts.candidates > 0;
    return healPreview(outcome, "/lossless-heal --apply") + ((isNeeded && instead) || "");
  }
  const left = leftOutNote(outcome.counts);
  const stop = outcome.stop === "done" ? "" : ` (stopped: ${outcome.stop})`;
  const changed = outcome.counts.changed === 0 ? "" : `, changed ${outcome.counts.changed}`;
  const blockedSource =
    outcome.counts.blockedSource === 0 ? "" : ` (${outcome.counts.blockedSource} source)`;
  return `LCM heal: repaired ${outcome.counts.repaired} clean, improved ${outcome.counts.improved}, failed ${outcome.counts.failed}, blocked ${outcome.counts.blocked}${blockedSource}${changed}, remaining ${outcome.counts.notAttempted}; ${outcome.calls} model call(s)${stop}.${healNext(outcome, instead)}${left}`;
}
