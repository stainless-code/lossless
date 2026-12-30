---
name: lossless-core
description: "Use when building an agent with lossless-core, or working on the engine: keep every message in LcmStore, have a model write summaries with runCompaction, decide when to replace the old part, give the model tools to search the originals, and implement ModelHost or Reader."
license: MIT
metadata:
  type: core
  library: "lossless-core"
  library_version: "0.3.7"
sources:
  - stainless-code/lossless:packages/core/src/host.ts
  - stainless-code/lossless:packages/core/src/index.ts
  - https://stainless-code.com/lossless/engine/first-loop
---

# A memory with lossless-core

`lossless-core` keeps every message of an agent in a SQLite file, has a model write summaries of the old ones, and searches the originals. It knows no agent and no provider. For the commands in Pi and OpenCode, `pi-lossless` and `opencode-lossless` have skills of their own.

## A first program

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

<!-- page: engine/first-loop#what-each-step-does -->

1. **`ingestEntries`** keeps the messages in a SQLite file. You can hand it the whole session each time: what it has already is skipped.
2. **`runCompaction`** cuts the old messages into parts, and asks your model for a summary of each. They count from `commitRun` on. If your program stops before that, the unfinished ones are thrown away.
3. **`frontier`** gives the summaries that stand for these messages, and `buildSynthetic` makes one message of them. It tells the model that the originals can be looked up.
4. **`grepView`** searches. `#1` in its answer is the summary that stands for this message.

`redactSecrets` masks known keys on the way to a model. The store keeps every message as it was.

<!-- end -->

## What is yours

<!-- page: engine/first-loop#what-is-yours -->

| Yours                                        | From Lossless                                |
| -------------------------------------------- | -------------------------------------------- |
| Your loop, and the requests to your provider | Keeping and searching every message          |
| A number for each message that never changes | Summaries, and which messages they stand for |
| One function that asks a model for a summary | When to replace what                         |
| Running the tools when your model calls them | What the tools answer                        |

The number is the one thing to be careful about. `entryId` has to be the same for the same message, also after a restart.

<!-- end -->

## What to be careful about

1. **Import from `lossless-core` only.** There is one entry, and no path below it is public.
2. **Give the whole session to `ingestEntries` each time.** What it has already is skipped, as long as each message keeps its `entryId`.
3. **Pass `redactSecrets` wherever text goes to a model.** The store keeps keys as they were, and nothing masks them for you.
4. **Close what you open.** `commitRun` makes the summaries of a pass count. Without it, they are thrown away.

### An answer that was cut off

<!-- page: engine/your-model#an-answer-that-was-cut-off -->

If the model stops because it has reached `maxTokens`, return `failed` with `capped: true`, and not the text that you have. Half a summary looks like a whole one, and nobody would notice that something is missing.

Lossless then asks for a shorter one. If that doesn't work either, it cuts the text by a rule and marks it, so that [it can be written again](https://stainless-code.com/lossless/guides/repair-summaries.md).

<!-- end -->

### Three things that go wrong easily

<!-- page: engine/when-to-replace#three-things-that-go-wrong-easily -->

- **One pass at a time.** `kick` comes with each request until the summaries are there. The example keeps the running pass in `pass`, and starts no second one.
- **Don't wait for it.** Send your request while the summaries are written. There is room for that: 70% isn't 100%.
- **Stop after failures.** `shouldKickBoundary` allows three tries, and then one after ten minutes. Without it, a broken model is asked again before each request.

<!-- end -->

### What you have to keep

<!-- page: engine/when-to-replace#what-you-have-to-keep -->

`commitState`, `pinnedModelKey`, `pinnedWindow` and `clampNotified` come back with each answer, and go into the next call. Without them, the beginning would be another one each time.

If your program starts again, begin with `null`. The summaries are in the store, so the next `swap` comes without asking a model.

<!-- end -->

## If you work on the engine itself

`src/host.ts` has the two ports. `ModelHost` says which model there is and asks it. `Reader` is one conversation that looks something up: `begin()` returns a `Reading`, and its `next()` takes results and returns what the model says. No module under `src/` may import an agent SDK, another package than `node:*` and `typebox`, or a file outside of the engine. A test checks that. Why each part is as it is: `docs/engine.md` in the repository.

## A page for each task

