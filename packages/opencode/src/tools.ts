import {
  errorText,
  DEFAULT_RETRIEVAL_TOKENS,
  expandQueryOutcome,
  MAX_RETRIEVAL_TOKENS,
  MIN_RETRIEVAL_TOKENS,
  NO_STORE,
  RECALL_SCOPES,
  describeAnswer as coreDescribeAnswer,
  expandAnswer as coreExpandAnswer,
  grepAnswer as coreGrepAnswer,
  type RecallToolDeps as CoreRecallDeps,
} from "lossless-core";

import {
  openPastSession,
  type PastSessions,
  type ProjectSessions,
  searchPastSessions,
  sessionsOfProject,
} from "./cross-session.ts";
import type { ToolEditor, ToolExecuteContext } from "./host.ts";
import type { Reader } from "./reader.ts";

export interface RecallDeps {
  /** Sidecar by calling session. Undefined answers the no-history text, so a
   * call outside any known session fails explained rather than empty. */
  readonly store: (sessionId: string | undefined) => ReturnType<CoreRecallDeps["storeFor"]>;
  readonly redact: (text: string) => string;
  /** Diagnostic sink. Optional so a unit test can observe recall without a
   * metrics file; production passes `appendMetricRow`. */
  readonly record?: (row: Record<string, unknown>) => void;
  /** The sidecars a cross-session scope scans. Absent answers explained. */
  readonly pastSessions?: PastSessions;
  /** What the scope `sessions` reads. Without it that scope reads nothing. */
  readonly project?: ProjectSessions;
  /** The session whose sidecar this call reads. A reader child maps to its
   * parent, so its rows and its exclusion name the parent, not the child. */
  readonly sessionOf?: (sessionId: string) => string;
  /** True for a reader child. The reader is session-scoped, so its tools
   * refuse every past-session scope. */
  readonly isReader?: (sessionId: string) => boolean;
}

export { NO_STORE };

const UNKNOWN_PROJECT =
  "LCM: OpenCode does not tell the project of this session, so no past session was searched. The scope all_sessions searches those of every project.";

/** Register the three recall tools on the host tool registry. The
 * descriptions match the loop tools core hands the reader, so both present
 * the same tools. */
export function registerRecallTools(editor: ToolEditor, deps: RecallDeps): void {
  editor.add({
    name: "lcm_grep",
    options: { codemode: false },
    description:
      "Full-text search over the stored session history, the best match first. Each hit names the summary (#N) that covers it, which lcm_expand reads. `scope` widens the search: session (default) reads this session, sessions reads the past sessions of this project, and all_sessions those of every project. A past-session hit is a labelled pointer, [lcm:session <id>], and lcm_expand({session, entry_id}) reads it. Messages that were undone are left out unless include_removed is set.",
    input: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "FTS5 query: quoted phrases, AND/OR, prefix*",
        },
        limit: { type: "integer", description: "Hits to return" },
        include_removed: {
          type: "boolean",
          description: "Also return messages that were undone, marked [removed]",
        },
        role: {
          type: "string",
          enum: ["user", "assistant", "toolResult", "custom"],
          description: "Keep only rows stored with this role",
        },
        date_start: { type: "number", description: "Keep only rows at or after this timestamp" },
        date_end: { type: "number", description: "Keep only rows at or before this timestamp" },
        tool_name: {
          type: "string",
          description: "Keep only tool-result rows for this tool. It matches [tool:Name] markers.",
        },
        scope: {
          type: "string",
          enum: [...RECALL_SCOPES],
          description:
            "session (default) is this session, sessions the past ones of this project, all_sessions those of every project.",
        },
      },
      required: ["query"],
    },
    execute: async (input, context) => ({ content: await searchAnswer(deps, context, input) }),
  });
  editor.add({
    name: "lcm_describe",
    options: { codemode: false },
    description:
      "Inspect a summary without expanding it: kind, depth, own and source token costs, children with their costs, parents, and full text. This reads the calling session only; a past-session summary is reached by expanding its entry through lcm_expand({session, entry_id}).",
    input: {
      type: "object",
      properties: {
        id: {
          type: "integer",
          description: "Summary id, the N in [lcm:summary #N ...]",
        },
      },
      required: ["id"],
    },
    execute: (input, context) => Promise.resolve({ content: describeAnswer(deps, context, input) }),
  });
  editor.add({
    name: "lcm_expand",
    options: { codemode: false },
    description:
      "Read the original messages a summary covers, or one named entry. Without entry_id, list `limit` messages from message index `offset`, or centered on `anchor` when it names an entry id. With entry_id, read that one message from `char_offset` for up to `max_chars` characters; continue from the char_offset the result reports. A listing holds about 30,000 characters and says how to go on. `id` is the summary to list, or to check that the entry is covered; omit it to read an entry that no summary covers yet. Pass `session` with the id from an [lcm:session <id>] hit to read that past session's sidecar; the text is labelled as a past session's history and the read is read-only.",
    input: {
      type: "object",
      properties: {
        id: { type: "integer", description: "Summary id, the N in [lcm:summary #N ...]" },
        entry_id: { type: "string", description: "Read this one message by entry id" },
        anchor: {
          type: "string",
          description: "Center the listing window on this entry id (with id, without entry_id)",
        },
        session: {
          type: "string",
          description:
            "The past session id from an [lcm:session <id>] hit. Its sidecar is read read-only and the text is labelled as a past session's history.",
        },
        offset: { type: "integer", description: "Message index to start listing from" },
        limit: { type: "integer", description: "Messages to list" },
        char_offset: { type: "integer", description: "Character offset inside entry_id" },
        max_chars: { type: "integer", description: "Characters to read from entry_id" },
      },
    },
    execute: (input, context) => Promise.resolve({ content: expandAnswer(deps, context, input) }),
  });
}

