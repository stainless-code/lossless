/** The real services of the harness with a stand-in model: its session store, its
 * session files, its agent loop. Only the network is missing. */

import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import AgentLoop from "@deepseek-ai/dsh-agent-loop";
import { mountAgentLoopTestDependencies } from "@deepseek-ai/dsh-agent-loop-testkit";
import * as CompactCommand from "@deepseek-ai/dsh-command-compact";
import CommandRuntime from "@deepseek-ai/dsh-commands";
import BasicCompactionEngine from "@deepseek-ai/dsh-compaction-basic";
import { createUserMessage, LlmAdapter } from "@deepseek-ai/dsh-llm";
import type { ContentBlock, GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import type { Session, SessionEvent, SessionId } from "@deepseek-ai/dsh-session";
import type { SessionForkMeta } from "@deepseek-ai/dsh-session-data";
import * as SessionFiles from "@deepseek-ai/dsh-session-persistence-jsonl";
import TokenMeter from "@deepseek-ai/dsh-token-meter";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { estimateTokens, LcmStore, type StoredMessage } from "lossless-core";

import * as lossless from "../../src/index.ts";
import { stemOf } from "../../src/sidecar-name.ts";

export type Reply =
  | string
  | { readonly tool: string; readonly args: object; readonly say?: string };

function chunksOf(reply: Reply, callId: string, inputTokens = 10): StreamChunk[] {
  const blocks: ContentBlock[] = [];
  if (typeof reply === "string") blocks.push({ type: "text", text: reply });
  else {
    if (reply.say !== undefined) blocks.push({ type: "text", text: reply.say });
    blocks.push({
      type: "tool-call",
      id: callId as never,
      name: reply.tool,
      arguments: JSON.stringify(reply.args),
    });
  }
  return [
    ...blocks.flatMap((block, index): StreamChunk[] => [
      { type: "block-start", index, blockType: block.type } as StreamChunk,
      block.type === "text"
        ? { type: "text-delta", index, text: block.text }
        : ({
            type: "tool-call-delta",
            index,
            id: callId,
            name: (block as { name: string }).name,
            argumentsDelta: (block as { arguments: string }).arguments,
          } as unknown as StreamChunk),
      { type: "block-end", index, block } as StreamChunk,
    ]),
    { type: "usage", usage: { inputTokens, outputTokens: 10 } },
    { type: "finish", reason: { kind: typeof reply === "string" ? "stop" : "tool-calls" } },
  ];
}

/** Marks like `<m12>` stand for what a message says. A summary of the stand-in names the
 * marks that it was given and nothing else, so a test can count what the memory holds. */
export function marksIn(text: string): string[] {
  return text.match(/<m\d+>/g) ?? [];
}

const textOf = (options: GenerateOptions): string =>
  options.messages.map((message) => JSON.stringify(message.content)).join("\n");

/** A model that says what the test wants, or `answer N` when it was told nothing. */
export class StandIn extends LlmAdapter {
  readonly replies: Reply[] = [];
  readonly requests: GenerateOptions[] = [];
  contextWindow = 200_000;
  /** What a request for a summary of the plugin ends with instead of a summary. */
  failure: { code: string; message: string } | undefined;
  /** What each of our summaries says beside its marks. */
  padding = "";
  /** What the harness repeats of ours in its own summary. */
  quote = "";
  onRequest: ((options: GenerateOptions) => Promise<void> | void) | undefined;
  #count = 0;

  override resolveModel(provider: string, model: string) {
    if (model === "missing") return Promise.reject(new Error("no such model"));
    const context = { contextWindow: this.contextWindow };
    return Promise.resolve({ provider, id: model, name: model, context });
  }

  /** The requests that the plugin paid for. */
  get ours(): GenerateOptions[] {
    return this.requests.filter((request) => request.purpose === "lossless-summary");
  }

  /** The requests with which the harness wrote its own summary. */
  get harness(): GenerateOptions[] {
    return this.requests.filter((request) => request.purpose === "compaction");
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options);
    await this.onRequest?.(options);
    if (options.purpose === "lossless-summary") {
      if (this.failure !== undefined) {
        yield { type: "finish", reason: { kind: "error", failure: this.failure } } as StreamChunk;
        return;
      }
      yield* chunksOf(`ours: ${marksIn(textOf(options)).join(" ")} ${this.padding}`, "");
    } else if (options.purpose === "compaction") {
      yield* chunksOf(`the harness: ${marksIn(textOf(options)).join(" ")} ${this.quote}`, "");
    } else {
      this.#count += 1;
      const reply = this.replies.shift() ?? `answer ${this.#count}`;
      yield* chunksOf(reply, `call-${crypto.randomUUID()}`, estimateTokens(textOf(options)));
    }
  }
}

