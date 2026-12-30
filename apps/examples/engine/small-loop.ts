/** The engine without an agent. The part between the marks is on the home page. */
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
const old = messages.slice(0, 50);
const recent = messages.slice(50);
const [first, last] = [old[0]!.entryId, old.at(-1)!.entryId];
const store = new LcmStore(":memory:");
const llm = makeLlm(
  host,
  {},
  {
    session: "s1",
    span: { firstEntryId: first, lastEntryId: last },
    sink: () => {},
  },
)!;

// #region code
ingestEntries(store, messages);

const { token } = store.openRun();
await runCompaction(store.forRun(token), { span: old }, llm);
store.commitRun(token);

const summaries = store.frontier(first, last);
const { applied } = renderableFrontier(
  summaries,
  1500,
  redactSecrets,
);
const send = [buildSynthetic(applied), ...recent];

const hit = grepView(store, redactSecrets, {
  query: "staging port",
});
// #endregion

const tokens = (texts: readonly string[]): number =>
  texts.reduce((sum, text) => sum + estimateTokens(text), 0);
const before = tokens(messages.map(({ text }) => text));
const after = tokens(
  send.map((message) =>
    "text" in message ? message.text : message.content,
  ),
);
if (!hit.text.includes("48213"))
  throw new Error(`Nothing found: ${hit.text}`);
console.log(
  `${before.toLocaleString("en-US")} tokens became ${after.toLocaleString("en-US")}`,
);
console.log(hit.text);
