/**
 * How the sliding press stands in each scene. A file takes as much of the rail as it has
 * tokens, so the row ends where the recording says. The old part leaves the scale: it
 * closes up at the left of it, behind its summaries.
 */
import { recording, scenes } from "../_home/scenes.ts";
import type { Scene, SceneId } from "../_home/scenes.ts";

/** The whole context of the model on the rail. All sizes are in the units of the drawing. */
export const SCALE = 46;
/** Lossless makes room here. */
export const LINE = 0.7;
export const CASE = { width: 1.9, height: 12, depth: 12.5 } as const;
/** For a message alone that is no file. It fits into the aisle beside a file. */
const SLIM = 0.84;
/** Between two closed cases, between two closed blocks, and up to the scale. */
const CLOSED = 0.04;
const APART = 0.3;
const MARGIN = 1.2;
/** The one aisle that a sliding press has room for. */
export const AISLE = 10;

export interface Case {
  messages: readonly number[];
  /** Which block it belongs to. The last ones have none. */
  block?: number;
  width: number;
  tokens: number;
}
export interface Block {
  summary: number;
  /** The first line of the summary. */
  title: string;
  covers: readonly number[];
  cases: readonly number[];
}

export const numberOf = (key: string): number => Number(key.slice(1));
export const messages = new Map(
  recording.rows.map((row) => [numberOf(row.id), row]),
);
const isFile = (message: number): boolean =>
  messages.get(message)!.role === "read";

/** A file fills a case, and what was said stands beside it. */
function sort(list: readonly number[]): number[][] {
  const sorted: number[][] = [];
  for (const message of list) {
    const last = sorted.at(-1);
    const isFull = isFile(message) && last?.some(isFile);
    if (!last || isFull) sorted.push([message]);
    else last.push(message);
  }
  return sorted;
}

const { answered, full, replaced } = recording.moments;
export const cases: Case[] = [];
const addCases = (list: readonly number[], block?: number): number[] =>
  sort(list).map((held) => {
    const tokens = held.reduce(
      (sum, message) => sum + messages.get(message)!.tokens,
      0,
    );
    const width = held.some(isFile) ? CASE.width : SLIM;
    return (
      cases.push({
        messages: held,
        ...(block !== undefined && { block }),
        width,
        tokens,
      }) - 1
    );
  });
export const blocks: readonly Block[] = replaced.summaries.map((id, index) => {
  const { covers, text } = recording.summaries.find((each) => each.id === id)!;
  const list = covers.map(numberOf);
  return {
    summary: id,
    title: text.split("\n")[0]!,
    covers: list,
    cases: addCases(list, index),
  };
});
addCases(answered.rows.map(numberOf));

const widthOf = (index: number): number => cases[index]!.width;
/** On the rail. */
export const lengthOf = (tokens: number): number =>
  (tokens / recording.window) * SCALE;

/** The closed blocks end before the scale. From left to right. */
const closed: number[] = [];
const blockAt: [left: number, right: number][] = [];
{
  let right = -MARGIN;
  for (const block of blocks.toReversed()) {
    const end = right;
    for (const index of block.cases.toReversed()) {
      closed[index] = right - widthOf(index) / 2;
      right -= widthOf(index) + CLOSED;
    }
    blockAt.unshift([right + CLOSED, end]);
    right += CLOSED - APART;
  }
}
export const FLOOR = {
  left: blockAt[0]![0] - AISLE - 1.4,
  right: SCALE + 1.6,
} as const;
/** Where a case comes from and goes to. */
export const AWAY = FLOOR.right + 3;

/** What is opened: a message, or all that a summary stands for. */
export type Open = { message: number } | { summary: number };

export interface Row {
  /** The middle of each case, or nothing when it isn't there. */
  at: readonly (number | undefined)[];
  /** The middle of each block's left and right half. */
  blocks?: readonly (readonly [left: number, right: number])[];
  /** Its middle. */
  aisle?: number;
  /** How much of the context is full, from 0 to 1. */
  share: number;
}

/** The first case right of the aisle: the message stands at its edge. */
function besideAisle(open: Open): number {
  const block = blocks.find((each) =>
    "summary" in open
      ? each.summary === open.summary
      : each.covers.includes(open.message),
  )!;
  const middle = block.cases[Math.ceil(block.cases.length / 2)];
  const first = block.cases[0]!;
  if (middle === undefined) return first;
  return "message" in open && cases[first]!.messages.includes(open.message)
    ? first
    : middle;
}

/**
 * In the order of the session. Each case ends where its tokens end, with its aisle before
 * it. What was only said has next to no length, so it stands in the aisle that follows.
 */
function standing(
  list: readonly string[],
  tokens: number,
): Map<number, number> {
  const held = new Set(list.map(numberOf));
  const open = cases.flatMap((each, index) =>
    each.messages.some((message) => held.has(message)) ? [index] : [],
  );
  const sum = list.reduce(
    (total, key) => total + messages.get(numberOf(key))!.tokens,
    0,
  );
  // What the agent sends before the messages, and the summaries.
  let left = lengthOf(tokens - sum);
  return new Map(
    open.map((index) => {
      const width = widthOf(index);
      const start = left + CLOSED;
      left += lengthOf(cases[index]!.tokens);
      return [index, Math.max(left - width / 2, start + width / 2)];
    }),
  );
}

export function rowOf(scene: Scene, open?: Open): Row {
  const share = scene.tokens / recording.window;
  if (scene.id === "fills") {
    const spots = standing(full.rows, full.tokens);
    return { at: cases.map((_, index) => spots.get(index)), share };
  }
  // A day later, and in the scene about one file, none of these is in the context.
  const spots =
    scene.tokens === 0
      ? new Map<number, number>()
      : scene.id === "replaced"
        ? standing(replaced.rows, replaced.tokens)
        : standing(answered.rows, answered.tokens);
  const beside = open && besideAisle(open);
  const moved = (index: number): number =>
    closed[index]! - (beside !== undefined && index < beside ? AISLE : 0);
  const at = cases.map((_, index) =>
    index < closed.length ? moved(index) : spots.get(index),
  );
  return {
    at,
    blocks: blocks.map(({ cases: held }) => {
      const half = Math.ceil(held.length / 2);
      const middle = (part: readonly number[]): number =>
        (at[part[0]!]! -
          widthOf(part[0]!) / 2 +
          at[part.at(-1)!]! +
          widthOf(part.at(-1)!) / 2) /
        2;
      const left = middle(held.slice(0, half));
      return [left, held.length > 1 ? middle(held.slice(half)) : left];
    }),
    ...(beside !== undefined && {
      aisle: moved(beside) - widthOf(beside) / 2 - AISLE / 2,
    }),
    share,
  };
}

export const sceneOf = (id: SceneId): Scene =>
  scenes.find((scene) => scene.id === id)!;

/** A file that is far too long stands alone, in a case as wide as its tokens. */
export const LOG = {
  width: lengthOf(recording.largeFile.characters / 4),
  at: AISLE + 0.6 + lengthOf(recording.largeFile.characters / 4) / 2,
  aisle: AISLE / 2 + 0.3,
} as const;
