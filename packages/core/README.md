# lossless-core

<p align="center">
  <img src="https://stainless-code.com/lossless/icon.svg" alt="Lossless" height="48" />
</p>

**A memory for an agent that you build yourself: old messages become short summaries, and your model can look up the exact words.**

It keeps every message in a SQLite file, has your model write summaries of the old ones, and searches the originals. It knows no agent and no provider: you give it one function that asks a model. [`pi-lossless`](https://www.npmjs.com/package/pi-lossless) and [`opencode-lossless`](https://www.npmjs.com/package/opencode-lossless) are built with it.

## Install

```sh
npm install lossless-core
```

<!-- page: reference/imports#what-they-need -->

|          | Needs          | Tested with |
| -------- | -------------- | ----------- |
| Node     | 22.19 or later | 26          |
| Bun      | 1.4 or later   | 1.5.0       |
| Pi       |                | 1.12.0      |
| OpenCode | Version 2      | 2.7.0       |

Lossless uses the SQLite that Node and Bun bring along, and that is why older versions don't work. Nothing has to be compiled.

<!-- end -->

## A first program

It runs without a key, because a stand-in answers for the model:

<!-- example: engine/first-loop.ts -->

`first-loop.ts`:

```ts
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
const messages: IngestibleEntry[] = Array.from({ length: 60 }, (_, n) => ({
  entryId: `m${n}`,
  role: n % 2 ? "assistant" : "user",
  text: n === 7 ? "Staging runs on port 48213." : `Message ${n}. ${"More words. ".repeat(120)}`,
  timestamp: n,
}));

// 1. Keep every message.
const store = new LcmStore("session.db");
ingestEntries(store, messages);

// 2. Write summaries of the old ones.
const old = messages.slice(0, 50);
const span = { firstEntryId: "m0", lastEntryId: "m49" };
const llm = makeLlm(host, {}, { session: "s1", span, sink: () => {} });
const { token } = store.openRun();
await runCompaction(store.forRun(token), { span: old }, llm!, {
  redact: redactSecrets,
});
store.commitRun(token);

// 3. Send the summaries and the last ten messages.
const summaries = store.frontier(span.firstEntryId, span.lastEntryId);
const { applied } = renderableFrontier(summaries, 1500, redactSecrets);
const send = [buildSynthetic(applied).content, ...messages.slice(50).map(({ text }) => text)];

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
```

<!-- end -->

Run it with `node first-loop.ts` or `bun first-loop.ts`:

<!-- example: output/engine/first-loop.txt -->

```txt
21424 tokens became 3804
Found 1 match(es):
[m7] (assistant) #1 Staging runs on port 48213.
```

<!-- end -->

<!-- page: engine/first-loop#what-each-step-does -->

1. **`ingestEntries`** keeps the messages in a SQLite file. You can hand it the whole session each time: what it has already is skipped.
2. **`runCompaction`** cuts the old messages into parts, and asks your model for a summary of each. They count from `commitRun` on. If your program stops before that, the unfinished ones are thrown away.
3. **`frontier`** gives the summaries that stand for these messages, and `buildSynthetic` makes one message of them. It tells the model that the originals can be looked up.
4. **`grepView`** searches. `#1` in its answer is the summary that stands for this message.

`redactSecrets` masks known keys on the way to a model. The store keeps every message as it was.

<!-- end -->

## What is yours

<!-- page: engine/first-loop#what-is-yours -->

| Yours                                        | From Lossless                                                                      |
| -------------------------------------------- | ---------------------------------------------------------------------------------- |
| Your loop, and the requests to your provider | Keeping and searching every message                                                |
| A number for each message that never changes | Summaries, and which messages they stand for                                       |
| One function that asks a model for a summary | [When to replace what](https://stainless-code.com/lossless/engine/when-to-replace) |
| Running the tools when your model calls them | [What the tools answer](https://stainless-code.com/lossless/engine/tools)          |

The number is the one thing to be careful about. `entryId` has to be the same for the same message, also after a restart.

<!-- end -->

## Read on

- [Connect your model](https://stainless-code.com/lossless/engine/your-model)
- [When to replace what](https://stainless-code.com/lossless/engine/when-to-replace): a memory that you can copy
- [Give the model its tools](https://stainless-code.com/lossless/engine/tools)
- [Test your setup](https://stainless-code.com/lossless/engine/test)
- [Every function and type](https://stainless-code.com/lossless/reference/api)
- [Changelog](https://stainless-code.com/lossless/changelog)

For coding agents, the package has a skill in `skills/lossless-core`, and every page of the site is there as Markdown: [llms.txt](https://stainless-code.com/lossless/llms.txt).

Before version 1.0, a minor version can change a name or a behaviour. [Update, and go back](https://stainless-code.com/lossless/reference/updating).

## Credits

- **Lossless Context Management (LCM)**, the paper that describes the idea: "Lossless Context Management", Clint Ehrlich and Theodore Blackman, Voltropy PBC, <https://papers.voltropy.com/LCM>.
- All code is an original implementation written from the paper.

MIT licence. [Source on GitHub](https://github.com/stainless-code/lossless/tree/main/packages/core)
