# Lossless

<p align="center">
  <img src="https://stainless-code.com/lossless/icon.svg" alt="Lossless" height="48" />
</p>

**Long sessions in Pi and OpenCode: the old part becomes short summaries, and your agent can still look up the exact words.**

A model can only read so much at once. When a session gets too long, the agent writes a summary and goes on with that, and what the summary leaves out is gone for the model. Lossless keeps the text of the session in a file on your computer. The model gets summaries with numbers, and a search that leads back to the original.

**[Read the docs](https://stainless-code.com/lossless)** · [Compare](https://stainless-code.com/lossless/compare) · [Roadmap](https://stainless-code.com/lossless/roadmap) · [Changelog](https://stainless-code.com/lossless/changelog)

## Install

| For                       | Package                                  | Install                                          | How it works there                                                                      |
| ------------------------- | ---------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Pi                        | [`pi-lossless`](packages/pi)             | `pi install npm:pi-lossless`                     | [Lossless in Pi](https://stainless-code.com/lossless/agents/pi)                         |
| OpenCode v2               | [`opencode-lossless`](packages/opencode) | `opencode plugin add opencode-lossless`          | [Lossless in OpenCode](https://stainless-code.com/lossless/agents/opencode)             |
| DeepSeek harness, preview | [`deepseek-lossless`](packages/deepseek) | `dsh plugin --profile web add deepseek-lossless` | [Lossless in the DeepSeek harness](https://stainless-code.com/lossless/agents/deepseek) |
| An agent that you build   | [`lossless-core`](packages/core)         | `npm install lossless-core`                      | [Your first loop](https://stainless-code.com/lossless/engine/first-loop)                |

## What that looks like

<!-- page: start/introduction#what-that-looks-like -->

In a session about a tea shop, somebody wrote this in the morning:

> Staging runs on port 48213, the old shop still has 5432.

By noon, the context was full. This is what the model got from then on:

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

The port isn't there. (`…` stands for lines about [parts of files that no model has read](https://stainless-code.com/lossless/concepts/summaries#when-a-message-is-very-long).) Then somebody asked for it, the model searched for `staging port`, and this came back:

```txt
Found 1 match(es):
[86b7cece] (user) #5 Staging runs on port 48213, the old shop still has 5432.
```

That is the message itself, word for word. The session was made up for this page, and Pi and Lossless are real.

<!-- end -->

## What it doesn't do

<!-- page: start/introduction#what-it-doesnt-do -->

- **It doesn't make the context larger.** The model reads as much as before, and gets the rest when it asks.
- **It doesn't promise a smaller bill.** Summaries are requests to a model. With many tools, a session cost more than without Lossless. A chat cost about the same. [What it costs](https://stainless-code.com/lossless/start/cost) has the numbers.
- **It doesn't remember for you between sessions.** A new session starts empty. The model can [search earlier ones](https://stainless-code.com/lossless/guides/earlier-sessions), when you ask for it.
- **It doesn't keep everything in OpenCode.** Pictures and thinking aren't there, and neither is what OpenCode had compacted before you installed Lossless. [What is kept, and what isn't](https://stainless-code.com/lossless/concepts/what-is-kept) is the whole list.

<!-- end -->

## Work on Lossless

`lossless-core` is a workspace `devDependency` of the two packages for agents, and the pack puts it into their `dist/index.mjs`. So each published package is one file without dependencies at runtime. The package for Pi implements both ports of the engine. The one for OpenCode implements `ModelHost`, and reads in a child session of OpenCode, because plugins there can't call a model with tools.

| Path                        | Holds                                                                                                    |
| --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `packages/core/src/**`      | the engine; the port in `src/host.ts` is its only host-facing surface                                    |
| `packages/core/test/**`     | engine tests, over port doubles rather than the Pi adapter                                               |
| `packages/pi/src/**`        | the Pi adapter, the only Pi-aware code in the tree                                                       |
| `packages/pi/test/**`       | adapter tests, the Pi-shaped doubles, and the end-to-end spawn                                           |
| `packages/opencode/src/**`  | the OpenCode v2 adapter, the only OpenCode-aware code in the tree                                        |
| `packages/opencode/test/**` | adapter tests, the host-shaped doubles, and the host-compat guard                                        |
| `apps/docs/**`              | the site (Blume)                                                                                         |
| `apps/examples/**`          | the programs and recorded outputs that the pages, the READMEs and the skills print                       |
| `scripts/**`                | repo tools: the long-context evaluation, the metrics report, the peer census, and the OpenCode live loop |
| `docs/**`                   | [the roadmap](docs/roadmap.md), and [how the engine works inside](docs/engine.md)                        |
| `.agents/**`                | rules, skills and lessons for agents                                                                     |

Test support files under `packages/core/test/` are shared on purpose: one HOME
guard, one pass-outcome reader, one temp-home helper, referenced by every
package's test config.

Every package declares what it needs itself:

- `dependencies`: a library that it calls at runtime.
- `peerDependencies`: a package of the agent, which the bundle imports and doesn't contain. It is in `devDependencies` as well, so that the folder builds and tests on its own.
- `devDependencies` alone: a workspace package that the bundle contains.

The `devDependencies` of the root are the tools that its own scripts run.

### Checks

Run these from the root. A red gate stops the next step.

```bash
bun install
bun run test        # all suites (vp test)
bun run typecheck   # one program over the tree
vp check            # format and lint
bun run pack        # all publish bundles, dist included
bun run smoke:bun   # the packed bundles load and store on Bun
bun run eval        # the procedural long-context ladder, on demand

bun run opencode:check    # read-only: host version, config, bundle hash, store counts
bun run opencode:smoke    # one real model call, checks that every word is kept
bun run opencode:compact  # the compaction gate, makes real model calls
```

`bun run pack` writes the `dist/` that a live Pi session loads. So run it after a change under `packages/*/src`, and start Pi again. A running OpenCode server loads the plugin again when its folder changes.

The site has checks of its own:

```bash
cd apps/docs && bun run build && bun run validate --strict && bun run audit
```

The texts between comments such as `<!-- page: … -->` in the READMEs and skills come from the site and from `apps/examples`. `bun run --filter ./apps/docs examples` writes them, and `check:content` compares them.

## Credits

Lossless was written from the paper [Lossless Context Management](https://papers.voltropy.com/LCM) by Clint Ehrlich and Theodore Blackman, Voltropy PBC.

MIT licence.
