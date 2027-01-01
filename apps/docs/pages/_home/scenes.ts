/**
 * What the first screen shows, in six scenes. The numbers and the messages come from
 * `recording.json`, the words beside them stand here. How it looks is up to `_signature/`.
 */
import recorded from "./recording.json" with { type: "json" };
import type { Moment, Recording, Row, Summary } from "./recording.ts";

export const recording: Recording = recorded as Recording;

/** Something in one of the two lists: the whole session, or what the model gets of it. */
export interface Line {
  key: string;
  role: Row["role"] | "summary" | "note" | "log";
  text: string;
  /** The number of a summary. */
  id?: number;
  /** The lines of the session that a summary stands for. */
  covers?: readonly string[];
  /** One of the smaller ones that a summary was made of. */
  isPart?: boolean;
}

export type SceneId =
  | "fills"
  | "replaced"
  | "ask"
  | "higher"
  | "earlier"
  | "large";

/** Words that came back to the model, and the line that has them. */
export interface Found {
  question: string;
  /** The tool of the model, and what it looked for. */
  search: string;
  words: string;
  /** The whole message. */
  text: string;
  line: string;
  /** The summary that stands for this line, when the model has one. */
  summary?: string;
}

export interface Scene {
  id: SceneId;
  label: string;
  /** It is so only in this agent. */
  only?: "Pi";
  text: string;
  /** What the two sides are. */
  sides: readonly [left: string, right: string];
  /** Everything that was said, always. */
  session: readonly Line[];
  /** The lines that reach the model with its next request. */
  model: readonly Line[];
  /** Tokens in that request, of the window. */
  tokens: number;
  /** The large word, and the sentence beside it. */
  value: string;
  says: string;
  found?: Found;
}

const { asks, largeFile, moments, nextDay, rows, summaries, window } =
  recording;

const percent = (tokens: number): string =>
  `${Math.round((tokens / window) * 100)}%`;
const count = (value: number): string => value.toLocaleString("en-US");

const lineOf = ({ id, role, text }: Row): Line => ({ key: id, role, text });
const lines = new Map(rows.map((row) => [row.id, lineOf(row)]));
const lineFor = (id: string): Line => lines.get(id)!;
const summaryFor = (id: number): Summary =>
  summaries.find((summary) => summary.id === id)!;

const summaryLine = (id: number): Line => {
  const { covers, text } = summaryFor(id);
  return {
    key: `s${id}`,
    role: "summary",
    id,
    text: text.replaceAll("\n", " "),
    covers,
  };
};
const modelAt = ({ rows: kept, summaries: ids }: Moment): Line[] => [
  ...ids.map(summaryLine),
  ...kept.map(lineFor),
];

/** The questions that a visitor can choose, with what the model found for each. */
export const founds: readonly Found[] = asks.map(
  ({ question, row, search, words }) => {
    const id = moments.answered.summaries.find((summary) =>
      summaryFor(summary).covers.includes(row),
    );
    return {
      question,
      search: `lcm_grep: ${search}`,
      words,
      text: lineFor(row).text,
      line: row,
      summary: `s${id}`,
    };
  },
);
const [first] = founds;
const SIDES = ["Your session", "What the model gets"] as const;

const whole = rows.map(lineOf);
const [big] = moments.answered.summaries;
const { parts } = summaryFor(big!);
const logged: Line[] = [
  { key: "l1", role: "user", text: largeFile.question },
  { key: "l2", role: "read", text: largeFile.path },
  ...largeFile.start.map((text, index): Line => ({
    key: `l${index + 3}`,
    role: "log",
    text,
  })),
  { key: "end", role: "log", text: `… ${count(largeFile.lines)} lines` },
];

export const scenes: readonly Scene[] = [
  {
    id: "fills",
    label: "It fills up",
    sides: SIDES,
    text: "The model gets the whole session with every request, until its context is nearly full.",
    session: whole.slice(0, moments.full.rows.length),
    model: modelAt(moments.full),
    tokens: moments.full.tokens,
    value: percent(moments.full.tokens),
    says: `of the context is full. At 70%, Lossless makes room.`,
  },
  {
    id: "replaced",
    label: "It makes room",
    sides: SIDES,
    text: "The old part becomes three short summaries. The last messages stay as they are.",
    session: whole.slice(0, moments.replaced.rows.length + 16),
    model: modelAt(moments.replaced),
    tokens: moments.replaced.tokens,
    value: percent(moments.replaced.tokens),
    says: `of the context is full. Before, it was ${percent(moments.full.tokens)}. Every message is still on your disk.`,
  },
  {
    id: "ask",
    label: "You ask",
    sides: SIDES,
    text: "No summary has the answer. The model searches the session and gets the exact words.",
    session: whole,
    model: modelAt(moments.answered),
    tokens: moments.answered.tokens,
    value: first!.words,
    says: "word for word, from the message itself.",
    found: first,
  },
  {
    id: "higher",
    label: "Weeks of work",
    sides: SIDES,
    text: "Eight summaries become one, and later eight of those. Each still leads to its messages.",
    session: whole,
    model: [
      summaryLine(big!),
      ...parts.map((id) => ({ ...summaryLine(id), isPart: true })),
    ],
    tokens: moments.answered.tokens,
    value: `${parts.length} to 1`,
    says: "Eight summaries became one. That goes on, so the old part stays short.",
  },
  {
    id: "earlier",
    label: "Yesterday",
    sides: ["Yesterday", "What the model gets today"],
    text: "This is yesterday’s session, closed. The new one starts without it, and can still search it when you ask.",
    session: whole,
    model: [],
    tokens: 0,
    value: first!.words,
    says: "word for word, from yesterday’s session.",
    found: {
      ...first!,
      question: nextDay.question,
      search: `${first!.search}, in earlier sessions`,
      summary: undefined,
    },
  },
  {
    id: "large",
    label: "A huge file",
    only: "Pi",
    sides: ["Your session", "What the summary model reads"],
    text: "A long log would fill a summary with noise. A short description stands in for it.",
    session: logged,
    model: [
      { key: "n1", role: "note", text: largeFile.description },
      { key: "l1", role: "user", text: largeFile.question },
    ],
    tokens: 0,
    value: count(largeFile.characters),
    says: "characters are kept. The summary model reads only this.",
  },
];
