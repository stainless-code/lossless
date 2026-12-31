/** `/lcm`: what is stored of a session, and the files that it is stored in. */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import type { CommandInvocation, CommandResult } from "@deepseek-ai/dsh-commands";
import type { Session } from "@deepseek-ai/dsh-session";
import {
  closeUnused,
  dbFootprint,
  dropSidecarFiles,
  errorText,
  exportTranscript,
  LcmStore,
  listSidecarRefs,
  parseExport,
  readMetricRows,
  RECENT_USE_MS,
  undoneNote,
  writeWholeFile,
} from "lossless-core";

import { expandPath } from "./default-sidecar-dir.ts";
import { type Mirror, OWNER } from "./mirror.ts";
import { sessionIdOf, stemOf } from "./sidecar-name.ts";

export interface CommandDeps {
  readonly dir: string;
  readonly mirror: Mirror;
  /** What has gone wrong since `dsh` started, for one session and for all of them. */
  readonly problems: (sessionId: string) => readonly string[];
  /** The harness's own store of sessions. */
  readonly sessions: () => SessionFiles | undefined;
}

export interface SessionFiles {
  readonly id: string | undefined;
  has(sessionId: string): Promise<boolean>;
}

const USAGE = `/lcm status shows what is stored of this session.
/lcm export [file] writes it to a file, word for word.
/lcm import <file> takes over such a file into a new session.
/lcm gc lists the files of deleted sessions, and /lcm gc --apply deletes them.`;

export function registerCommand(ctx: Context, deps: CommandDeps): void {
  ctx.effect(() =>
    ctx.commands.register({
      name: "lcm",
      description: "Lossless: status, export, import, gc",
      input: { hint: "status | export [file] | import <file> | gc [--apply]" },
      handler: async (invocation) => {
        try {
          return await run(deps, invocation);
        } catch (error) {
          return { kind: "error", text: `It did not work: ${errorText(error)}` };
        }
      },
    }),
  );
}

function run(deps: CommandDeps, { agent, rawInput }: CommandInvocation): Promise<CommandResult> {
  const { session } = agent;
  const [, name = "", rest = ""] = /^\s*(\S*)\s*([\s\S]*?)\s*$/.exec(rawInput) ?? [];
  switch (name) {
    case "":
    case "status":
      return status(deps, session);
    case "export":
      return exportTo(deps, session, rest);
    case "import":
      return importFrom(deps, session, rest);
    case "gc":
      return gc(deps, rest);
    default:
      return Promise.resolve(failed(`There is no /lcm ${name}.\n${USAGE}`));
  }
}

const done = (text: string): CommandResult => ({ kind: "success", text });
const failed = (text: string): CommandResult => ({ kind: "error", text });
const NOTHING = "Nothing is stored of this session yet.";

async function status(deps: CommandDeps, session: Session): Promise<CommandResult> {
  const store = await deps.mirror.readable(session);
  const problems = deps.problems(session.id);
  const lines: string[] = [];
  if (store === undefined) lines.push(NOTHING);
  else {
    const { messages, summaries, dbBytes } = store.stats();
    const path = join(deps.dir, `${stemOf(session.id)}.sqlite`);
    const removed = store.removedMessageCount();
    lines.push(
      `Stored: ${countOf(messages, "message")}${removed === 0 ? "" : ` (${removed} of them left the conversation)`} and ${countOf(summaries, "summary", "summaries")}, ${sizeOf(dbBytes)}.`,
      `File: ${shown(path)}`,
      compactions(deps.dir, session.id),
    );
  }
  lines.push(
    ...(problems.length === 0
      ? ["Problems since dsh started: none."]
      : ["Problems since dsh started:", ...problems.map((text) => `- ${text}`)]),
  );
  return done(lines.join("\n"));
}

function compactions(dir: string, sessionId: string): string {
  const rows = (readMetricRows(dir) as Array<Record<string, unknown>>).filter(
    (row) => row["kind"] === "checkpoint" && row["session"] === sessionId,
  );
  const ours = rows.filter((row) => row["action"] === "lossless").length;
  const theirs = rows.filter((row) => row["action"] === "harness");
  if (rows.length === 0) return "Compactions: none yet.";
  const last = theirs.at(-1);
  const why = last === undefined ? "" : `, the last time because: ${whyOf(last)}`;
  return `Compactions: ${ours} with these summaries, ${theirs.length} summarized by the harness${why}.`;
}

/** The reasons of `checkpoint.ts` and `span.ts`, for people. */
const WHY: Readonly<Record<string, string>> = {
  small: "there was too little to be worth it",
  "too-much": "too much was not summarized yet",
  "too-long": "the summaries were too long together",
  resting: "the summarizer did not answer not long ago",
  "not-covered": "the summarizer did not finish",
  "not-smaller": "the summaries would have saved too little",
  "not-stored": "the messages were not stored",
  aborted: "it was cancelled",
};

function whyOf({ reason, error }: Record<string, unknown>): string {
  const name = String(reason);
  return WHY[name] ?? (typeof error === "string" ? error : name);
}

async function exportTo(
  { dir, mirror }: CommandDeps,
  session: Session,
  file: string,
): Promise<CommandResult> {
  const store = await mirror.readable(session);
  if (store === undefined) return failed(NOTHING);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target =
    file === "" ? join(dir, `export-${stemOf(session.id)}-${stamp}.jsonl`) : pathOf(session, file);
  const all = exportTranscript(store);
  writeWholeFile(target, `${all.toJSONL()}\n`);
  return done(
    `${countOf(all.messages.length, "message")} and ${countOf(all.summaries.length, "summary", "summaries")} written to ${shown(target)}. Nothing in it is masked, so look at it before you share it.`,
  );
}