export interface Host {
  readonly ctx: Context;
  readonly model: StandIn;
  readonly dir: string;
  readonly warnings: string[];
  install(config?: lossless.Config): Promise<{ dispose(): Promise<void> }>;
  open(id: string): Promise<Agent>;
  resume(id: string): Promise<Agent>;
  fork(source: Session, id: string, at?: number, meta?: SessionForkMeta): Promise<Agent>;
  stop(): Promise<void>;
}

/** Folders that one test keeps over several starts of the harness. */
export function newHome(): string {
  return mkdtempSync(join(tmpdir(), "lossless-dsh-"));
}

const ROUTE = { provider: "stand-in", model: "m" };

export async function startHost(home: string): Promise<Host> {
  const ctx = new Context();
  const warnings: string[] = [];
  const model = new StandIn();
  const dir = join(home, "lossless");
  await mountAgentLoopTestDependencies(ctx);
  await ctx.plugin(SessionFiles, { root: join(home, "sessions") });
  await ctx.plugin(CommandRuntime);
  await ctx.plugin(TokenMeter);
  // Without its quote of recent messages, or everything would be there twice.
  await ctx.plugin(BasicCompactionEngine, { quoteTokens: 0 });
  await ctx.plugin(CompactCommand);
  await ctx.plugin(AgentLoop, {});
  ctx.effect(() => ctx.llm.registerAdapter([ROUTE.provider], model));
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: "look",
        description: "Look something up",
        parameters: { what: { type: "string", required: true, description: "What" } },
        output: {
          schema: { type: "string" },
          render: (_args, value) => [{ type: "text", text: value }],
        },
        execute: async ({ what }) => {
          if (what === "nothing") throw new Error("there is nothing");
          return `found ${what}`;
        },
      }),
    ),
  );
  const warn = ctx.logger.warn.bind(ctx.logger);
  ctx.logger.warn = ((...args: Parameters<typeof warn>) => {
    warnings.push(args.map(String).join(" "));
  }) as typeof warn;
  return {
    ctx,
    model,
    dir,
    warnings,
    install: async (config = { sidecarDir: dir }) => {
      // What waiting for it gives differs between versions of the harness.
      const fiber = ctx.plugin(lossless, config);
      await fiber;
      return { dispose: () => fiber.dispose() };
    },
    open: async (id) =>
      (await ctx.agents.create({ sessionId: id as SessionId, agentOptions: ROUTE })).agent,
    resume: async (id) =>
      (await ctx.agents.resume({ resumeSessionId: id as SessionId, agentOptions: ROUTE })).agent,
    fork: async (source, id, at = source.seq - 1, meta = {}) => {
      const data = await source.readonlyView().fork(id as SessionId, { at: at as never, meta });
      return (await ctx.agents.createFromData(data, { agentOptions: ROUTE })).agent;
    },
    stop: () => ctx.fiber.dispose(),
  };
}

export async function say(agent: Agent, content: string | ContentBlock[]): Promise<void> {
  agent.followup(
    createUserMessage({
      content: typeof content === "string" ? [{ type: "text", text: content }] : content,
      source: { kind: "user" },
    }),
  );
  await agent.whenIdle();
}

