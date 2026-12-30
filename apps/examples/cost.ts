import { textOf } from "./session/model.ts";
import type { Request } from "./session/model.ts";
/**
 * The same long session with Pi alone and with Lossless: how much text goes to the model?
 * The stand-in writes short answers and short summaries, so this compares the two, and
 * isn't what somebody would pay.
 */
import { startPi, makeHome } from "./session/pi.ts";
import { writeSteps } from "./session/project.ts";

const STEPS = 30;

interface Cost {
  requests: number;
  sent: number;
  /** Not at the start of the request before, so no provider can have it in a cache. */
  fresh: number;
  largest: number;
  summaries: number;
  read: number;
}

const sum = (values: readonly number[]): number => values.reduce((all, value) => all + value, 0);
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

async function play(lossless: boolean): Promise<Cost> {
  const place = makeHome();
  writeSteps(place.project, STEPS);
  const pi = await startPi(place, { lossless });
  try {
    for (let step = 0; step < STEPS; step++) await pi.say(`Step ${step}. Read the next files.`);
    const session = pi.model.requests.filter(({ kind }) => kind === "session");
    const summaries = pi.model.requests.filter(({ kind }) => kind === "summary");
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

/** Rounded, because a pass can end one request earlier or later. */
const round = (value: number): string => Number(value.toPrecision(2)).toLocaleString("en-US");

export async function recordCost(): Promise<string> {
  const [alone, lossless] = await Promise.all([play(false), play(true)]);
  const row = (name: string, key: keyof Cost): string =>
    [name.padEnd(30), round(alone[key]).padStart(12), round(lossless[key]).padStart(12)].join("");
  return [
    `${alone.requests} requests`.padEnd(30) + "Pi alone".padStart(12) + "Lossless".padStart(12),
    row("tokens sent, all requests", "sent"),
    row("of these, fresh ones", "fresh"),
    row("largest request", "largest"),
    row("requests for summaries", "summaries"),
    row("tokens read for summaries", "read"),
  ].join("\n");
}

if (import.meta.main) console.log(await recordCost());
