/** Cross-session recall over the sidecar directory. OpenCode keeps one global
 * sidecar directory, so the host is asked which project each session belongs to. A hit is a labelled pointer, never text folded into the
 * caller's history, and the past store is opened with `queryOnly` so a scan can
 * never rewrite a session it is only reading.
 *
 * The scan is capped three ways, because an unbounded directory read inside a
 * tool call is a latency bug: by sessions, hits and time, with the numbers Pi
 * uses. The answer names what stopped it and how many sessions it left out. */

import {
  LcmStore,
  grepView,
  sessionWalkNotes,
  SESSION_HITS_LIMIT,
  SESSION_SEARCH_DEADLINE_MS,
  walkSessions,
  type SessionWalk,
} from "lossless-core";

import type { SidecarRef } from "./sidecars.ts";

/** Hits one past session may contribute. A single chatty store must not fill
 * the whole page while newer stores go unread. */
export const CROSS_SESSION_PER_STORE_HITS = 10;

/** The sidecars past sessions are read from. `list` excludes the calling
 * session, so no scope can reach the store a normal grep already searched. */
export interface PastSessions {
  list(excludeSessionId: string | undefined): readonly SidecarRef[];
  /** The project of a session. Undefined when the host cannot tell, as for a deleted
   * one. */
  projectOf?(sessionId: string): Promise<SessionProject | undefined>;
}

export interface SessionProject {
  readonly id?: string;
  readonly directory?: string;
}

/** The past sessions of one project. */
export interface ProjectSessions {
  readonly refs: readonly SidecarRef[];
  /** Sessions whose project the host does not tell. They are left out. */
  readonly unknown: number;
}

/** How long the host may take to tell the projects. For 300 sessions it takes 0.04 s. */
const PROJECT_MS = 1_000;

/** The past sessions in the project of the calling one, so that the text of one project
 * does not come up in another. Undefined when the calling one has no known project. */
export async function sessionsOfProject(
  past: PastSessions,
  callingSessionId: string,
  waitMs = PROJECT_MS,
): Promise<ProjectSessions | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
  });
  const projectOf = async (id: string): Promise<SessionProject | undefined> => {
    try {
      return await Promise.race([past.projectOf?.(id), late]);
    } catch {
      return undefined;
    }
  };
  try {
    const own = await projectOf(callingSessionId);
    if (own?.id === undefined && own?.directory === undefined) return undefined;
    const refs: SidecarRef[] = [];
    let unknown = 0;
    await Promise.all(
      past.list(callingSessionId).map(async (ref) => ({ ref, project: await projectOf(ref.id) })),
    ).then((all) => {
      for (const { ref, project } of all) {
        if (project?.id === undefined && project?.directory === undefined) unknown++;
        else if (isSame(own, project)) refs.push(ref);
      }
    });
    return { refs, unknown };
  } finally {
    clearTimeout(timer);
  }
}

function isSame(a: SessionProject, b: SessionProject): boolean {
  return (
    (a.id !== undefined && a.id === b.id) ||
    (a.directory !== undefined && a.directory === b.directory)
  );
}

export interface PastSearchDeps {
  readonly past: PastSessions;
  readonly redact: (text: string) => string;
  /** Injected clock, so the deadline is testable. */
  readonly now?: () => number;
}

export interface PastSearchResult extends SessionWalk {
  readonly text: string;
  readonly hits: number;
  readonly skipped: number;
  readonly sessions: number;
  readonly elapsedMs: number;
}

/** Search every past sidecar for `query` and format the labelled hits. A store
 * that cannot be opened is counted and skipped: an older generation or a file
 * in use is not an error the caller can act on mid-turn. */
