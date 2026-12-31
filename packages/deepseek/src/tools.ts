/** The tools with which the agent reads what a compaction has taken out of its context.
 * They read the sidecar of the calling session and no other one: for past sessions the
 * harness has its own tools, which a user turns on. */

import type { Context } from "@deepseek-ai/cordis";
import type { Session } from "@deepseek-ai/dsh-session";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import {
  DEFAULT_RETRIEVAL_TOKENS,
  describeAnswer,
  errorText,
  expandAnswer,
  expandQueryOutcome,
  grepAnswer,
  type LcmStore,
  MAX_RETRIEVAL_TOKENS,
  MIN_RETRIEVAL_TOKENS,
  NO_STORE,
  type RecallToolDeps,
  RETRIEVAL_STEPS,
  type RetrievalScope,
  retrievalText,
  runRetrieval,
} from "lossless-core";

import { redact } from "./coverage.ts";
import type { Mirror } from "./mirror.ts";
import { readerOf } from "./reader.ts";

export interface ToolDeps {
  readonly ctx: Context;
  readonly mirror: Mirror;
  readonly record: (row: Record<string, unknown>) => void;
}

type Args = Record<string, unknown>;

const ONLY_THIS_SESSION = "LCM: these tools read only the session that calls them.";

const QUERY = { type: "string", description: "FTS5 query: quoted phrases, AND/OR, prefix*" };

/** Tells an agent how to get at the messages behind the summaries, with the names that it
 * can call. Undefined when it has none of the tools, as in the preset `chat`. What it can
 * call in `run_code` stands only in the system prompt. */
export function howToRead(toolNames: readonly string[], systemPrompt = ""): string | undefined {
  const isDirect = toolNames.includes("lcm_grep");
  const isInCode = toolNames.includes("run_code") && systemPrompt.includes("tools.lcm_grep");
  if (!isDirect && !isInCode) return undefined;
  const how = isDirect ? "" : " Call them in `run_code`, as `tools.lcm_grep(...)`.";
  return `The messages behind the summaries below are stored word for word. \`lcm_expand_query\` answers a question from them, \`lcm_grep\` finds them, and \`lcm_expand\` reads those of one summary by its number.${how}`;
}

