import {
  closeSync,
  type Dirent,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";

import { isEarlierSearch, runQuery } from "./recall-view.ts";
import { hashSessionPath } from "./retention.ts";
import { LcmStore, StaleStoreError, type GrepHit, type RecallFilter } from "./store.ts";
import { hasPieces, isStuckTogether } from "./text-search.ts";

/** How much of a session file is read to get its header. The cap never reads a
 * transcript and still bounds the read. */
const HEADER_CHARS = 8_192;

/** How many past sessions one search looks at, the newest ones. The deadline below
 * is what bounds the work: the indexes of 300 stores of 600 messages take about
 * 0.3 s, and one that reads them from the disk for the first time reaches 100 to 200. */
export const SESSION_SCAN_LIMIT = 300;

/** How many of them, the newest ones, get their text read even when the index had a
 * match somewhere. */
export const SESSION_TEXT_LIMIT = 20;

/** Wall-clock budget for one cross-session search. A scan that runs out returns
 * what it found and says how many sessions it did not reach. */
export const SESSION_SEARCH_DEADLINE_MS = 1_500;

export const SESSION_HITS_LIMIT = 40;

export interface SessionRef {
  hash: string;
  sessionFile: string;
  storePath: string;
  cwd: string;
  sessionId: string;
  /** Header timestamp in ms, or the file's mtime when the header has none. */
  when: number;
}

/** Why a candidate past session could not be searched. Each reason is a count the
 * caller reports, never an error it raises: a store this build cannot read is
 * skipped, not migrated. */
export type SessionSkip = "missing" | "unreadable" | "older-generation";

/** Line 1 of a session file: `{"type":"session","id":...,"timestamp":...,
 * "cwd":...}`. Reading stops at the first newline, so a session with a broken
 * line 2 still lists. */
const HEADER_LINE = Type.Object({
  type: Type.Literal("session"),
  cwd: Type.String(),
  id: Type.String(),
  timestamp: Type.String(),
});

const headerValidator = Compile(HEADER_LINE);

export function readSessionHeader(
  sessionFile: string,
): Omit<Static<typeof HEADER_LINE>, "type"> | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(sessionFile, "r");
    const buffer = Buffer.alloc(HEADER_CHARS);
    const read = readSync(fd, buffer, 0, HEADER_CHARS, 0);
    if (read <= 0) return undefined;
    const chunk = buffer.subarray(0, read).toString("utf8");
    const newline = chunk.indexOf("\n");
    const line = newline === -1 ? chunk : chunk.slice(0, newline);
    const parsed: unknown = JSON.parse(line);
    if (!headerValidator.Check(parsed)) return undefined;
    return { cwd: parsed.cwd, id: parsed.id, timestamp: parsed.timestamp };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** One folder with stores, or several in the order they are looked at. */
export type StoreFolders = string | readonly string[];

export function sessionStorePath(folders: StoreFolders, sessionFile: string): string {
  return storePathOf(folders, hashSessionPath(sessionFile));
}

/** The first folder that holds this store, or the first folder when none does. */
export function storePathOf(folders: StoreFolders, hash: string): string {
  const paths = [folders].flat().map((folder) => join(folder, `${hash}.db`));
  return paths.find((path) => existsSync(path)) ?? paths[0] ?? `${hash}.db`;
}

function timestampOf(iso: string, fallback: number): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export interface SessionListOptions {
  sessionsRoot: string;
  storesDir: StoreFolders;
  cwd?: string;
  /** Only the newest ones. Without it, every session. */
  limit?: number;
  /** How deep to walk. Pi nests one directory per project cwd, so 4 is slack. */
  maxDepth?: number;
  excludeHash?: string;
  /** When to stop reading, for a folder with very many sessions. */
  deadlineAt?: number;
  now?: () => number;
}

export function listSessions(opts: SessionListOptions): SessionRef[] {
  return readSessions(opts).refs;
}

/** The newest sessions, and how many files the time was too short for. */
function readSessions(opts: SessionListOptions): { refs: SessionRef[]; unread: number } {
  const now = opts.now ?? Date.now;
  // Every session is read before the newest are picked: a limit on the walk would
  // keep the first ones a directory happens to list. A header is one small read.
  const files: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > (opts.maxDepth ?? 4)) return;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.name.endsWith(".jsonl")) files.push(path);
    }
  };
  walk(opts.sessionsRoot, 0);
  // Pi begins a name with the time, so what a short time leaves out is old.
  files.sort((a, b) => descending(basename(a), basename(b)));
  const refs: SessionRef[] = [];
  let unread = 0;
  for (const [index, path] of files.entries()) {
    if (opts.deadlineAt !== undefined && now() > opts.deadlineAt) {
      unread = files.length - index;
      break;
    }
    const header = readSessionHeader(path);
    if (!header) continue;
    if (opts.cwd !== undefined && header.cwd !== opts.cwd) continue;
    const hash = hashSessionPath(path);
    if (opts.excludeHash !== undefined && hash === opts.excludeHash) continue;
    const storePath = sessionStorePath(opts.storesDir, path);
    try {
      if (!statSync(storePath).isFile()) continue;
    } catch {
      continue;
    }
    let mtime = 0;
    try {
      mtime = statSync(path).mtimeMs;
    } catch {}
    refs.push({
      hash,
      sessionFile: path,
      storePath,
      cwd: header.cwd,
      sessionId: header.id,
      when: timestampOf(header.timestamp, mtime),
    });
  }
  refs.sort((a, b) => b.when - a.when || descending(a.sessionFile, b.sessionFile));
  return { refs: refs.slice(0, opts.limit), unread };
}

