import { agents, engine } from "../../agents.ts";
import type { Agent as ListedAgent } from "../../agents.ts";

/**
 * What a release means for the person who updates, in a few words. The points come from its
 * page in `content/changelog`. A release without an entry here takes its description.
 */
export type Agent = (typeof agents)[number]["id"] | "core";

export interface Step {
  /** Only for who uses this. */
  for?: Agent;
  text: string;
}
export interface Note {
  headline: string;
  /** What to do or to know when you come from an older version. */
  before?: readonly Step[];
  /** Numbers that came out with it and were replaced on the same day. */
  also?: Partial<Record<Agent, readonly string[]>>;
}

/** What people have installed, and how they get the newest one. */
export const AGENTS = Object.fromEntries(
  [...agents, engine].map((agent) => [agent.id, agent]),
) as unknown as Record<Agent, ListedAgent>;

/** It was published and couldn't start. The next number came half an hour later. */
export const BROKEN = "opencode 0.1.11";

export const NOTES: Readonly<Record<string, Note>> = {
  "0.3.8": {
    headline: "Forks and short runs keep the summaries you paid for",
    before: [
      {
        for: "pi",
        text: "Does a script of yours run `pi -p` with a time limit? It can take up to 20 seconds longer to end, when summaries are being written.",
      },
    ],
  },
  "0.3.7": {
    headline: "After a restart, a long session is not sent whole again",
  },
  "0.3.6": {
    headline: "The packages name the code of others that they contain",
  },
  "0.3.5": {
    headline: "A clean-up asks you to look first",
    before: [
      {
        for: "pi",
        text: "Type `/lcm gc` first. Only after that list does `/lcm gc --apply` delete something.",
      },
      {
        for: "opencode",
        text: "Type `/lossless-gc` first. Only after that list does `/lossless-gc --apply` delete something. With `--session` and its number, it needs no list.",
      },
    ],
  },
  "0.3.4": {
    headline: "A summary says what no model has read",
    also: { opencode: ["0.1.13"] },
    before: [
      {
        for: "opencode",
        text: "The next compaction asks for more summaries than usual, once.",
      },
      {
        for: "opencode",
        text: "In a session that Lossless had already left, the last summary of OpenCode stays in front for good. It doesn’t grow.",
      },
    ],
  },
  "0.3.3": {
    headline: "Long sessions in Pi keep their older summaries",
    also: { opencode: ["0.1.11"] },
    before: [
      {
        for: "pi",
        text: "In a long session, the next compaction can ask for more summaries than usual.",
      },
      {
        for: "pi",
        text: "If `/lcm status` speaks of cut text, repair it with `/lcm heal --apply`. Without `--apply`, it says how many requests that takes.",
      },
      {
        for: "opencode",
        text: "If `/lossless-status` speaks of cut text, repair it with `/lossless-heal --apply`. Without `--apply`, it says how many requests that takes.",
      },
    ],
  },
  "0.3.2": {
    headline: "A long session in Pi opens quickly after you install Lossless",
  },
  "0.3.1": { headline: "OpenCode asks for fewer summaries, and waits less" },
  "0.3.0": {
    headline: "A search reaches 300 earlier sessions, and finds parts of words",
    before: [
      {
        for: "opencode",
        text: "A search with `sessions` leaves out other projects now. For all of them, there is `all_sessions`.",
      },
      {
        text: "A search by `pattern` can take longer in a long session, because all of it is masked first.",
      },
      {
        for: "core",
        text: "`searchSessions` answers with `stopped`, `readInFull` and `textStopped` in place of `truncated`, and looks into the text only when you give it `redact`. `listSessions` lists all sessions, unless you give it a `limit`.",
      },
    ],
  },
  "0.2.2": {
    headline: "Old messages are replaced again on some versions of Node",
  },
  "0.2.1": { headline: "Backups work on a Mac again" },
  "0.2.0": {
    headline: "The old part is replaced in time, and cleaning up is safe",
    before: [
      {
        for: "pi",
        text: "Don’t use `/lcm gc --apply` before you update. It could delete the stores of sessions that you still have.",
      },
      {
        for: "pi",
        text: "`/lcm report` counts only this session. `/lcm report --all` counts all of them.",
      },
      {
        for: "opencode",
        text: "Don’t use `/lossless-gc --apply` before you update. It could delete the stores of sessions that you still have.",
      },
      {
        for: "opencode",
        text: "If you have set `summarizer`, your summaries come from that model now, and so does their cost.",
      },
      {
        for: "opencode",
        text: "If Lossless was installed in the middle of a session, the next request puts its messages in the right order. That can cost a few summaries, once.",
      },
      {
        for: "pi",
        text: "Old stores don’t go away by themselves. A clean-up keeps a store until you have used its session with this version.",
      },
      {
        for: "opencode",
        text: "Old stores don’t go away by themselves. A clean-up keeps a store until you have used its session with this version.",
      },
      {
        for: "core",
        text: "`applyContextPolicy` takes `rowsOf` and `holders` in place of `spanBounds`. `retentionPlan` replaces `retentionCandidates`. `checkIntegrity` takes only the store, and `SESSION_HEADER_CAP` is gone.",
      },
    ],
  },
  "0.1.6": { headline: "Up to four summaries are written at once" },
  "0.1.5": {
    headline: "Pi shows the right percentage after the old part was replaced",
  },
  "0.1.4": { headline: "The engine can be loaded in Bun" },
  "0.1.3": {
    headline: "Noisy tools can skip the model, and a search can be narrowed",
    before: [
      {
        for: "opencode",
        text: "The files are in one folder for all projects now, and Lossless doesn’t move the old ones. [How to take them along](/reference/updating#opencode-from-before-013).",
      },
    ],
  },
  "0.1.2": { headline: "A guide for your coding agent, in each package" },
  "0.1.1": {
    headline: "Lossless works in OpenCode v2",
    before: [
      {
        for: "pi",
        text: "Stores get another form. Each session does that by itself when you open it, and `/lcm migrate --apply` does it for all.",
      },
    ],
  },
  "0.1.0": { headline: "The first release, for Pi and for your own agent" },
};
