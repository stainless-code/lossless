/** Reads stored messages for `lcm_expand_query`: a small conversation of its own with
 * the model of the session. The agent gets the answer, not what was read for it. */

import type { RequestMessage } from "@deepseek-ai/dsh-llm";
import {
  errorText,
  type Reader,
  type ReaderCall,
  type ReaderReply,
  type ReaderRequest,
  type Reading,
} from "lossless-core";

import { ask, type Answer, type Route, textOf } from "./model-host.ts";
import type { CallsOf } from "./model-host.ts";

export type ReaderOf = Pick<CallsOf, "ctx" | "route" | "sessionId" | "signal">;

export function readerOf(of: ReaderOf): Reader {
  return { begin: (request) => begin(of, request) };
}

function begin({ ctx, route, sessionId, signal }: ReaderOf, request: ReaderRequest): Reading {
  const messages: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: request.brief }] },
  ];
  return {
    next: async (results) => {
      for (const { call, text } of results) messages.push(resultOf(call, text));
      const answer = await ask(ctx, {
        ...route,
        system: request.systemPrompt,
        messages: [...messages],
        tools: request.tools.map(({ name, description, parameters }) => ({
          name,
          description,
          parameters: parameters as Record<string, unknown>,
        })),
        purpose: "lossless-reader",
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(signal === undefined ? {} : { signal }),
      });
      const reply = replyOf(answer);
      if (reply.outcome === "reads") messages.push(messageOf(answer, route));
      return reply;
    },
  };
}

function replyOf({ blocks, finish, usage, error }: Answer): ReaderReply {
  const failed = (reason: string): ReaderReply => ({ outcome: "failed", reason, usage });
  if (error !== undefined) return failed(errorText(error));
  if (finish === undefined) return failed("the model ended without an answer");
  if (finish.kind === "error" || finish.kind === "aborted") {
    return failed(`${finish.failure.code}: ${finish.failure.message}`);
  }
  const calls: ReaderCall[] = [];
  for (const block of blocks) {
    if (block.type !== "tool-call") continue;
    const args = argumentsOf(block.arguments);
    if (args === undefined) return failed(`the model called ${block.name} with broken arguments`);
    calls.push({ id: block.id, name: block.name, arguments: args });
  }
  const text = textOf(blocks).trim();
  return calls.length > 0
    ? { outcome: "reads", calls, text, usage }
    : { outcome: "answered", text, usage };
}

/** With everything in it, also the reasoning: some providers want it back as it was. */
function messageOf({ blocks, replayState }: Answer, { provider, model }: Route): RequestMessage {
  return {
    id: newId(),
    role: "assistant",
    source: {
      kind: "model",
      provider,
      model,
      ...(replayState === undefined ? {} : { replayState }),
    },
    content: [...blocks],
  };
}

function resultOf(call: ReaderCall, text: string): RequestMessage {
  const callId = call.id as Extract<RequestMessage, { role: "tool" }>["toolCallId"];
  return {
    id: newId(),
    role: "tool",
    source: { kind: "tool", callId },
    toolCallId: callId,
    content: [{ type: "text", text }],
    isError: false,
  };
}

function newId(): Extract<RequestMessage, { role: "tool" }>["id"] {
  return crypto.randomUUID() as Extract<RequestMessage, { role: "tool" }>["id"];
}

function argumentsOf(json: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
