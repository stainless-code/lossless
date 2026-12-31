/**
 * Two long sessions, each with Pi alone and with Lossless: how much text goes to the model?
 * The stand-in writes short answers and short summaries, so this compares the two, and
 * isn't what somebody would pay.
 */
import { textOf } from "./session/model.ts";
import type { Request } from "./session/model.ts";
import { startPi, makeHome } from "./session/pi.ts";
import { writeSteps } from "./session/project.ts";

const STEPS = 30;
/** One request each. */
const TOPICS = 100;
/** How much longer the long sessions are. */
const LONGER = 4;
const tools = (steps: number): string[] =>
  Array.from(
    { length: steps },
    (_, step) => `Step ${step}. Read the next files.`,
  );
const chat = (topics: number): string[] =>
  Array.from(
    { length: topics },
    (_, topic) => `Topic ${topic}. What should it do?`,
  );

interface Cost {
  requests: number;
  sent: number;
  /** Not at the start of the request before, so no provider can have it in a cache. */
  fresh: number;
  largest: number;
  summaries: number;
  read: number;
}

const sum = (values: readonly number[]): number =>
  values.reduce((all, value) => all + value, 0);
const allTextOf = ({ messages }: Request): string =>
  messages.map((message) => `${message.role}\n${textOf(message)}\n`).join("");

function freshIn(requests: readonly Request[]): number {
  const texts = requests.map(allTextOf);
  return sum(
    texts.map((text, index) => {
      const before = texts[index - 1] ?? "";
      let same = 0;
      while (same < text.length && text[same] === before[same]) same += 1;
      return Math.ceil((text.length - same) / 4);
    }),
  );
}

async function play(says: readonly string[], lossless: boolean): Promise<Cost> {
  const place = makeHome();
  writeSteps(place.project, STEPS * LONGER);
  const pi = await startPi(place, { lossless });
  try {
    for (const text of says) await pi.say(text);
    const session = pi.model.requests.filter(({ kind }) => kind === "session");
    const summaries = pi.model.requests.filter(
      ({ kind }) => kind === "summary",
    );
    return {
      requests: session.length,
      sent: sum(session.map(({ tokens }) => tokens)),
      fresh: freshIn(session),
      largest: Math.max(...session.map(({ tokens }) => tokens)),
      summaries: summaries.length,
      read: sum(summaries.map(({ tokens }) => tokens)),
    };
  } finally {
    await pi.stop();
    place.remove();
  }
}

/** Three digits are enough to compare, and more would look like a promise. */
const round = (value: number): string =>
  Number(value.toPrecision(3)).toLocaleString("en-US");

interface Pair {
  alone: Cost;
  lossless: Cost;
}

async function playBoth(says: readonly string[]): Promise<Pair> {
  const [alone, lossless] = await Promise.all([
    play(says, false),
    play(says, true),
  ]);
  return { alone, lossless };
}

function tableOf({ alone, lossless }: Pair): string {
  const row = (name: string, key: keyof Cost): string =>
    [
      name.padEnd(30),
      round(alone[key]).padStart(12),
      round(lossless[key]).padStart(12),
    ].join("");
  return [
    `${alone.requests} requests`.padEnd(30) +
      "Pi alone".padStart(12) +
      "Lossless".padStart(12),
    row("tokens sent, all requests", "sent"),
    row("of these, fresh ones", "fresh"),
    row("largest request", "largest"),
    row("requests for summaries", "summaries"),
    row("tokens read for summaries", "read"),
  ].join("\n");
}

/** What the input costs, when text from the cache has this share of the full price. */
const priceOf = ({ sent, fresh, read }: Cost, cached: number): number =>
  fresh + (sent - fresh) * cached + read;

/** How much more the input costs with Lossless. */
function sharesOf(name: string, { alone, lossless }: Pair): string {
  const shares = [0, 0.1, 1].map((cached) => {
    const more = priceOf(lossless, cached) / priceOf(alone, cached) - 1;
    const percent = Math.round(more * 100);
    return `${percent > 0 ? "+" : ""}${percent}%`;
  });
  return [
    name.padEnd(18),
    ...[alone.requests, lossless.summaries, ...shares].map((cell) =>
      String(cell).padStart(12),
    ),
  ].join("");
}

/** A chat has one request for each message, and work with tools has many. */
export async function recordCost(
  output: (path: string, text: string) => void,
): Promise<void> {
  const [talk, longTalk, work, longWork] = await Promise.all([
    playBoth(chat(TOPICS)),
    playBoth(chat(TOPICS * LONGER)),
    playBoth(tools(STEPS)),
    playBoth(tools(STEPS * LONGER)),
  ]);
  output("cost-chat.txt", tableOf(talk));
  output("cost-tools.txt", tableOf(work));
  output(
    "cost-share.txt",
    [
      "cached text costs".padEnd(18) +
        ["requests", "summaries", "nothing", "a tenth", "the same"]
          .map((cell) => cell.padStart(12))
          .join(""),
      sharesOf("chat", talk),
      sharesOf("chat", longTalk),
      sharesOf("tools", work),
      sharesOf("tools", longWork),
    ].join("\n"),
  );
}

if (import.meta.main)
  await recordCost((path, text) => console.log(`${path}\n${text}\n`));
