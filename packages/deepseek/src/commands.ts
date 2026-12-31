/** `/lcm`: what is stored of a session, and the files that it is stored in. */

import { constants } from "node:buffer";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import type { CommandInvocation, CommandResult } from "@deepseek-ai/dsh-commands";
import type { Session } from "@deepseek-ai/dsh-session";
import {
  closeUnused,
  dbFootprint,
  errorText,
  exportThenDrop,
  exportTranscript,
  LcmStore,
  listSidecarRefs,
  parseExport,
  readMetricRows,
  type StoreFate,
  undoneNote,
  UnreadablePlace,
  USED_RECENTLY,
  writeWholeFile,
} from "lossless-core";

import { expandPath } from "./default-sidecar-dir.ts";
import { fateOfSession, sessionNotedIn } from "./log-place.ts";
import type { Mirror, SessionFiles } from "./mirror.ts";
import { stemOf } from "./sidecar-name.ts";

export interface CommandDeps {
  readonly dir: string;
  readonly mirror: Mirror;
  /** What has gone wrong since `dsh` started, for one session and for all of them. */
  readonly problems: (sessionId: string) => readonly string[];
  /** The harness's own store of sessions. */
  readonly sessions: () => SessionFiles | undefined;
}

const USAGE = `/lcm status shows what is stored of this session.
/lcm export [file] writes it to a file, word for word.
/lcm import <file> takes over such a file into a new session.
/lcm gc lists the files of deleted sessions, and /lcm gc --apply deletes them.`;

export function registerCommand(ctx: Context, deps: CommandDeps): void {
  /** What the last `/lcm gc` has shown. */
  const listed = new Set<string>();
  ctx.effect(() =>
    ctx.commands.register({
      name: "lcm",
      description: "Lossless: status, export, import, gc",
      input: { hint: "status | export [file] | import <file> | gc [--apply]" },
      handler: async (invocation) => {
        try {
          return await run(deps, listed, invocation);
        } catch (error) {
          return { kind: "error", text: `It did not work: ${errorText(error)}` };
        }
      },
    }),
  );
}

