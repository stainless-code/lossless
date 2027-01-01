/** Texts of the home page, below the first screen. */
import type { Recording } from "./recording.ts";

/** What the model has of the old part, in both cases, as it was sent. Long lists are cut. */
const shorten = (text: string, lines: number): string => {
  const kept = text
    .split("\n")
    .map((line) => (line.startsWith("Functions: ") ? "Functions: …" : line));
  return [...kept.slice(0, lines), "…"].join("\n");
};

export const twice = ({ twice: { alone, lossless }, asks }: Recording) => {
  const [port] = asks;
  return [
    {
      title: "Pi on its own",
      old: shorten(alone, 16),
      question: port!.question,
      back: "The port isn’t in the summary. Pi still has the message in its session file, but the model isn’t told so.",
      isFound: false,
      text: "One summary stands for everything before. What it leaves out is on your disk, and the model doesn’t know where.",
    },
    {
      title: "Pi with Lossless",
      old: shorten(lossless, 17),
      question: port!.question,
      back: port!.found.split("\n").at(-1)!,
      isFound: true,
      text: "The port isn’t in these summaries either. But the model has a search that leads to the message. #5 is one of the eight small summaries that #18 was made of.",
    },
  ];
};

export const choices = [
  {
    title: "Your agent",
    text: "Pi, OpenCode v2, the DeepSeek harness as a preview, or an agent that you build yourself.",
    start: "One command to install",
    href: "/agents",
    link: "What each one gets",
  },
  {
    title: "When it makes room",
    text: "At a share of the context, at a number of tokens, or different for each model.",
    start: "At 70 percent",
    href: "/settings/when-to-replace",
    link: "Choose the line",
  },
  {
    title: "Who writes the summaries",
    text: "The model of your session, or a list of cheaper ones, tried in order.",
    start: "The model you work with",
    href: "/settings/summary-model",
    link: "Choose a model",
  },
  {
    title: "Where it is kept",
    text: "One SQLite file per session, on your computer, readable by you only.",
    start: "Beside your agent’s own files",
    href: "/settings/where-it-is-kept",
    link: "See the folder",
  },
];

export const asks = [
  {
    question: "What if a summary isn’t enough?",
    code: "lcm_expand_query",
    text: "lets a second reader go through the messages and bring back only what it found.",
    href: "/guides/find-something",
  },
  {
    question: "Can it look into last week’s session?",
    code: 'scope: "sessions"',
    text: "searches the earlier ones of this project. Nothing comes in by itself.",
    href: "/guides/earlier-sessions",
  },
  {
    question: "What does a huge log do to it?",
    code: "largeFileChars",
    text: "describes files from 32,000 characters on by a rule, in Pi. The log itself is kept.",
    href: "/guides/large-files",
  },
  {
    question: "What if the summary model fails?",
    code: "/lcm heal",
    text: "finds summaries that an older version cut off, and writes them again.",
    href: "/guides/repair-summaries",
  },
  {
    question: "What does the model see right now?",
    code: "/lcm dump",
    text: "shows the summaries and the messages behind them, without a model.",
    href: "/guides/look-inside",
  },
  {
    question: "What if a key ended up in the session?",
    code: "redactSecrets",
    text: "masks the kinds it knows on the way to a model. The file on your disk keeps them.",
    href: "/guides/secrets",
  },
  {
    question: "Can I take a session along?",
    code: "/lcm export",
    text: "writes it out as text. Another computer reads it in again.",
    href: "/guides/another-computer",
  },
  {
    question: "Can I have the search only?",
    code: "assemblyEnabled: false",
    text: "keeps what was said searchable, and your agent makes room by itself.",
    href: "/settings/search-only",
  },
];

const count = (value: number): string => value.toLocaleString("en-US");

export const facts = ({ calls }: Recording) => [
  {
    title: "Summaries are model calls",
    text: `The session above needed ${calls.count} of them, with ${count(calls.tokens)} tokens to read. With many tools, your bill usually goes up.`,
    href: "/start/cost",
    link: "What it costs",
  },
  {
    title: "The words, not every picture",
    text: "What was said is kept as it was. In OpenCode, pictures and attached files are kept by name only, and thinking isn’t kept.",
    href: "/concepts/what-is-kept",
    link: "What is kept, and what isn’t",
  },
  {
    title: "The model has to ask",
    text: "It gets the search and a note that it can use it. When it doesn’t think of it, tell it to look it up.",
    href: "/guides/find-something",
    link: "What to type",
  },
  {
    title: "Free",
    text: "MIT licence, also at work. The source is on GitHub.",
    href: "https://github.com/stainless-code/lossless",
    link: "Read the source",
  },
];
