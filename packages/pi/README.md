# pi-lossless

<p align="center">
  <img src="https://stainless-code.com/lossless/icon.svg" alt="Lossless" height="48" />
</p>

**Long sessions in Pi: the old part becomes short summaries, and your agent can still look up the exact words.**

A model can only read so much at once. When a session gets too long, Pi writes a summary and goes on with that, and what the summary leaves out is gone for the model. Lossless keeps every message in a file on your computer. The model gets summaries with numbers, and a search that leads back to the original.

**It asks a model on your account for summaries,** about once for every 3,000 tokens of old messages. Pi alone asks less often. In return, later requests get shorter. With many tools, that usually costs more than it saves. It was measured [with a stand-in for the model](https://stainless-code.com/lossless/start/cost), not with a real one.

To pay less, [name a smaller model](https://stainless-code.com/lossless/settings/summary-model), or [keep only the search](https://stainless-code.com/lossless/settings/search-only).

When Pi ends in the middle of this, the finished summaries are kept. `pi -p` waits for the others after
its answer, for 20 seconds at most.

## Install

<!-- page: agents/pi#install-it -->

```sh
pi install npm:pi-lossless
```

Then start Pi again. There is nothing to set.

It works in sessions that you already have, too. Open an old one, and Lossless reads all of it. In a test run with 2,000 messages, that took less than a second.

<!-- end -->

## See that it works

<!-- page: agents/pi#see-that-it-works -->

Write something to your agent and wait for the answer. A line above your input now counts along: `lcm: 6 msgs · 0 summaries · 188 KB`. For more, type `/lcm status`:

```txt
LCM: 6 messages, 0 summaries, 220 KB
projection: none
context: 15% of 128.0k
thresholds: swap 70% / recut 85%
window: 128.0k (Pi's belief, uncorrected)
```

| Line               | What it says                                                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LCM`              | How much is kept so far. Before the first answer, it says that there is no store yet.                                                                                           |
| `projection: none` | Nothing has been replaced. That is right until the context is 70% full.                                                                                                         |
| `context`          | How full the context of your model is.                                                                                                                                          |
| `thresholds`       | At 70%, the old part is replaced. At 85%, it is cut again, further on.                                                                                                          |
| `window`           | The size of the context, as Pi knows it. `Pi's belief, uncorrected` means that no provider has named another one. When one names a smaller size, it stands here, and it counts. |

LCM is the short form of lossless context management. You meet it in the names of commands and tools.

<!-- end -->

## Ask for something it forgot

<!-- page: agents/pi#ask-for-something-it-forgot -->

Write it as you would to a colleague, and say that it was earlier:

```text
Look it up in our session: which port did we give staging, and why?
```

Your agent then searches with a tool called `lcm_grep`. For the words `staging port`, it gets this back:

```txt
Found 1 match(es):
[86b7cece] (user) #5 Staging runs on port 48213, the old shop still has 5432.
```

That is your own message, word for word, and not a summary of it. `#5` is the summary that stands for it.

If the agent answers without looking, name the tool: "Use `lcm_grep`." And give it words that were in the message. All of them have to be in the same one, so two or three find more than a whole sentence. [The agent forgot something](https://stainless-code.com/lossless/guides/find-something) has more of this.

<!-- end -->

## What happens at 70 percent

<!-- page: agents/pi#what-happens-at-70-percent -->

Up to there, Pi works as it always does, and Lossless only writes along.

Then it writes summaries in the background, while you go on. When they are ready, the next request has them in place of the old part. About 20,000 tokens at the end stay as they are. In the session of this page, that was:

```txt
before: 93,245 tokens, 73% of the context
after:  36,342 tokens, 28% of the context
```

This is what the model gets in place of the first 24 messages:

```txt
[LCM session memory: earlier conversation is compacted into the summaries below. Originals are recoverable verbatim: lcm_expand_query(query, prompt) reads them from the store, lcm_grep(query) finds them.

[lcm:summary #18 depth 1 span cd3d4eb4..19c79ca7]
Goal: the new payment service.
An order is paid in one call, in src/checkout/pay.ts.
The new payment service needs two calls: reserve, then take.
The tests go to staging.
The tests use the staging database, through src/db/pool.ts.
src/db/health.ts checks the connection before each test.

…

[lcm:summary #19 depth 1 span b09b50f3..d8fb3b5f]
A rule for refunds.
Refunds are made in src/refunds/refund.ts.
Decision: no order is refunded twice. Support is asked first.
A test is off by one.
The checkout test was wrong by one cent.
Fixed: src/money/round.ts cut off half a cent.

…

[lcm:summary #17 depth 0 span 3310c60f..3310c60f]
It rounds now.
```

Summary 18 was made of eight smaller ones. `#5`, from the search above, is one of them.

`…` stands for lines about [parts of files that no model has read](https://stainless-code.com/lossless/concepts/summaries#when-a-message-is-very-long). The first lines tell the model that it can look things up. Each summary has a number, and the first and the last message that it stands for. `depth 1` means that it was made of smaller summaries.

The conversation on your screen stays as it is, and this changes nothing in Pi's session file. `/lcm status` shows that it happened:

```txt
LCM: 40 messages, 19 summaries, 640 KB
projection: pinned at cut 24 (applied at 79%)
context: 28% of 128.0k
thresholds: swap 70% / recut 85%
window: 128.0k (Pi's belief, uncorrected)
```

`pinned at cut 24` means that 24 messages are replaced. This part stays the same from one request to the next, until the context reaches 85%. From version 0.1.18 on, that is so after a restart of Pi, too.

### And Pi's own compaction?

It still works, with `/compact` and by itself when the context is nearly full. Pi then takes the summaries of Lossless instead of writing its own, and writes them into its session file. If a summary is missing and can't be written, Pi writes its own, and a message tells you. That text stays in front until Lossless has summaries of all messages behind it. They are written along with the next compactions.

That was tried in the real Pi: a provider refused every request of the first compaction with a `429`, and after that the model saw all 40 messages again.

This goes on over any number of compactions. Up to version 0.1.13, older summaries were lost from the context after several of them. [Update](https://stainless-code.com/lossless/reference/updating#pi-from-before-0114), and the next compaction puts them back.

<!-- end -->

## What it doesn't do

<!-- page: start/introduction#what-it-doesnt-do -->

- **It doesn't make the context larger.** The model reads as much as before, and gets the rest when it asks.
- **It doesn't promise a smaller bill.** Summaries are requests to a model. With many tools, a session cost more than without Lossless. A chat cost about the same. [What it costs](https://stainless-code.com/lossless/start/cost) has the numbers.
- **It doesn't remember for you between sessions.** A new session starts empty. The model can [search earlier ones](https://stainless-code.com/lossless/guides/earlier-sessions), when you ask for it.

<!-- end -->

## Remove it

<!-- page: agents/pi#remove-it -->

```sh
pi remove npm:pi-lossless
```

Pi writes its own summaries again. If it has compacted a session with the ones of Lossless, those stay in that session. The files of Lossless stay, too, in case you come back. To delete them, [remove everything](https://stainless-code.com/lossless/guides/remove#delete-everything).

<!-- end -->

## Read on

- [Lossless in Pi](https://stainless-code.com/lossless/agents/pi): this, and what else changes
- [All commands](https://stainless-code.com/lossless/reference/pi-commands) and [all settings](https://stainless-code.com/lossless/reference/pi-settings)
- [When the old part is replaced](https://stainless-code.com/lossless/settings/when-to-replace) and [which model writes the summaries](https://stainless-code.com/lossless/settings/summary-model)
- [Where it is kept, and who can read it](https://stainless-code.com/lossless/settings/where-it-is-kept)
- [What it costs](https://stainless-code.com/lossless/start/cost), with numbers
- [Questions and problems](https://stainless-code.com/lossless/help)
- [Compare](https://stainless-code.com/lossless/compare), [roadmap](https://stainless-code.com/lossless/roadmap) and [changelog](https://stainless-code.com/lossless/changelog)

For coding agents, the package has a skill in `skills/pi-lossless`, and every page of the site is there as Markdown: [llms.txt](https://stainless-code.com/lossless/llms.txt).

Before version 1.0, a minor version can change a name or a behaviour. [Update, and go back](https://stainless-code.com/lossless/reference/updating).

## Credits

- **Lossless Context Management (LCM)**, the algorithmic specification this
  package implements: "Lossless Context Management", Clint Ehrlich and
  Theodore Blackman, Voltropy PBC, <https://papers.voltropy.com/LCM>.
- **"Smart zone"**, the framing that model quality degrades at a token
  budget, not at the context-window limit, Matt Pocock, AI Coding
  Dictionary, <https://www.aihero.dev/ai-coding-dictionary/smart-zone>.
- All code is an original implementation written from the paper's spec.

MIT licence. [Source on GitHub](https://github.com/stainless-code/lossless/tree/main/packages/pi)