function run(
  deps: CommandDeps,
  listed: Set<string>,
  { agent, rawInput }: CommandInvocation,
): Promise<CommandResult> {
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
      return gc(deps, listed, rest);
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
  const stamp = stampOf(new Date());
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
  const path = pathOf(session, file);
  const { size } = await stat(path);
  // It is read as one text, and Node has none that is longer.
  if (size > constants.MAX_STRING_LENGTH) {
    return failed(
      `Nothing was imported: the file has ${sizeOf(size)}, and at most ${sizeOf(constants.MAX_STRING_LENGTH)} can be read.`,
    );
  }
  const parsed = parseExport(await readFile(path, "utf8"));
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
async function gc(deps: CommandDeps, listed: Set<string>, rest: string): Promise<CommandResult> {
  if (rest !== "" && rest !== "--apply") return failed(`/lcm gc takes only --apply.`);
  const files = deps.sessions();
  if (files === undefined) {
    return failed("The harness does not say which sessions it has, so nothing can be deleted.");
  }
  const gone: Array<{ id: string; path: string; size: number }> = [];
  const kept = new Map<string, string[]>();
  for (const { id: stem, path } of listSidecarRefs(deps.dir)) {
    const fate = await fateOf(deps.mirror, files, stem, path);
    if (fate.why === undefined) {
      gone.push({ id: fate.id, path, size: dbFootprint(path)?.sizeBytes ?? 0 });
    } else kept.set(fate.why, [...(kept.get(fate.why) ?? []), stem]);
  }
  const others = [...kept].map(
    ([why, stems]) =>
      `Kept: ${countOf(stems.length, "file")}, because ${why}${NEEDED.has(why) ? "" : `: ${stems.join(", ")}`}.`,
  );
  if ([...kept.keys()].some((why) => !NEEDED.has(why))) {
    others.push(
      `Those named here can stay for good, also when their session was deleted. If you do not need one, end dsh and delete <name>.sqlite in ${shown(deps.dir)} yourself, with its -wal and -shm if they are there. Not if its folder is only away, for example on a drive that is not connected: then the summaries would be lost.`,
    );
  }
  if (rest === "") {
    listed.clear();
    if (gone.length === 0) return done(["Nothing to delete.", ...others].join("\n"));
    for (const { path } of gone) listed.add(path);
    const list = gone.map(({ id, size }) => `- ${id}, ${sizeOf(size)}`);
    const all = `${countOf(gone.length, "file")} of deleted sessions, ${sizeOf(sumOf(gone))}:`;
    return done(
      [
        all,
        ...list,
        ...others,
        "/lcm gc --apply writes each one to a file with its messages and summaries, and then deletes it.",
      ].join("\n"),
    );
  }
  // What nobody has seen in the list is not deleted.
  if (listed.size === 0) {
    return failed("Nothing was deleted. Look first at what /lcm gc lists, and then apply it.");
  }
  // One file for each, because `/lcm import` reads one session from a file.
  const exportBase = join(deps.dir, `export-gc-${stampOf(new Date())}`);
  const deleted: typeof gone = [];
  const problems: string[] = [];
  const fresh = gone.filter(({ path }) => !listed.has(path));
  for (const one of gone) {
    if (!listed.has(one.path)) continue;
    try {
      // It can have come back while the others were looked at.
      const { why } = await fateOf(deps.mirror, files, stemOf(one.id), one.path);
      if (why !== undefined) problems.push(`- ${one.id}: ${why}`);
      else {
        exportThenDrop(one.path, `${exportBase}-${stemOf(one.id)}.jsonl`);
        deleted.push(one);
      }
    } catch (error) {
      problems.push(`- ${one.id}: ${errorText(error)}`);
    }
  }
  listed.clear();
  return done(
    [
      `${countOf(deleted.length, "file")} deleted, ${sizeOf(sumOf(deleted))}.`,
      ...(deleted.length === 0
        ? []
        : [
            `Before that, each one was written to ${shown(exportBase)}-<session>.jsonl, not masked. /lcm import <file> brings its messages and summaries back into a new session. Delete these files too if nothing should be left.`,
          ]),
      ...(problems.length === 0 ? [] : ["Not deleted:", ...problems]),
      ...(fresh.length === 0
        ? []
        : [`Not deleted: ${countOf(fresh.length, "file")} that /lcm gc did not list before.`]),
      ...others,
    ].join("\n"),
  );
}

type Fate = { readonly id: string; readonly why?: undefined } | { readonly why: string };

const EXISTS = "the session still exists";
const IS_OPEN = "the session is open";
/** Nobody has to do anything about these. */
const NEEDED: ReadonlySet<string> = new Set([EXISTS, IS_OPEN, USED_RECENTLY]);

/** Whether a sidecar may go, and otherwise why it stays. */
async function fateOf(
  mirror: Mirror,
  files: SessionFiles,
  stem: string,
  path: string,
): Promise<Fate> {
  // Before the look into it, which can leave files with a time of now.
  const lastUse = dbFootprint(path)?.modifiedAt;
  if (lastUse === undefined) return { why: UNREADABLE };
  const { id, fate } = lookInto(path, Date.now() - lastUse);
  // A copy that somebody made of a sidecar has a name of its own.
  if (id === undefined || stemOf(id) !== stem) {
    return { why: fate.kind === "kept" && id === undefined ? fate.why : "it is a copy" };
  }
  if (mirror.has(id)) return { why: IS_OPEN };
  try {
    if (await files.has(id)) return { why: EXISTS };
  } catch {
    return { why: "the harness could not say whether the session exists" };
  }
  if (fate.kind === "removable") return { id };
  return { why: fate.kind === "kept" ? fate.why : EXISTS };
}

const UNREADABLE = "it cannot be read";

function lookInto(path: string, age: number): { id: string | undefined; fate: StoreFate } {
  let store: LcmStore | undefined;
  let id: string | undefined;
  try {
    store = new LcmStore(path, { queryOnly: true });
    id = sessionNotedIn(store);
    return { id, fate: fateOfSession(store, age) };
  } catch (error) {
    const why = error instanceof UnreadablePlace ? error.message : UNREADABLE;
    return { id, fate: { kind: "kept", why } };
  } finally {
    if (store !== undefined) closeUnused(path, store);
  }
}

function stampOf(time: Date): string {
  return time.toISOString().replace(/[:.]/g, "-");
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
