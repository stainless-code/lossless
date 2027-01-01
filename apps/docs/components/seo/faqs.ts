export interface Faq {
  question: string;
  /** Markdown with links and code. */
  answer: string;
  /** The agent, when it is about one of them only. The other one's skill leaves it out. */
  about?: "Pi" | "OpenCode" | "DeepSeek";
  /** For a person only, or the rest of the skill says it already. */
  notInSkills?: true;
}

/** The questions of the help page: there, for agents, and as FAQ data for search engines. */
export const FAQS: readonly Faq[] = [
  {
    question: "Why has nothing been replaced yet?",
    answer:
      "The context isn’t full enough. Up to 70% of it, Lossless replaces nothing, and `/lcm status` in Pi says `projection: none`. It says so for one more request after that, because the summaries have to be written first. If you want it earlier, [move the line](/settings/when-to-replace).",
  },
  {
    question: "What does “no store for this session yet” mean?",
    about: "Pi",
    answer:
      "Nothing has been said in this session, so there is nothing to keep. Write something and wait for the answer. If the message stays, Pi was started without a session file, for example with `--no-session`.",
  },
  {
    question: "Why does the search find nothing?",
    notInSkills: true,
    answer:
      "All words have to be in the same message, so a whole question rarely finds something. Two or three words that were really used do. Ask your agent to “search for `staging port`”. [The agent forgot something](/guides/find-something) has more ways.",
  },
  {
    question: "The agent answers from memory and doesn’t look. What can I do?",
    notInSkills: true,
    answer:
      "Tell it to look: “Use `lcm_grep`, the exact words matter.” The model knows that it has the tool, but it decides by itself when to use it. If you need that often, write the sentence into the instructions of your project.",
  },
  {
    question: "What does “(clamped)” mean?",
    answer:
      "Your numbers don’t fit the context of this model. The old part is replaced at 90% at the latest, and again at 95% at the latest. If you asked for more, Lossless took these. [When the old part is replaced](/settings/when-to-replace) shows what your numbers come to.",
  },
  {
    question: "Pi says “lcm.json ignored …” when it starts. What now?",
    notInSkills: true,
    about: "Pi",
    answer:
      "A key in your settings is misspelled, or has a value that it can’t have. The message names it. Everything else in the file counts, and a copy of your file is beside it, with `.corrupt` at the end. [Settings in Pi](/reference/pi-settings) has every key with its range.",
  },
  {
    question: "Why does it say that a summary is only cut text?",
    answer:
      "An older version put cut text there, because the model for the summaries didn’t answer. The model doesn’t see most of these messages, but they are stored. [A repair](/guides/repair-summaries) writes the summaries again. It first tells you how many requests that takes.",
  },
  {
    question: "Pi says that the store may be damaged. What now?",
    notInSkills: true,
    about: "Pi",
    answer:
      "The messages are still stored and found. What is missing is which files they show, so the summaries can’t name these. For a clean file, close Pi, move the one that the message names to another place, with those that end in `-wal` and `-shm`, and open the session again. Lossless reads it anew, and the summaries have to be written again. What you brought in with `/lcm import` isn’t in the clean one.",
  },
  {
    question: "Why does a command in OpenCode answer through the model?",
    notInSkills: true,
    about: "OpenCode",
    answer:
      "OpenCode gives a plugin no way to show you a text. So the answer goes to the model as a message, and the model repeats it. That costs one request for each command.",
  },
  {
    question: "Why does OpenCode stand still for minutes?",
    about: "OpenCode",
    answer:
      "Perhaps the model that writes the summaries doesn’t answer. OpenCode waits 5 minutes for it, with some models longer, and Lossless asks it once more. `/lossless-report` then has a line `no answer`. Name [another model](/settings/summary-model#name-a-small-one), or [make the wait shorter](/settings/summary-model#when-it-never-answers-in-opencode).",
  },
  {
    question: "Does it work in the first version of OpenCode?",
    notInSkills: true,
    about: "OpenCode",
    answer:
      "No. It needs OpenCode v2, whose plugins can change what goes to the model. `opencode --version` says which one you have.",
  },
  {
    question: "Does it work in the DeepSeek harness?",
    about: "DeepSeek",
    answer:
      "Yes, with `deepseek-lossless`, a plugin for `dsh` 0.4.0. It keeps every message of a session, writes the summaries when the harness compacts, and gives your agent the tools to read what was taken out. [Lossless in the DeepSeek harness](/agents/deepseek) shows how to install it, what it costs, and how it was tested.",
  },
  {
    question: "Why does a compaction in `dsh` take so long?",
    about: "DeepSeek",
    answer:
      "The newest messages are summarized only then, and you wait for that. In the one run with a real model, it took 41, 45 and 31 seconds. What is older is summarized while you go on. [How long you wait](/agents/deepseek#how-long-you-wait) says from when.",
  },
  {
    question: "Why did `dsh` write a summary itself?",
    about: "DeepSeek",
    answer:
      "Lossless never hands over a summary with a hole in it. When one can’t be written, or too much is missing at once, the harness writes its own, as without the plugin. `/lcm status` says who wrote which. Your messages are kept either way.",
  },
  {
    question: "Does Lossless change my session?",
    answer:
      "Not by itself. It keeps a copy in a file of its own. But when your agent compacts, by itself or because you say so, it takes the summaries of Lossless and writes them into its session, as it does with its own. Those stay there, also when you take Lossless out.",
  },
  {
    question: "Does anything leave my computer?",
    answer:
      "Lossless sends nothing anywhere by itself. The summaries are written by the model that you use anyway, or by the one that you name, so they get parts of your session. Known kinds of keys are masked before that. [Where it is kept](/settings/where-it-is-kept) has the details.",
  },
  {
    question: "Can I delete the files of Lossless?",
    answer:
      "In Pi, yes, except for what you brought in with `/lcm import`. Lossless reads the session again when you open it, and only the summaries have to be written anew. In OpenCode, no: there, these files are the only place that Lossless can read from. What came before OpenCode’s last compaction when you installed Lossless isn’t in them either way.",
  },
  {
    question: "What does `aged-unstored` in `metrics.jsonl` mean?",
    about: "OpenCode",
    answer:
      "In OpenCode, a part of the session isn’t in the store yet, so it can’t be replaced. This happens when Lossless was installed in the middle of a session. It adds what is missing before the next request.",
  },
];
