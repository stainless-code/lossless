# opencode-lossless

<p align="center">
  <img src="https://stainless-code.com/lossless/icon.svg" alt="Lossless" height="48" />
</p>

**Long sessions in OpenCode v2: the old part becomes short summaries, and your agent can still look up the exact words.**

A model can only read so much at once. When a session gets too long, OpenCode writes a summary and goes on with that, and what the summary leaves out is gone for the model. Lossless keeps the text of the session in a file on your computer. The model gets summaries with numbers, and a search that leads back to the original.

**It asks a model on your account for summaries,** about once for every 3,000 tokens of old messages. OpenCode alone asks less often. In return, later requests get shorter. With many tools, that usually costs more than it saves. It was measured [with a stand-in for the model](https://stainless-code.com/lossless/start/cost), not with a real one.

To pay less, [name a smaller model](https://stainless-code.com/lossless/settings/summary-model), or [keep only the search](https://stainless-code.com/lossless/settings/search-only).

## Install

<!-- page: agents/opencode#install-it -->

It needs OpenCode v2. `opencode --version` says which one you have.

```sh
opencode plugin add opencode-lossless
```

This writes the plugin into `~/.config/opencode/opencode.json`:

`opencode.json`:

```json
{
  "plugins": ["opencode-lossless"]
}
```

There is nothing to set. If OpenCode runs in the background, type `opencode reload`.

It works in sessions that you already have, too. The next request keeps everything since OpenCode last compacted them. What was said before that isn't kept, so install it early, if you can.

<!-- end -->

## See that it works

<!-- page: agents/opencode#see-that-it-works -->

Write something to your agent, wait for the answer, and type `/lossless-status`:

```txt
LCM sidecar status:
ses_teashop: 28 messages, 12 summaries (~/.local/share/opencode/lossless/ses_teashop.sqlite)
```

That is one line for each open session: how many messages are kept, how many summaries were written, and the file.

OpenCode gives a plugin no way to show you a text. So this answer goes to the model as a message, and **each command costs a request**.

<!-- end -->

## Ask for something it forgot

<!-- page: agents/opencode#ask-for-something-it-forgot -->

Write it as you would to a colleague, and say that it was earlier:

```text
Look it up in our session: which port did we give staging, and why?
```

Your agent then searches with a tool called `lcm_grep`, and gets your own message back, word for word. If it answers without looking, name the tool: "Use `lcm_grep`." And give it words that were in the message, two or three rather than a whole sentence. [The agent forgot something](https://stainless-code.com/lossless/guides/find-something) has more of this.

<!-- end -->

## What happens at 70 percent

<!-- page: agents/opencode#what-happens-at-70-percent -->

Up to there, Lossless replaces nothing. But it writes some summaries earlier, and those are requests to a model.

OpenCode prepares a summary before the context is full. With a context of 128,000 tokens, that is a bit under half, and with a larger one it is later. Lossless writes its summaries at that moment, and OpenCode leaves out its own request. They are kept, and used at 70 percent.

They can still cost more than the one request of OpenCode: they are several small ones, and those can't use the cache of your provider. To pay less, [name a smaller model](https://stainless-code.com/lossless/settings/summary-model).

From 70 percent on, Lossless writes them in the background, while you go on. When they are ready, the next request has them in place of the old part. About 20,000 tokens at the end stay as they are. The model gets a number for each summary, and a note that it can look things up.

Lossless compares with the size that OpenCode knows for your model. If OpenCode knows none, it takes 128,000 tokens, and you can [set the right number](https://stainless-code.com/lossless/settings/when-to-replace#when-the-size-is-unknown).

### And OpenCode's own compaction?

It still works. When it comes first, OpenCode takes the summaries of Lossless instead of writing its own. If Lossless is still writing them, it waits for that. Each compaction gets a new text from all summaries of the session, so it doesn't grow with every one.

If a summary can't be written, for example because your limit is reached, OpenCode writes its own. At the next compaction, Lossless takes over again. It keeps OpenCode's text in front until it has summaries of all messages behind it.

Three cases are different:

- **A session that version 0.1.12 or older had left to OpenCode.** Lossless takes it over again, but OpenCode's last summary stays in front for good. Nobody can tell afterwards whether everything in it is in the store.
- **OpenCode has compacted while the plugin was off.** That text stays, too, for the same reason. Don't go back to version 0.1.12 in such a session: each of its compactions adds to the text in front, and that part stays for good.
- **The provider of your model compacts the session itself.** Then there is no text to go on from, and Lossless leaves it alone. The search still works.

You can also have the summaries written now, and not at 70 percent, with `/lossless-pass`.

<!-- end -->

## What it doesn't do

<!-- page: start/introduction#what-it-doesnt-do -->

- **It doesn't make the context larger.** The model reads as much as before, and gets the rest when it asks.
- **It doesn't promise a smaller bill.** Summaries are requests to a model. With many tools, a session cost more than without Lossless. A chat cost about the same. [What it costs](https://stainless-code.com/lossless/start/cost) has the numbers.
- **It doesn't remember for you between sessions.** A new session starts empty. The model can [search earlier ones](https://stainless-code.com/lossless/guides/earlier-sessions), when you ask for it.
- **It doesn't keep everything in OpenCode.** Pictures and thinking aren't there, and neither is what OpenCode had compacted before you installed Lossless. [What is kept, and what isn't](https://stainless-code.com/lossless/concepts/what-is-kept) is the whole list.

<!-- end -->

## Take it out again

<!-- page: agents/opencode#take-it-out-again -->

```sh
opencode plugin remove opencode-lossless
```

OpenCode writes its own summaries again. If it has compacted a session with the ones of Lossless, those stay in that session. The files of Lossless stay in `~/.local/share/opencode/lossless` until you delete this folder. On Windows, it is in `%LOCALAPPDATA%\opencode\lossless`.

<!-- end -->

## Read on

- [Lossless in OpenCode](https://stainless-code.com/lossless/agents/opencode): this, and what you can change
- [All commands](https://stainless-code.com/lossless/reference/opencode-commands) and [all settings](https://stainless-code.com/lossless/reference/opencode-settings)
- [When the old part is replaced](https://stainless-code.com/lossless/settings/when-to-replace) and [which model writes the summaries](https://stainless-code.com/lossless/settings/summary-model)
- [Where it is kept, and who can read it](https://stainless-code.com/lossless/settings/where-it-is-kept)
- [What it costs](https://stainless-code.com/lossless/start/cost), with numbers
- [Questions and problems](https://stainless-code.com/lossless/help)
- [Compare](https://stainless-code.com/lossless/compare), [roadmap](https://stainless-code.com/lossless/roadmap) and [changelog](https://stainless-code.com/lossless/changelog)

For coding agents, the package has a skill in `skills/opencode-lossless`, and every page of the site is there as Markdown: [llms.txt](https://stainless-code.com/lossless/llms.txt).

Before version 1.0, a minor version can change a name or a behaviour. [Update, and go back](https://stainless-code.com/lossless/reference/updating).

## Credits

- **Lossless Context Management (LCM)**, the algorithmic specification this
  package implements: "Lossless Context Management", Clint Ehrlich and
  Theodore Blackman, Voltropy PBC, <https://papers.voltropy.com/LCM>.
- **"Smart zone"**, the framing that model quality degrades at a token
  budget, not at the context-window limit, Matt Pocock, AI Coding
  Dictionary, <https://www.aihero.dev/ai-coding-dictionary/smart-zone>.
- All code is an original implementation written from the paper's spec.

MIT licence. [Source on GitHub](https://github.com/stainless-code/lossless/tree/main/packages/opencode)