export function registerTools(ctx: Context, deps: ToolDeps): void {
  const add = (
    tool: Pick<ToolDefinition, "name" | "description" | "parameters">,
    answer: (session: Session, args: Args, exec: ToolRunContext) => Promise<string>,
  ): void => {
    ctx.effect(() =>
      ctx.tools.register({
        ...tool,
        output: {
          schema: { type: "string" },
          render: (_args, value) => [{ type: "text", text: value as string }],
        },
        // The sidecars are where `dsh` runs, wherever a command of the agent runs.
        host: "independent",
        isConcurrencySafe: () => true,
        execute: async (input, exec) => {
          const session = exec.agent?.session;
          if (session === undefined) return NO_STORE;
          return answer(session, asArgs(input), exec);
        },
      }),
    );
  };
  const recall = (store: LcmStore | undefined): RecallToolDeps => ({
    storeFor: () => store,
    redact,
    record: deps.record,
    pastSearchUnreachableText: ONLY_THIS_SESSION,
    pastReadUnreachableText: `Nothing was read. ${ONLY_THIS_SESSION}`,
  });

  add(
    {
      name: "lcm_grep",
      description:
        "Full-text search over the stored history of this session, the best match first. It also finds messages that were compacted away. Each hit names the summary (#N) that covers it, which lcm_expand reads. Messages that left the conversation are left out unless include_removed is set.",
      parameters: {
        type: "object",
        properties: {
          query: QUERY,
          limit: { type: "integer", description: "Hits to return" },
          include_removed: {
            type: "boolean",
            description: "Also return messages that left the conversation, marked [removed]",
          },
          role: {
            type: "string",
            enum: ["user", "assistant", "toolResult", "custom"],
            description: "Keep only messages stored with this role",
          },
          date_start: {
            type: "number",
            description: "Keep only messages at or after this time, in unix milliseconds",
          },
          date_end: {
            type: "number",
            description: "Keep only messages at or before this time, in unix milliseconds",
          },
          tool_name: {
            type: "string",
            description:
              "Keep only the results of this tool. It matches the [tool:Name] marker of a call.",
          },
        },
        required: ["query"],
      },
    },
    async (session, args) => {
      const store = await deps.mirror.readable(session);
      return grepAnswer(recall(store), session.id, await beforeThisCall(session, args));
    },
  );
  add(
    {
      name: "lcm_describe",
      description:
        "Inspect a summary without expanding it: kind, depth, own and source token costs, children with their costs, parents, and full text.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer", description: "Summary id, the N in [lcm:summary #N ...]" },
        },
        required: ["id"],
      },
    },
    async (session, args) =>
      describeAnswer(recall(await deps.mirror.readable(session)), session.id, args),
  );
  add(
    {
      name: "lcm_expand",
      description:
        "Read the original messages a summary covers, or one named entry. Without entry_id, list `limit` messages from message index `offset`, or centered on `anchor` when it names an entry id. With entry_id, read that one message from `char_offset` for up to `max_chars` characters; continue from the char_offset the result reports. A listing holds about 30,000 characters and says how to go on. `id` is the summary to list, or to check that the entry is covered; omit it to read an entry that no summary covers yet.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer", description: "Summary id, the N in [lcm:summary #N ...]" },
          entry_id: { type: "string", description: "Read this one message by entry id" },
          anchor: {
            type: "string",
            description: "Center the listing window on this entry id (with id, without entry_id)",
          },
          offset: { type: "integer", description: "Message index to start listing from" },
          limit: { type: "integer", description: "Messages to list" },
          char_offset: { type: "integer", description: "Character offset inside entry_id" },
          max_chars: { type: "integer", description: "Characters to read from entry_id" },
        },
      },
    },
    async (session, args) =>
      expandAnswer(recall(await deps.mirror.readable(session)), session.id, args),
  );
  add(
    {
      name: "lcm_expand_query",
      description:
        "Recover content from compacted history and answer a question about it. Use it whenever lcm_grep or a summary in context points at what you need but you do not have its text. Pass summary_id to read one summary's originals, or entry_id to read one stored message; without either it searches. A bounded reader expands the stored originals and returns findings only, so the raw transcript never enters this context. Ask for verbatim quotes in `prompt` when the exact words matter.",
      parameters: {
        type: "object",
        properties: {
          query: QUERY,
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
    },
    (session, args, exec) => expandQuery(deps, session, args, exec.signal),
  );
}

async function expandQuery(
  deps: ToolDeps,
  session: Session,
  args: Args,
  signal: AbortSignal,
): Promise<string> {
  const started = Date.now();
  const row = (outcome: string, more: Record<string, unknown> = {}): void =>
    deps.record({
      kind: "recall",
      session: session.id,
      tool: "lcm_expand_query",
      outcome,
      queryChars: typeof args["query"] === "string" ? args["query"].length : 0,
      durationMs: Date.now() - started,
      ...more,
    });
  try {
    const { text, ...more } = await readFor(deps, session, args, signal);
    row(expandQueryOutcome(text), more);
    return text;
  } catch (error) {
    row("error", { error: errorText(error) });
    throw error;
  }
}

async function readFor(
  deps: ToolDeps,
  session: Session,
  args: Args,
  signal: AbortSignal,
): Promise<{ text: string } & Record<string, unknown>> {
  const { query, prompt } = args;
  if (typeof query !== "string" || typeof prompt !== "string") {
    return { text: "Nothing was read: lcm_expand_query needs a query and a prompt." };
  }
  const scope = scopeOf(args);
  if (typeof scope === "string") return { text: `Nothing was read: ${scope}.` };
  const store = await deps.mirror.readable(session);
  if (store === undefined) return { text: NO_STORE };
  const config = session.requestHeader()?.config;
  if (config === undefined) return { text: "Nothing was read: the session has no model yet." };
  const { provider, model, reasoningEffort } = config;
  const route = {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
  const budgetTokens = budgetOf(args["max_tokens"]);
  const run = await runRetrieval(
    store,
    {
      query,
      prompt,
      budgetTokens,
      maxSteps: RETRIEVAL_STEPS,
      redact,
      ...(scope === undefined ? {} : { scope }),
    },
    readerOf({ ctx: deps.ctx, route, sessionId: session.id, signal }),
  );
  // The harness wants to hear of a cancelled call as one, not as an answer.
  signal.throwIfAborted();
  return {
    text: retrievalText(run, budgetTokens),
    steps: run.steps,
    retrievedTokens: run.retrievedTokens,
    ...(run.usage === undefined ? {} : { tokens: run.usage.totalTokens }),
  };
}

function scopeOf(args: Args): RetrievalScope | string | undefined {
  const { summary_id: summaryId, entry_id: entryId, char_offset: offset } = args;
  if (summaryId !== undefined && entryId !== undefined) {
    return "pass summary_id or entry_id, not both";
  }
  if (typeof summaryId === "number") return { kind: "summary", summaryId };
  if (typeof entryId === "string" && entryId !== "") {
    const isPlace = typeof offset === "number" && offset >= 0;
    return { kind: "entry", entryId, ...(isPlace ? { charOffset: Math.trunc(offset) } : {}) };
  }
  if (summaryId !== undefined) return "summary_id must be a number";
  return entryId === undefined ? undefined : "entry_id must be a non-empty string";
}

function budgetOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_RETRIEVAL_TOKENS;
  return Math.min(MAX_RETRIEVAL_TOKENS, Math.max(MIN_RETRIEVAL_TOKENS, Math.floor(value)));
}

/** Events that can follow the call that is running: its siblings, and calls in `run_code`. */
const TAIL_EVENTS = 200;

/** The call itself is stored before it runs, and holds the query. It would be a hit of
 * every search, also of one for something that was never said. */
async function beforeThisCall(session: Session, args: Args): Promise<Args> {
  const from = Math.max(0, session.seq - TAIL_EVENTS) as Session["seq"];
  const tail = await session.readEvents(from);
  const call = tail.findLast((event) => event.type === "assistant/message");
  if (call === undefined) return args;
  const latest = call.time - 1;
  const { date_end: wanted } = args;
  // A wrong value is the caller's to hear about.
  if (wanted !== undefined && typeof wanted !== "number") return args;
  return { ...args, date_end: wanted === undefined ? latest : Math.min(wanted, latest) };
}

function asArgs(input: unknown): Args {
  return typeof input === "object" && input !== null ? (input as Args) : {};
}