function descending(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
}

/** The generation a store file carries, read without migrating it. `undefined`
 * when the file cannot be read at all. */
export function storeGeneration(storePath: string): number | undefined {
  let store: LcmStore | undefined;
  try {
    store = new LcmStore(storePath, { readOnly: true });
    return store.generation;
  } catch (e) {
    if (e instanceof StaleStoreError) return e.generation;
  } finally {
    store?.close();
  }
  try {
    store = new LcmStore(storePath, { queryOnly: true });
    return store.generation;
  } catch (e) {
    if (e instanceof StaleStoreError) return e.generation;
    return undefined;
  } finally {
    store?.close();
  }
}

export function openSessionStore(
  ref: SessionRef,
): { kind: "opened"; store: LcmStore } | { kind: "skipped"; reason: SessionSkip } {
  try {
    if (!statSync(ref.storePath).isFile()) return { kind: "skipped", reason: "missing" };
  } catch {
    return { kind: "skipped", reason: "missing" };
  }
  try {
    return { kind: "opened", store: new LcmStore(ref.storePath, { readOnly: true }) };
  } catch (e) {
    if (e instanceof StaleStoreError) return { kind: "skipped", reason: "older-generation" };
  }
  try {
    return { kind: "opened", store: new LcmStore(ref.storePath, { queryOnly: true }) };
  } catch (e) {
    if (e instanceof StaleStoreError) return { kind: "skipped", reason: "older-generation" };
    return { kind: "skipped", reason: "unreadable" };
  }
}

export interface SessionHit extends GrepHit {
  /** The index of its session does not have it. */
  inText?: true;
  session: string;
  sessionId: string;
  cwd: string;
  when: number;
}

/** What ended a search over past sessions, and how many it left out. They are the
 * oldest ones. */
export interface SearchStop {
  by: "sessions" | "hits" | "deadline";
  notReached: number;
}

export interface SessionWalk {
  /** Sessions whose index was asked. */
  scanned: number;
  /** Those of them whose text was read to its end as well. */
  readInFull: number;
  /** Those whose text was read only up to the matches that one session may have. */
  readInPart?: number;
  /** Absent when the index of every session was asked. */
  stopped?: SearchStop;
  /** What kept the text of the others from being read. */
  textStopped?: "enough" | "hits" | "deadline";
  /** A search for pieces of the words would read further. Not so for words of one or
   * two letters, whose pieces are words somewhere. */
  hasPieces?: true;
}