/** Register the fourth tool, the one that needs a child session. It is mounted
 * only with `assembly` on: the parent's context never receives the originals,
 * only the child's answer. The reader itself denies the tool in the child, so
 * an expand query cannot recurse. */
export function registerExpandQueryTool(
  editor: ToolEditor,
  reader: Reader,
  deps: Pick<RecallDeps, "record" | "sessionOf"> = {},
): void {
  editor.add({
    name: "lcm_expand_query",
    options: { codemode: false },
    description:
      "Recover content from compacted history and answer a question about it. Use it whenever lcm_grep or a summary in context points at what you need but you do not have its text. Pass summary_id to read one summary's originals, or entry_id to read one stored message; without either it searches. A bounded reader expands the stored originals and returns findings only, so the raw transcript never enters this context. Ask for verbatim quotes in `prompt` when the exact words matter. This reader is session-scoped: it reads the calling session's history, not a past session's.",
    input: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "FTS5 query: quoted phrases, AND/OR, prefix*",
        },
        prompt: {
          type: "string",
          description:
            "What to find out, and the form the answer should take (ask for a verbatim quote when the exact words matter)",
        },
        summary_id: {
          type: "integer",
          description: "Read this summary's originals: the N from an [lcm:summary #N ...] header",
        },
        entry_id: {
          type: "string",
          description: "Read this one stored message: the entry id a grep hit names",
        },
        char_offset: {
          type: "integer",
          minimum: 0,
          description: "Where in the message named by entry_id to begin, in characters",
        },
        max_tokens: {
          type: "integer",
          minimum: MIN_RETRIEVAL_TOKENS,
          maximum: MAX_RETRIEVAL_TOKENS,
          description: `Retrieved content budget in estimated tokens (default ${DEFAULT_RETRIEVAL_TOKENS})`,
        },
      },
      required: ["query", "prompt"],
    },
    execute: async (input, context) => {
      const started = Date.now();
      const args = asRecord(input);
      const session = sessionFor(deps, context);
      let content: string;
      try {
        content = await reader.expand(context.sessionID, input);
      } catch (error) {
        recordRecall(deps, session, {
          tool: "lcm_expand_query",
          outcome: "error",
          queryChars: typeof args.query === "string" ? args.query.length : 0,
          durationMs: Date.now() - started,
          error: errorText(error),
        });
        throw error;
      }
      recordRecall(deps, session, {
        tool: "lcm_expand_query",
        outcome: expandQueryOutcome(content),
        queryChars: typeof args.query === "string" ? args.query.length : 0,
        durationMs: Date.now() - started,
        ...(typeof args.summary_id === "number" ? { summaryId: args.summary_id } : {}),
        ...(typeof args.entry_id === "string" ? { entryId: args.entry_id } : {}),
      });
      return { content };
    },
  });
}