export function searchPastSessions(
  deps: PastSearchDeps,
  callingSessionId: string | undefined,
  query: string,
  opts: {
    limit?: number;
    now?: () => number;
    role?: "user" | "assistant" | "toolResult" | "custom";
    dateStart?: number;
    dateEnd?: number;
    toolName?: string;
    /** Only these. Every past session by default. */
    project?: ProjectSessions;
    includeRemoved?: boolean;
  } = {},
): PastSearchResult {
  const now = opts.now ?? deps.now ?? Date.now;
  const started = now();
  const deadline = started + SESSION_SEARCH_DEADLINE_MS;
  const lines: string[] = [];
  const sessions = new Set<string>();
  let skipped = 0;
  /** Why the query itself is refused. Every store would say the same. */
  let refused: string | undefined;
  let firstInText: number | undefined;

  const walk = walkSessions(opts.project?.refs ?? deps.past.list(callingSessionId), {
    query,
    limit: clampLimit(opts.limit, SESSION_HITS_LIMIT),
    perSession: CROSS_SESSION_PER_STORE_HITS,
    deadline,
    now,
    withText: true,
    visit(ref, look, room) {
      let store: LcmStore | undefined;
      try {
        store = new LcmStore(ref.path, { queryOnly: true });
        const view = grepView(store, deps.redact, {
          query,
          limit: room,
          ...(opts.role === undefined ? {} : { role: opts.role }),
          ...(opts.dateStart === undefined ? {} : { dateStart: opts.dateStart }),
          ...(opts.dateEnd === undefined ? {} : { dateEnd: opts.dateEnd }),
          ...(opts.toolName === undefined ? {} : { toolName: opts.toolName }),
          ...(opts.includeRemoved === true ? { includeRemoved: true } : {}),
          now,
          look,
          textDeadlineAt: deadline,
          expandTool: "lcm_expand",
        });
        if (!view.ok) {
          refused = view.text;
          return { found: 0, isDone: false, isLast: true };
        }
        const found = view.text.split("\n").filter((line) => line.startsWith("["));
        if (found.length > 0) {
          if (look === "text") firstInText ??= lines.length;
          sessions.add(ref.id);
        }
        for (const line of found) lines.push(`[lcm:session ${ref.id}] ${line}`);
        const isLate = view.details.late === true;
        const hasMore = view.details.hasMore === true;
        return {
          found: found.length,
          earlierSearches: Number(view.details.earlierSearches ?? 0),
          isDone: look === "index" || (view.details.textRows !== undefined && !isLate && !hasMore),
          hasMore,
          isLast: isLate,
        };
      } catch {
        if (look === "index") skipped++;
        return { found: 0, isDone: false };
      } finally {
        store?.close();
      }
    },
  });
  const hits = lines.length;
  const { scanned } = walk;
  const elapsedMs = now() - started;
  const state = { hits, skipped, sessions: sessions.size, elapsedMs, ...walk };
  if (refused !== undefined) return { ...state, text: refused, stopped: undefined };
  if (firstInText !== undefined) {
    lines.splice(firstInText, 0, "In the text itself, also inside longer words:");
  }
  const body =
    hits === 0
      ? [`No matches in ${scanned} past session(s)${skippedNote(skipped)}.`]
      : [
          `Found ${hits} match(es) across ${sessions.size} past session(s) (scanned ${scanned}${skippedNote(skipped)}).`,
          ...lines,
          "Read a hit with lcm_expand({session, entry_id}); the text it returns is that past session's history, never this one's.",
        ];
  const unknown = opts.project?.unknown ?? 0;
  const notes = sessionWalkNotes(walk);
  if (unknown > 0) {
    notes.push(
      `${unknown} ${unknown === 1 ? "session" : "sessions"} of an unknown project ${unknown === 1 ? "was" : "were"} not searched; scope all_sessions includes them.`,
    );
  }
  return { text: [...body, ...notes].join("\n"), ...state };
}

function skippedNote(skipped: number): string {
  return skipped === 0 ? "" : `, skipped ${skipped} unreadable`;
}

/** The past sidecar a caller named, or why it cannot be read. The id is looked
 * up in the listing rather than joined into a path, so a hostile id cannot
 * escape the sidecar directory. */
export function openPastSession(
  past: PastSessions,
  callingSessionId: string | undefined,
  sessionId: string,
): { kind: "opened"; ref: SidecarRef; store: LcmStore } | { kind: "missing" | "unreadable" } {
  const ref = past.list(callingSessionId).find((candidate) => candidate.id === sessionId);
  if (ref === undefined) return { kind: "missing" };
  try {
    return { kind: "opened", ref, store: new LcmStore(ref.path, { queryOnly: true }) };
  } catch {
    return { kind: "unreadable" };
  }
}

function clampLimit(raw: number | undefined, max: number): number {
  const value = raw !== undefined && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : max;
  return Math.min(max, Math.max(1, value));
}
