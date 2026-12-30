/**
 * Stands in for a paid model: a server on this computer that speaks the protocol of
 * OpenAI and answers with the lines of `conversation.ts`. It keeps every request, and
 * these are what a real model would have read.
 */
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
  largeFile,
  later,
  nextDay,
  question,
  questions,
  turns,
} from "./conversation.ts";

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | { type: string; text?: string }[] | null;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface Request {
  kind: "session" | "summary";
  messages: Message[];
  tokens: number;
}

/** A long session is made of steps: some files are read, and then there is an answer. */
export const STEP_READS = 4;
export const stepPath = (step: number, read: number): string =>
  `src/steps/${step}-${read}.ts`;

type Reply =
  | { text: string }
  | { tool: string; input: Record<string, unknown> };

/** The provider's own count would come from its tokenizer. This is the usual estimate. */
export const tokensOf = (text: string): number => Math.ceil(text.length / 4);

export const textOf = ({ content }: Message): string =>
  typeof content === "string"
    ? content
    : (content ?? []).map(({ text = "" }) => text).join("");

const all = [...turns, ...later];

const notesIn = (text: string): string[] =>
  all.flatMap(({ gist, reads }) => [
    ...(text.includes(gist) ? [gist] : []),
    ...reads.flatMap(({ note }) => (text.includes(note) ? [note] : [])),
  ]);

/**
 * A file gets its sentence and the functions, which is about as long as the
 * summary of a real model. Of summaries, only the sentences stay.
 */
function summaryOf(text: string): string {
  const files = all
    .flatMap(({ reads }) => reads)
    .filter(({ path }) => text.includes(`// ${path}\n`));
  const names = [...text.matchAll(/export function (\w+\([^)]*\))/gu)].map(
    ([, name]) => name,
  );
  if (names.length > 0) {
    return [
      ...files.map(({ note }) => note),
      `Functions: ${names.join(", ")}.`,
    ].join("\n");
  }
  const topics = new Set(
    [...text.matchAll(/\bTopic (\d+)/giu)].map(([, topic]) => topic),
  );
  if (topics.size > 0)
    return `Decided on these topics: ${[...topics].join(", ")}.`;
  if (text.includes(largeFile.path)) return largeFile.answer;
  const notes = notesIn(text);
  if (notes.length > 0) return notes.join("\n");
  const turn = all.find(({ user }) => text.includes(user));
  const done = all.find(({ answer }) => text.includes(answer));
  return (
    turn?.gist ?? done?.answer.split(". ").at(-1) ?? "The next file was read."
  );
}

function nextOf(messages: Message[]): Reply {
  const at = messages.findLastIndex(({ role }) => role === "user");
  const asked = textOf(messages[at]!);
  const results = messages.slice(at + 1).filter(({ role }) => role === "tool");
  const turn = all.find(({ user }) => asked.includes(user));
  if (turn) {
    const path = turn.reads[results.length]?.path;
    return path ? { tool: "read", input: { path } } : { text: turn.answer };
  }
  const [, step] = /^Step (\d+)\b/u.exec(asked) ?? [];
  if (step) {
    return results.length < STEP_READS
      ? {
          tool: "read",
          input: { path: stepPath(Number(step), results.length) },
        }
      : {
          text: `Step ${step} is done. ${"The files agree with each other. ".repeat(30)}`,
        };
  }
  const [, topic] = /^Topic (\d+)\b/u.exec(asked) ?? [];
  if (topic)
    return {
      text: `On topic ${topic}: ${"it depends on what the shop needs. ".repeat(170)}`,
    };
  const lookedUp = questions.find(({ user }) => asked.includes(user));
  if (lookedUp) {
    return results.length === 0
      ? { tool: "lcm_grep", input: { query: lookedUp.search } }
      : { text: lookedUp.answer };
  }
  if (asked.includes(nextDay.user)) {
    if (results.length === 0) {
      return {
        tool: "lcm_grep",
        input: { query: question.search, scope: "sessions" },
      };
    }
    const [, session, entry] =
      /\[lcm:session ([0-9a-f]{16})[^\]]*\] \[([^\]]+)\] \(user\).*48213/u.exec(
        textOf(results[0]!),
      ) ?? [];
    return results.length === 1 && session
      ? {
          tool: "lcm_expand_query",
          input: {
            session,
            entry_id: entry,
            query: question.search,
            prompt: nextDay.user,
          },
        }
      : { text: nextDay.answer };
  }
  if (asked.includes(largeFile.user)) {
    return results.length === 0
      ? { tool: "read", input: { path: largeFile.path } }
      : { text: largeFile.answer };
  }
  return { text: "Noted." };
}