/** `grepAnswer`, after the host has told which past sessions belong to this project. */
export async function searchAnswer(
  deps: RecallDeps,
  context: ToolExecuteContext,
  input: unknown,
): Promise<string> {
  const past = deps.pastSessions;
  if (asRecord(input).scope !== "sessions" || past === undefined) {
    return grepAnswer(deps, context, input);
  }
  const project = await sessionsOfProject(past, sessionFor(deps, context));
  return grepAnswer(project === undefined ? deps : { ...deps, project }, context, input);
}

export function grepAnswer(deps: RecallDeps, context: ToolExecuteContext, input: unknown): string {
  return coreGrepAnswer(toCoreDeps(deps), context.sessionID, input);
}

export function describeAnswer(
  deps: RecallDeps,
  context: ToolExecuteContext,
  input: unknown,
): string {
  return coreDescribeAnswer(toCoreDeps(deps), context.sessionID, input);
}

export function expandAnswer(
  deps: RecallDeps,
  context: ToolExecuteContext,
  input: unknown,
): string {
  return coreExpandAnswer(toCoreDeps(deps), context.sessionID, input);
}

function toCoreDeps(deps: RecallDeps): CoreRecallDeps {
  if (!deps.pastSessions) {
    return {
      storeFor: (sessionId) => deps.store(sessionId),
      redact: deps.redact,
      record: deps.record,
      sessionOf: deps.sessionOf,
      isReader: deps.isReader,
    };
  }
  const past = deps.pastSessions;
  return {
    storeFor: (sessionId) => deps.store(sessionId),
    redact: deps.redact,
    record: deps.record,
    sessionOf: deps.sessionOf,
    isReader: deps.isReader,
    searchPast: (session, query, scope, limit, filters) => {
      const { project } = deps;
      if (scope === "sessions" && project === undefined) {
        return { text: UNKNOWN_PROJECT, hits: 0, scanned: 0, skipped: 0 };
      }
      const result = searchPastSessions({ past, redact: deps.redact }, session, query, {
        ...(scope === "sessions" && project !== undefined ? { project } : {}),
        ...(typeof limit === "number" ? { limit } : {}),
        ...(filters?.role === undefined ? {} : { role: filters.role }),
        ...(filters?.dateStart === undefined ? {} : { dateStart: filters.dateStart }),
        ...(filters?.dateEnd === undefined ? {} : { dateEnd: filters.dateEnd }),
        ...(filters?.toolName === undefined ? {} : { toolName: filters.toolName }),
        ...(filters?.includeRemoved === undefined ? {} : { includeRemoved: true }),
      });
      return {
        text: result.text,
        hits: result.hits,
        scanned: result.scanned,
        skipped: result.skipped,
      };
    },
    openPast: (session, pastSession) => {
      const opened = openPastSession(past, session, pastSession);
      if (opened.kind !== "opened") return opened;
      return { kind: "opened" as const, sessionId: opened.ref.id, store: opened.store };
    },
  };
}

function sessionFor(deps: Pick<RecallDeps, "sessionOf">, context: ToolExecuteContext): string {
  return deps.sessionOf?.(context.sessionID) ?? context.sessionID;
}

function recordRecall(
  deps: Pick<RecallDeps, "record">,
  session: string,
  row: Record<string, unknown>,
): void {
  deps.record?.({ ts: Date.now(), session, kind: "recall", ...row });
}

function asRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null) return {};
  return input as Record<string, unknown>;
}