Their programs are tested. Copy from there before you write it yourself. Each address is a Markdown file.

<!-- pages -->

- [When the old part is replaced](https://stainless-code.com/lossless/settings/when-to-replace.md): At 70 percent of the window, at a fixed number of tokens, or different for each model. How to choose, and what the second line at 85 does.
- [Which model writes the summaries](https://stainless-code.com/lossless/settings/summary-model.md): Let a small model write the summaries, name a second one for when it fails, and skip the model for tools that only make noise.
- [Where it is kept](https://stainless-code.com/lossless/settings/where-it-is-kept.md): One SQLite file per session, on your computer, readable by you only. What is in the files, what leaves your computer, and how to move the folder.
- [Only search, replace nothing](https://stainless-code.com/lossless/settings/search-only.md): Keep every message and let the model search it, while your agent goes on compacting the way it always did. One setting.
- [The agent forgot something](https://stainless-code.com/lossless/guides/find-something.md): The plan, a port or an error message is gone from the context. What you type, how the model finds it, and how to get the exact words.
- [Find something from an earlier session](https://stainless-code.com/lossless/guides/earlier-sessions.md): Ask for a decision from last week. The model searches earlier sessions and reads one message, and nothing comes in by itself.
- [Large files and noisy tools](https://stainless-code.com/lossless/guides/large-files.md): A log of 60,000 characters fills the context and the summary. What Lossless does with it by itself, and which tools you can tell it to skip.
- [See what it does](https://stainless-code.com/lossless/guides/look-inside.md): See what the model gets at this moment, how full the context is, what the summaries say and what they cost. In Pi and in OpenCode.
- [A summary was cut off](https://stainless-code.com/lossless/guides/repair-summaries.md): When the model for summaries fails, Lossless cuts the text by rule and marks it. How to find these places and write them again.
- [A key ended up in the session](https://stainless-code.com/lossless/guides/secrets.md): The store keeps the key as it was. What is masked on the way to a model, what isn't, and how to remove a session for good.
- [Take a session along](https://stainless-code.com/lossless/guides/another-computer.md): Copy a session's memory, write it out as text, and read it in on another computer, before you have typed the first message there.
- [Clean up old sessions](https://stainless-code.com/lossless/guides/clean-up.md): See which files belong to sessions that are gone, delete them with an export first, and know what no search will find afterwards.
- [Lossless in your own agent](https://stainless-code.com/lossless/engine/first-loop.md): Store messages, write summaries, send less and read the original back. A whole program of about sixty lines that runs without a key.
- [Connect your model](https://stainless-code.com/lossless/engine/your-model.md): Three functions connect the engine to your model. What each must return, what counts as failed, and why a cut answer is never stored.
- [Decide what to send](https://stainless-code.com/lossless/engine/when-to-replace.md): The engine tells you before each request whether to send everything, the summaries, or to start a new pass. With a loop you can copy.
- [Give the model its tools](https://stainless-code.com/lossless/engine/tools.md): Search, inspect and read as tools for your own agent, for this session and for earlier ones, with keys masked on the way out.
- [Test your agent's memory](https://stainless-code.com/lossless/engine/test.md): Write a session of any length with facts you know, run it through your setup, and see whether each one is found again. Without a model.
- [How Lossless works](https://stainless-code.com/lossless/concepts/how-it-works.md): One store with every message, and a shorter view for the model. What happens before each request, and when a model is called.
- [From messages to summaries](https://stainless-code.com/lossless/concepts/summaries.md): How messages become a summary, eight summaries become one, and how each keeps an address that leads back to the exact words.
- [What is kept, and what isn't](https://stainless-code.com/lossless/concepts/what-is-kept.md): Every word is kept, but not every picture, and a summary leaves things out. An honest list for Pi and for OpenCode.
- [How full is the context?](https://stainless-code.com/lossless/concepts/counting.md): Lossless counts characters and compares them with what the provider reports. Why two numbers can differ, and which one decides.
- [The rules behind it](https://stainless-code.com/lossless/concepts/principles.md): Never delete to make room, always name the source, fail towards the agent's own way. What each rule means for your sessions.

<!-- end -->

Every function and type: [https://stainless-code.com/lossless/reference/api](https://stainless-code.com/lossless/reference/api). Everything in one file: [llms-full.txt](https://stainless-code.com/lossless/llms-full.txt).