export function sidecarOf(dir: string, id: string): string {
  return join(dir, `${stemOf(id)}.sqlite`);
}

/** `/compact`, and what it answered. */
export async function compact(host: Host, agent: Agent, signal?: AbortSignal): Promise<string> {
  const done = await host.ctx.commands.execute(
    agent,
    "/compact",
    [],
    signal ?? new AbortController().signal,
  );
  return done?.result.text ?? "";
}

/** Let our requests fail from the nth on, as a provider does that has had enough. */
export function failFrom(host: Host, nth: number): void {
  const before = host.model.ours.length;
  host.model.onRequest = (options) => {
    if (options.purpose === "lossless-summary" && host.model.ours.length - before >= nth) {
      throw new Error("429 too many requests");
    }
  };
}

/** A message of about 3,000 tokens with its mark in the middle, where a cut would lose it.
 * Each one is a part of its own for the summarizer. */
export function large(mark: string): string {
  return `${"word ".repeat(1_200)} ${mark} ${"word ".repeat(1_200)}`;
}

/** The marks that the messages behind a summary have, but the summary has not. */
export function lostIn(dir: string, id: string): string[] {
  const store = new LcmStore(sidecarOf(dir, id), { queryOnly: true });
  try {
    return store.allSummaries().flatMap((node) => {
      const told = new Set(marksIn(node.text));
      const texts = store.messagesByIds(store.coveredMessageIds(node.id)).map((row) => row.text);
      return marksIn(texts.join(" ")).filter((one) => !told.has(one));
    });
  } finally {
    store.close();
  }
}

/** `/lcm` with these words, and what it answered. */
export async function lcm(
  host: Host,
  agent: Agent,
  words: string,
): Promise<{ kind: string; text: string }> {
  const { signal } = new AbortController();
  const done = await host.ctx.commands.execute(agent, `/lcm ${words}`, [], signal);
  return { kind: done?.result.kind ?? "none", text: done?.result.text ?? "" };
}

/** Let the model call a tool, and return what the tool answered. */
export async function callTool(
  host: Host,
  agent: Agent,
  tool: string,
  args: object,
  ...then: Reply[]
): Promise<string> {
  host.model.replies.push({ tool, args }, ...then);
  await say(agent, "go on");
  const events = await agent.session.readEvents();
  const result = events.findLast((event) => event.type === "tool/result");
  if (result === undefined) throw new Error("no tool was called");
  return messageOf(result)
    .content.map((block) => (block as { text?: string }).text ?? "")
    .join("");
}

/** The conversation as the next request sends it, without the system prompt. */
export async function visible(session: Session): Promise<string> {
  const events = await session.readEvents();
  return session.surface.nodes
    .map((seq) => events[seq]!)
    .filter((event) => event.type !== "system/message")
    .map((event) => JSON.stringify(messageOf(event).content))
    .join("\n");
}

/** The stored rows of one session, read from the file as another process would. */
export function stored(dir: string, id: string): StoredMessage[] {
  if (!existsSync(sidecarOf(dir, id))) return [];
  const store = new LcmStore(sidecarOf(dir, id), { queryOnly: true });
  try {
    return store.allMessages();
  } finally {
    store.close();
  }
}

/** What the sidecar must hold, told by the log alone and without the code under test:
 * each message that joined at the end, except the system prompt. */
export async function expectedIds(session: Session): Promise<string[]> {
  return (await session.readEvents())
    .filter((event) => (event as { surfaceOp?: unknown }).surfaceOp === "append")
    .filter((event) => event.type !== "system/message")
    .map(messageOf)
    .filter((message) => message.content.length > 0)
    .map((message) => message.id);
}

export function messageOf(event: SessionEvent): { id: string; content: ContentBlock[] } {
  const data = event.data as { message?: unknown };
  return (data.message ?? data) as { id: string; content: ContentBlock[] };
}

export async function until(isTrue: () => boolean): Promise<void> {
  while (!isTrue()) await new Promise((resolve) => setTimeout(resolve, 2));
}