async function importFrom(
  { mirror }: CommandDeps,
  session: Session,
  file: string,
): Promise<CommandResult> {
  if (file === "") return failed("Name a file that /lcm export has written: /lcm import <file>");
  const parsed = parseExport(await readFile(pathOf(session, file), "utf8"));
  if ("error" in parsed) return failed(`Nothing was imported: ${parsed.error}.`);
  const result = await mirror.import(session, parsed.rows);
  if (result === undefined) {
    return failed("Nothing was imported: this session cannot be stored now. See /lcm status.");
  }
  if (result.refused !== undefined) return failed(`Nothing was imported: ${result.refused}.`);
  const { messagesInserted, messagesSkipped, summariesInserted } = result;
  const skipped = messagesSkipped === 0 ? "" : ` ${messagesSkipped} were here already.`;
  return done(
    `${countOf(messagesInserted, "message")} and ${countOf(summariesInserted, "summary", "summaries")} imported.${skipped} The agent can search and read them. They are not part of the conversation.${undoneNote(result)}`,
  );
}

/** The harness says when a session is deleted, and its sidecar goes then. This is for
 * those that were deleted while the plugin was not there. */
async function gc({ dir, mirror, sessions }: CommandDeps, rest: string): Promise<CommandResult> {
  if (rest !== "" && rest !== "--apply") return failed(`/lcm gc takes only --apply.`);
  const files = sessions();
  if (files?.id === undefined) {
    return failed("The harness does not say which sessions it has, so nothing can be deleted.");
  }
  const gone: Array<{ id: string; path: string; size: number }> = [];
  const kept = new Map<string, number>();
  for (const { id: stem, path } of listSidecarRefs(dir)) {
    const id = sessionIdOf(stem);
    if (id !== undefined && mirror.has(id)) continue;
    const why = await keptBecause(files, id, path);
    if (why === undefined && id !== undefined) {
      gone.push({ id, path, size: dbFootprint(path)?.sizeBytes ?? 0 });
    } else if (why !== undefined) kept.set(why, (kept.get(why) ?? 0) + 1);
  }
  const others = [...kept].map(
    ([why, count]) => `Kept: ${countOf(count, "file")}, because ${why}.`,
  );
  if (gone.length === 0) return done(["Nothing to delete.", ...others].join("\n"));
  if (rest === "") {
    const list = gone.slice(0, 20).map(({ id, size }) => `- ${id}, ${sizeOf(size)}`);
    const more = gone.length > 20 ? [`- and ${gone.length - 20} more`] : [];
    const all = `${countOf(gone.length, "file")} of deleted sessions, ${sizeOf(sumOf(gone))}:`;
    return done(
      [all, ...list, ...more, ...others, "/lcm gc --apply deletes them for good."].join("\n"),
    );
  }
  const deleted: typeof gone = [];
  const problems: string[] = [];
  for (const one of gone) {
    try {
      // It can have come back while the others were looked at.
      const why = mirror.has(one.id) ? "it is open" : await keptBecause(files, one.id, one.path);
      if (why !== undefined) problems.push(`- ${one.id}: ${why}`);
      else {
        dropSidecarFiles(one.path);
        deleted.push(one);
      }
    } catch (error) {
      problems.push(`- ${one.id}: ${errorText(error)}`);
    }
  }
  return done(
    [
      `${countOf(deleted.length, "file")} deleted, ${sizeOf(sumOf(deleted))}.`,
      ...(problems.length === 0 ? [] : ["Not deleted:", ...problems]),
      ...others,
    ].join("\n"),
  );
}

/** Why a sidecar stays. Only one goes whose session this very store of the harness had,
 * and does not have any more. */
async function keptBecause(
  files: SessionFiles,
  sessionId: string | undefined,
  path: string,
): Promise<string | undefined> {
  if (sessionId === undefined) return "the name does not say which session it is from";
  const lastUse = dbFootprint(path)?.modifiedAt;
  if (lastUse === undefined) return "it cannot be read";
  try {
    if (await files.has(sessionId)) return "the session still exists";
  } catch {
    return "the harness could not say whether the session exists";
  }
  if (ownerOf(path) !== files.id) return "another home folder of dsh had the session";
  // Another dsh can have a session open that it has not written yet.
  if (Date.now() - lastUse < RECENT_USE_MS) return "it was used in the last 24 hours";
  return undefined;
}

function ownerOf(path: string): string | undefined {
  let store: LcmStore | undefined;
  try {
    store = new LcmStore(path, { queryOnly: true });
    return store.note(OWNER);
  } catch {
    return undefined;
  } finally {
    if (store !== undefined) closeUnused(path, store);
  }
}

function sumOf(files: ReadonlyArray<{ size: number }>): number {
  return files.reduce((sum, { size }) => sum + size, 0);
}

function pathOf(session: Session, file: string): string {
  // A name alone is meant for the folder that the session works in.
  return file.startsWith("~") ? expandPath(file) : resolve(session.header.cwd ?? homedir(), file);
}

function shown(path: string): string {
  const home = `${homedir()}/`;
  return path.startsWith(home) ? `~/${path.slice(home.length)}` : path;
}

function countOf(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function sizeOf(bytes: number): string {
  return bytes < 1_000_000
    ? `${Math.ceil(bytes / 1_000)} KB`
    : `${(bytes / 1_000_000).toFixed(1)} MB`;
}