/** What one session gave. */
export interface SessionVisit {
  found: number;
  /** Those among them that are only an earlier search. */
  earlierSearches?: number;
  /** The place was searched to its end. */
  isDone: boolean;
  /** It was not, because it has more matches than there was room for. */
  hasMore?: boolean;
  /** The time is over, or another session would say no more. */
  isLast?: boolean;
}

/** Walk the past sessions from the newest on, for Pi and OpenCode alike: first the
 * index of each one, then the text. That is much to read, so it goes on behind the
 * newest ones only if the index found nothing but earlier searches, or if it is likely
 * to miss the word. */
export function walkSessions<Ref>(
  refs: readonly Ref[],
  opts: {
    query: string;
    limit: number;
    perSession: number;
    deadline: number;
    now: () => number;
    /** Sessions that are not in `refs`, because listing them took too long. */
    unread?: number;
    withText: boolean;
    visit: (ref: Ref, look: "index" | "text", room: number) => SessionVisit;
  },
): SessionWalk {
  const within = refs.slice(0, SESSION_SCAN_LIMIT);
  const beyond = refs.length - within.length;
  const left = beyond + (opts.unread ?? 0);
  const places = within.map((ref) => ({ ref, taken: 0 }));
  /** Those whose store can be searched. */
  const readable: typeof places = [];
  let hits = 0;
  let matches = 0;
  const pass = (look: "index" | "text", list: typeof places) => {
    let done = 0;
    let inPart = 0;
    for (const [index, place] of list.entries()) {
      const notReached = list.length - index;
      if (hits >= opts.limit) return { done, inPart, stopped: { by: "hits", notReached } as const };
      if (opts.now() > opts.deadline) {
        return { done, inPart, stopped: { by: "deadline", notReached } as const };
      }
      const room = Math.min(opts.perSession - place.taken, opts.limit - hits);
      if (room <= 0) continue;
      const visit = opts.visit(place.ref, look, room);
      hits += visit.found;
      const real = visit.found - (visit.earlierSearches ?? 0);
      matches += real;
      place.taken += real;
      if (visit.isDone) done++;
      else if (visit.hasMore) inPart++;
      if (visit.isDone && look === "index") readable.push(place);
      if (visit.isLast) return { done, inPart, stopped: { by: "deadline", notReached } as const };
    }
    return { done, inPart };
  };
  const { done: scanned, stopped } = pass("index", places);
  if (stopped !== undefined) {
    const notReached = stopped.notReached + left;
    return {
      scanned,
      readInFull: 0,
      stopped: { by: stopped.by, notReached },
      textStopped: stopped.by,
    };
  }
  const goesOn = matches === 0 || isStuckTogether(opts.query);
  const count = goesOn ? readable.length : Math.min(SESSION_TEXT_LIMIT, readable.length);
  const text = opts.withText ? pass("text", readable.slice(0, count)) : { done: 0, inPart: 0 };
  const isEnough = text.done + text.inPart > 0 && count < readable.length;
  const textStopped = text.stopped?.by ?? (isEnough ? "enough" : undefined);
  return {
    scanned,
    readInFull: text.done,
    ...(text.inPart > 0 ? { readInPart: text.inPart } : {}),
    ...(textStopped === undefined ? {} : { textStopped }),
    ...(textStopped === "enough" && hasPieces(opts.query) ? { hasPieces: true } : {}),
    ...(left === 0
      ? {}
      : { stopped: { by: beyond > 0 ? "sessions" : "deadline", notReached: left } }),
  };
}