/** The second model that `lcm_expand_query` asks. It reads the message first. */
function readerOf(messages: Message[]): Reply {
  const [, entry] =
    /Read entry (\w+)/u.exec(messages.map(textOf).join("\n")) ?? [];
  return messages.at(-1)!.role === "tool" || !entry
    ? { text: `${nextDay.answer} (${entry})` }
    : { tool: "lcm_expand", input: { entry_id: entry } };
}

function send(
  response: ServerResponse,
  reply: Reply,
  tokens: number,
  id: number,
): void {
  const event = (data: object): void => {
    const chunk = {
      id: `reply-${id}`,
      object: "chat.completion.chunk",
      created: 0,
      model: "stand-in",
    };
    response.write(`data: ${JSON.stringify({ ...chunk, ...data })}\n\n`);
  };
  const isText = "text" in reply;
  const delta = isText
    ? { content: reply.text }
    : {
        tool_calls: [
          {
            index: 0,
            id: `call-${id}`,
            type: "function",
            function: {
              name: reply.tool,
              arguments: JSON.stringify(reply.input),
            },
          },
        ],
      };
  const out = tokensOf(JSON.stringify(delta));
  response.writeHead(200, { "content-type": "text/event-stream" });
  event({
    choices: [
      { index: 0, delta: { role: "assistant", ...delta }, finish_reason: null },
    ],
  });
  event({
    choices: [
      { index: 0, delta: {}, finish_reason: isText ? "stop" : "tool_calls" },
    ],
  });
  event({
    choices: [],
    usage: {
      prompt_tokens: tokens,
      completion_tokens: out,
      total_tokens: tokens + out,
    },
  });
  response.end("data: [DONE]\n\n");
}

export async function startModel() {
  const requests: Request[] = [];
  /** While this is true, the model writes nothing when it is asked for a summary. */
  const mood = { failsAtSummaries: false };
  let answered = 0;
  let lastSummary = 0;
  let line = Promise.resolve();
  /** One after the other, so that the summaries get the same numbers each time. */
  const inLine = (): Promise<void> => {
    line = line.then(() => new Promise((next) => setTimeout(next, 12)));
    return line;
  };
  /** A real model takes seconds, and the summaries are written meanwhile. */
  const summariesAreDone = async (): Promise<void> => {
    do await new Promise((next) => setTimeout(next, 80));
    while (Date.now() - lastSummary < 80);
  };
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const body = Buffer.concat(parts).toString();
    const { messages } = JSON.parse(body) as { messages: Message[] };
    const isSession = body.includes("coding agent harness");
    const tokens = tokensOf(body);
    requests.push({
      kind: isSession ? "session" : "summary",
      messages,
      tokens,
    });
    const id = requests.length;
    if (isSession) await summariesAreDone();
    else {
      lastSummary = Date.now();
      await inLine();
      lastSummary = Date.now();
    }
    const source = messages.map(textOf).join("\n");
    const isReader = source.startsWith(
      "You answer questions about a coding session",
    );
    const summary = { text: mood.failsAtSummaries ? "" : summaryOf(source) };
    const ownReply = isReader ? readerOf(messages) : summary;
    const reply = isSession ? nextOf(messages) : ownReply;
    send(response, reply, tokens, id);
    if (isSession && "text" in reply) answered += 1;
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  /** How often it has answered the session with a text, and not with a tool. */
  const answers = (): number => answered;
  return {
    answers,
    mood,
    requests,
    url: `http://127.0.0.1:${port}/v1`,
    stop: () => server.close(),
  };
}
