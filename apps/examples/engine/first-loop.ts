import {
  buildSynthetic,
  estimateTokens,
  grepView,
  ingestEntries,
  LcmStore,
  makeLlm,
  redactSecrets,
  renderableFrontier,
  runCompaction,
} from "lossless-core";
import type { IngestibleEntry, ModelHost } from "lossless-core";

// A stand-in for your model. It needs no key, and says very little.
const model = {
  key: "stand-in/small",
  reasoning: false,
  model: "small",
};
const host: ModelHost<string> = {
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

// A session of 60 messages. Message 7 matters later.
const messages: IngestibleEntry[] = Array.from(
  { length: 60 },
  (_, n) => ({
    entryId: `m${n}`,
    role: n % 2 ? "assistant" : "user",
    text:
      n === 7
        ? "Staging runs on port 48213."
        : `Message ${n}. ${"More words. ".repeat(120)}`,
    timestamp: n,
  }),
);

// 1. Keep every message.
const store = new LcmStore("session.db");
ingestEntries(store, messages);

// 2. Write summaries of the old ones.
const old = messages.slice(0, 50);
const span = { firstEntryId: "m0", lastEntryId: "m49" };
const llm = makeLlm(
  host,
  {},
  { session: "s1", span, sink: () => {} },
);
const { token } = store.openRun();
await runCompaction(store.forRun(token), { span: old }, llm!, {
  redact: redactSecrets,
});
store.commitRun(token);

// 3. Send the summaries and the last ten messages.
const summaries = store.frontier(
  span.firstEntryId,
  span.lastEntryId,
);
const { applied } = renderableFrontier(
  summaries,
  1500,
  redactSecrets,
);
const send = [
  buildSynthetic(applied).content,
  ...messages.slice(50).map(({ text }) => text),
];

// 4. Find the original again.
const hit = grepView(store, redactSecrets, {
  query: "staging port",
});

const count = (texts: string[]): number =>
  texts.reduce((sum, text) => sum + estimateTokens(text), 0);
const all = count(messages.map(({ text }) => text));
console.log(`${all} tokens became ${count(send)}`);
console.log(hit.text);
store.close();