/** Said to the model, so that "no match" is never claimed for what was not read. */
export function sessionWalkNotes(walk: SessionWalk): string[] {
  const { scanned, readInFull, readInPart = 0, stopped, textStopped } = walk;
  const read = readInFull + readInPart;
  const notes: string[] = [];
  if (stopped !== undefined) {
    const count = stopped.notReached;
    const left = `${count} older ${count === 1 ? "session was" : "sessions were"} not searched`;
    notes.push(
      {
        sessions: `This covers the newest ${SESSION_SCAN_LIMIT} sessions; ${left}.`,
        hits: `Stopped at the limit of matches; ${left}. Narrow the query to reach them.`,
        deadline: `The time was over; ${left}. The same search again can reach further.`,
      }[stopped.by],
    );
  }
  if (read < scanned) {
    const further = {
      enough: walk.hasPieces
        ? " To read further back, search for a piece of each word that is not a word by itself."
        : "",
      deadline: " The time was over.",
      hits: "",
    };
    notes.push(
      `The text itself was read in ${read} of ${scanned} session(s), from the newest on. The others were searched by index only, which knows whole words.${textStopped === undefined || stopped?.by === "deadline" ? "" : further[textStopped]}`,
    );
  }
  if (readInPart > 0) {
    notes.push(
      `${readInPart} session(s) can have more matches in the text than one session may show here. Narrow the query to reach them.`,
    );
  }
  return notes;
}

export interface SessionSearchResult extends SessionWalk {
  hits: SessionHit[];
  skipped: Record<SessionSkip, number>;
  elapsedMs: number;
}

export function searchSessions(
  refs: readonly SessionRef[],
  query: string,
  opts?: {
    limit?: number;
    deadlineMs?: number;
    perSession?: number;
    /** Sessions that are not in `refs`, because listing them took too long. */
    unread?: number;
    now?: () => number;
    /** The mask of the caller. Without one only the index is searched, since a match
     * in the text itself could tell a part of a secret. */
    redact?: (text: string) => string;
    role?: "user" | "assistant" | "toolResult" | "custom";
    dateStart?: number;
    dateEnd?: number;
    toolName?: string;
    includeRemoved?: boolean;
  },
): SessionSearchResult {
  const now = opts?.now ?? Date.now;
  const started = now();
  const deadline = started + Math.max(1, opts?.deadlineMs ?? SESSION_SEARCH_DEADLINE_MS);
  const limit = Math.max(1, opts?.limit ?? SESSION_HITS_LIMIT);
  const perSession = Math.max(1, opts?.perSession ?? 10);
  const hits: SessionHit[] = [];
  const toolName = opts?.toolName;
  const filters: RecallFilter = {
    ...(opts?.role === undefined ? {} : { role: opts.role }),
    ...(opts?.dateStart === undefined ? {} : { dateStart: opts.dateStart }),
    ...(opts?.dateEnd === undefined ? {} : { dateEnd: opts.dateEnd }),
    ...(opts?.includeRemoved === true ? { includeRemoved: true } : {}),
  };
  const skipped: Record<SessionSkip, number> = {
    missing: 0,
    unreadable: 0,
    "older-generation": 0,
  };
  const redact = opts?.redact;
  const mask = redact ?? ((text: string) => text);
  const search = { query, filter: filters, offset: 0, now, ...(toolName ? { toolName } : {}) };
  const walk = walkSessions(refs, {
    query,
    limit,
    perSession,
    deadline,
    now,
    ...(opts?.unread === undefined ? {} : { unread: opts.unread }),
    withText: redact !== undefined,
    visit(ref, look, room) {
      const opened = openSessionStore(ref);
      if (opened.kind === "skipped") {
        if (look === "index") skipped[opened.reason]++;
        return { found: 0, isDone: false };
      }
      const { store } = opened;
      try {
        const result = runQuery(store, {
          ...search,
          limit: room,
          look,
          redact: mask,
          textDeadlineAt: deadline,
        });
        const found = result === undefined ? [] : [...result.indexed, ...result.inText];
        for (const hit of found) {
          hits.push({
            ...hit,
            ...(look === "text" ? { inText: true } : {}),
            session: ref.hash,
            sessionId: ref.sessionId,
            cwd: ref.cwd,
            when: ref.when,
          });
        }
        const isLate = result?.text?.late === true;
        const hasMore = result?.text?.more === true;
        return {
          found: found.length,
          ...(look === "index"
            ? { earlierSearches: found.filter((hit) => isEarlierSearch(store, hit, mask)).length }
            : {}),
          isDone: look === "index" || (result?.text !== undefined && !isLate && !hasMore),
          hasMore,
          isLast: isLate,
        };
      } catch {
        if (look === "index") skipped.unreadable++;
        return { found: 0, isDone: false };
      } finally {
        store.close();
      }
    },
  });
  return { hits, skipped, ...walk, elapsedMs: now() - started };
}

