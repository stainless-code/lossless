/** A model that needs no key, and a session to try things with. */
import type { IngestibleEntry, ModelHost } from "lossless-core";

const model = {
  key: "stand-in/small",
  reasoning: false,
  model: "small",
};

export const standIn: ModelHost<string> = {
  notices: { kind: "none" },
  session: () => model,
  find: () => undefined,
  complete: async (_, { prompt }) => ({
    outcome: "answer",
    text: `A summary of ${prompt.length} characters.`,
    stop: "stop",
    usage: undefined,
  }),
};

/** Message 7 says something that matters later, all others are 370 tokens long. */
export const messageAt = (n: number): IngestibleEntry => ({
  entryId: `m${n}`,
  role: n % 2 ? "assistant" : "user",
  text:
    n === 7
      ? "Staging runs on port 48213."
      : `Message ${n}. ${"More words. ".repeat(120)}`,
  timestamp: n,
});
