/** What is on /roadmap, from the first to the last. */
export type State = "today" | "made" | "idea";

export interface Part {
  id: string;
  /** On the drawing: a word or two. */
  name: string;
  state: State;
  question: string;
  text: string;
  /** A page of the docs, for what works today. */
  page?: string;
  /** The issue or pull request, when there is one. */
  work?: number;
}

export const STATES: Record<
  State,
  { one: string; group: string; link: string }
> = {
  today: { one: "Works today", group: "Works today", link: "Read how" },
  made: { one: "Being made", group: "Being made", link: "Follow the work" },
  idea: { one: "An idea", group: "Ideas", link: "Say that you need it" },
};

export const parts: Part[] = [
  {
    id: "keep",
    name: "Keep",
    state: "today",
    question: "Is everything still there after a long day?",
    text: "What was said is in a file on your computer, word for word. Nothing is deleted from it to make room.",
    page: "/concepts/what-is-kept",
  },
  {
    id: "look-up",
    name: "Look up",
    state: "today",
    question: "Can my agent find what it forgot?",
    text: "It searches the session, reads the message itself, or asks a second reader for an answer.",
    page: "/guides/find-something",
  },
  {
    id: "pi",
    name: "Pi",
    state: "today",
    question: "Does it work in Pi?",
    text: "With one command. The settings have a panel, and large files get a short description.",
    page: "/agents/pi",
  },
  {
    id: "opencode",
    name: "OpenCode",
    state: "today",
    question: "Does it work in OpenCode?",
    text: "In OpenCode v2, as a plugin. In the first version it can't work.",
    page: "/agents/opencode",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    state: "today",
    question: "Does it work in the DeepSeek harness?",
    text: "As a preview, for a harness that is one itself. It was tried with a real model once, and a long session costs more with it.",
    page: "/agents/deepseek",
  },
  {
    id: "earlier",
    name: "Earlier sessions",
    state: "today",
    question: "What did I decide last week?",
    text: "Your agent searches earlier sessions when you ask for it. Nothing comes in by itself.",
    page: "/guides/earlier-sessions",
  },
  {
    id: "repair",
    name: "Repair",
    state: "today",
    question: "What if a summary went wrong?",
    text: "It can be written again at any time, because what it was made of is still there.",
    page: "/guides/repair-summaries",
  },
  {
    id: "engine",
    name: "Your own agent",
    state: "today",
    question: "Can I build it into my own agent?",
    text: "The engine is a package of its own. It knows no agent and no provider, and runs in Node and Bun.",
    page: "/engine/first-loop",
  },
  {
    id: "tool-output",
    name: "Tool output",
    state: "made",
    question: "Can old tool output make room without a model?",
    text: "A short note takes the place of old files and logs, and no request is needed for it. What you and your agent wrote is still summarized by a model.",
    work: 57,
  },
  {
    id: "real-test",
    name: "A real test",
    state: "idea",
    question: "How often does a real model find the right place?",
    text: "The test of today knows which word to search for. One with a real model would show what that is worth in your work.",
    work: 56,
  },
  {
    id: "more-agents",
    name: "Yours?",
    state: "idea",
    question: "Can you support my agent too?",
    text: "It has to let a plugin replace older messages. Codex has nothing for that yet. In Claude Code, a plugin can do it when the session is compacted, but not before each request. Nobody has tried yet whether that is enough for Lossless.",
  },
];