export const SEARCH_SCOPE_HELP =
  "session (default) searches this session. sessions searches past sessions in this project's working directory. all_sessions searches past sessions in every project. A cross-session hit is a pointer labelled [lcm:session <hash>] that lcm_expand_query({session, entry_id}) reads, so a past session's text is never injected into the context on its own.";

/** Chars of a past session's hit one line carries. A hit is a pointer and a
 * preview, so the rest is what lcm_expand_query is for. */
const SESSION_HIT_CHARS = 400;

/** The cross-session hits as one labelled block, plus what the scan did not read.
 * `redact` is required because this hands a past session's stored text to a
 * model, and that store holds secrets this session's mask has to reach. */
export function formatSessionHits(
  result: SessionSearchResult,
  redact: (text: string) => string,
): string {
  const notes = sessionWalkNotes(result);
  if (result.hits.length === 0) {
    const skipped = skippedNote(result.skipped);
    return [`No matches in ${result.scanned} past session(s)${skipped}.`, ...notes].join(" ");
  }
  const sessions = new Set(result.hits.map((h) => h.session)).size;
  const lines = [
    `Found ${result.hits.length} match(es) across ${sessions} past session(s) (scanned ${result.scanned}${skippedNote(result.skipped)}).`,
  ];
  const firstInText = result.hits.findIndex((hit) => hit.inText);
  for (const [index, hit] of result.hits.entries()) {
    if (index === firstInText) lines.push("In the text itself, also inside longer words:");
    const pointer = hit.coveringSummaryId === undefined ? "" : ` #${hit.coveringSummaryId}`;
    const removed = hit.removed === true ? " [removed]" : "";
    const flat = redact(hit.text).replace(/\s+/g, " ").trim();
    const shown = flat.length <= SESSION_HIT_CHARS ? flat : `${flat.slice(0, SESSION_HIT_CHARS)}…`;
    lines.push(
      `[lcm:session ${hit.session} ${new Date(hit.when).toISOString().slice(0, 10)} ${hit.cwd}] [${hit.entryId}] (${hit.role})${pointer}${removed} ${shown}`,
    );
  }
  lines.push(...notes);
  return lines.join("\n");
}

function skippedNote(skipped: Record<SessionSkip, number>): string {
  const parts = Object.entries(skipped)
    .filter(([, n]) => n > 0)
    .map(([reason, n]) => `${n} ${reason}`);
  return parts.length === 0 ? "" : `, skipped ${parts.join(", ")}`;
}

export function sessionsForScope(opts: {
  scope: "sessions" | "all_sessions";
  sessionsRoot: string;
  storesDir: StoreFolders;
  cwd: string;
  excludeHash?: string;
  limit?: number;
  deadlineAt?: number;
}): { refs: SessionRef[]; unread: number } {
  return readSessions({
    sessionsRoot: opts.sessionsRoot,
    storesDir: opts.storesDir,
    ...(opts.scope === "sessions" ? { cwd: opts.cwd } : {}),
    ...(opts.excludeHash === undefined ? {} : { excludeHash: opts.excludeHash }),
    ...(opts.limit === undefined ? {} : { limit: opts.limit }),
    ...(opts.deadlineAt === undefined ? {} : { deadlineAt: opts.deadlineAt }),
  });
}
