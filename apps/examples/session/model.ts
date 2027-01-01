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

/** Everything of the conversation that a summary can be asked about, in its order. */
const inOrder = all.flatMap(({ user, gist, reads, answer }) => [
  [user, gist],
  ...reads.flatMap(({ path, note }) => [[`"${path}"`], [`// ${path}\n`, note]]),
  [answer],
]);

/** Where in the session the text begins that a summary is asked about. */
function placeOf(text: string): number {
  const place = inOrder.findIndex((marks) =>
    marks.some((mark) => text.includes(mark)),
  );
  if (place >= 0) return place;
  const steps = [
    ...text.matchAll(/\bsrc\/steps\/(\d+)-(\d+)|\b(?:step|topic) (\d+)/giu),
  ].map(([, step, read, other]) =>
    step ? Number(step) + (Number(read) + 1) / 10 : Number(other),
  );
  return Math.min(...steps);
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

/**
 * The agents tell their model where the project and their own documentation are. These
 * folders are longer on one computer than on another, so a request is read without them.
 */
const withoutFolders = (text: string, folders: readonly string[]): string =>
  folders
    .toSorted((one, other) => other.length - one.length)
    .reduce((rest, folder) => rest.replaceAll(folder, "~"), text);

const wait = async (ms: number): Promise<void> => {
  await new Promise((next) => setTimeout(next, ms));
  // What has arrived meanwhile is read first, also on a busy computer.
  await new Promise((next) => setImmediate(next));
};

/** What Lossless has written down about its summaries. */
export interface Progress {
  isSummarizing: () => boolean;
  /** How many answers it has read. */
  read: () => number;
}

/** So many summaries does Lossless ask for at once, `PARALLEL_SUMMARIES` in the engine. */
const AT_ONCE = 4;
/** How far apart they can arrive, in milliseconds. */
const ON_THE_WAY = 250;

export async function startModel(
  folders: readonly string[],
  progress?: Progress,
) {
  const requests: Request[] = [];
  /** The tools that the agent offers to its model. */
  const tools = new Set<string>();
  /** While this is true, the model writes nothing when it is asked for a summary. */
  const mood = { failsAtSummaries: false };
  let answered = 0;
  let lastSummary = 0;
  const waiting: { place: number; answer: () => void }[] = [];
  let isAnswering = false;
  let lastAsked = 0;
  /**
   * Lossless asks for several summaries at once, and they arrive in any order. They are
   * answered one after the other, in the order of the session, because Lossless numbers
   * each when it is done.
   */
  const inLine = (place: number): Promise<void> =>
    new Promise((answer) => {
      lastAsked = Date.now();
      waiting.push({ place, answer });
      if (!isAnswering) void answerAll();
    });
  const answerAll = async (): Promise<void> => {
    isAnswering = true;
    // Fewer than it can ask for at once: on a busy computer, the others are on their way.
    let areMoreComing = true;
    while (waiting.length > 0) {
      while (areMoreComing && waiting.length < AT_ONCE) {
        await wait(10);
        areMoreComing = Date.now() - lastAsked < ON_THE_WAY;
      }
      waiting.sort((one, other) => one.place - other.place);
      const before = progress?.read() ?? 0;
      waiting.shift()!.answer();
      // A busy Pi would find two answers at once, and take them in any order.
      for (let tries = 0; progress && tries < 600; tries++) {
        if (progress.read() > before) break;
        await wait(5);
      }
      lastAsked = Date.now();
    }
    isAnswering = false;
  };
  /** Without the word of Lossless, only a quiet time says that nothing more comes. */
  const quiet = progress ? 10 : 80;
  /** A real model takes seconds, and the summaries are written meanwhile. */
  const summariesAreDone = async (): Promise<void> => {
    do await wait(quiet);
    while (
      isAnswering ||
      Date.now() - lastSummary < quiet ||
      progress?.isSummarizing()
    );
  };
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const body = withoutFolders(Buffer.concat(parts).toString(), folders);
    const { messages, tools: offered = [] } = JSON.parse(body) as {
      messages: Message[];
      tools?: { function: { name: string } }[];
    };
    const isSession = body.includes("coding agent harness");
    if (isSession) for (const tool of offered) tools.add(tool.function.name);
    const tokens = tokensOf(body);
    requests.push({
      kind: isSession ? "session" : "summary",
      messages,
      tokens,
    });
    const id = requests.length;
    const source = messages.map(textOf).join("\n");
    if (isSession) await summariesAreDone();
    else {
      lastSummary = Date.now();
      await inLine(placeOf(source));
      lastSummary = Date.now();
    }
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
    tools,
    url: `http://127.0.0.1:${port}/v1`,
    stop: () => server.close(),
  };
}
