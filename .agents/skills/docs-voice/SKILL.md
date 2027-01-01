---
name: docs-voice
description: How the published docs site (apps/docs) is written and checked, with plain words, recorded outputs, one page per question, and the order of its checks. Use when editing a docs page, the home page, an example or a recording, when renaming a heading, or before publishing the site.
---

# Docs voice

`apps/docs` is written for somebody who has never heard of context management. They have a problem, find a page by searching, and want to go on. [`unslop`](../unslop/SKILL.md) owns the pattern catalog, and root docs stay [`docs-governance`](../docs-governance/SKILL.md)'s lane.

**A voice pass changes words, never facts.** Every default, path, command, limit and number stays the same unless that fact is the point of the change.

## Words

- Say it the way you would tell a colleague. "The old part of your session", not "the aged head".
- Words of the engine appear only where a reader meets them: in an output, a setting or a command. Explain them there, and add them to `content/reference/words.mdx`.
- "You" is the reader. Nobody speaks for a group: no "we", no "our".
- The page describes how things are. No "new", "now" or "no longer" outside of the changelog.
- No promise that the page can't show. What a mechanism costs stands beside what it gains.
- Say what doesn't work, on the page where somebody would look for it.

## Pages

| Where                                   | What it is for                                                                    |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| `pages/_home/*`, `pages/index.astro`    | The question of the visitor, and a replay that answers it                         |
| `content/start/**`, `content/agents/**` | What it is, what it costs, how to install it                                      |
| `content/settings/**`                   | One choice per page: what you get to begin with, and when to change it            |
| `content/guides/**`                     | One situation per page, named the way it feels: "The agent forgot something"      |
| `content/engine/**`                     | Whole programs for people who build an agent                                      |
| `content/concepts/**`                   | How it works, and what isn't kept                                                 |
| `content/reference/**`                  | Every key, command, flag, parameter and limit. Compared with the source by script |
| `content/compare.mdx`                   | The comparison. Its rules are in [`docs-governance`](../docs-governance/SKILL.md) |
| `content/changelog/*.mdx`               | One page per version of the engine, for users, in their words                     |

- The title is what people type into a search. A page has 80 to 160 characters of `description`, and an even number of `related` pages.
- A new page goes into `navigation.ts`.
- Where Pi and OpenCode differ, both stand in a `<View title="...">` under one `<Frameworks />`. Shared text stands before the views or under its own heading: what follows the last view counts to that view in the Markdown for agents.
- The object on the home page lives in `pages/_signature/`. Nothing outside imports from a folder inside of it, and no other text says what it is. Its still pictures and `public/home.png` are made by `bun pages/_signature/write-stills.ts` after a build. Make them again when the object, the scenes or the recording change, and build once more.

## Outputs and examples are recorded

Nobody types an output or a program into a page. They stand between two marks, and `bun run examples` fills them in:

```mdx
{/* example: output/pi/status.txt */}
{/* end */}
```

- `apps/examples/record.ts` plays the sessions in the real Pi, and in the real OpenCode when `OPENCODE_BIN` names one, each with a home folder of its own and a stand-in model on localhost. It never touches a real session and costs nothing. Run it with Node.
- `apps/examples/settings` are read by the parsers of both agents, `apps/examples/engine` are whole programs that run.
- A number in a sentence that comes from a recording is checked in `tests/numbers.test.ts`.

After a change under `packages/*/src/`: `bun run pack`, then in `apps/docs` `bun run record`, `bun run api`, `bun run examples` and `bun run test`. The test names the sentences that have to change.

## Headings and addresses

- Sentence case, one `h1`, no skipped levels. The headings alone tell the page.
- An address that is online stays. Search for its slug before you rename a heading: `rg -n '#the-old-slug' apps/docs`.

## The order of the checks

From `apps/docs`, with no dev server running:

1. `bun run check:content`, `bun run check:reference`, `bun run test`
2. `bun run validate --strict`, `bun run check --isolated`
3. `bun run build`, then `bun run check:addresses` and `bun run audit`
4. `bun run test:browser`

Before a release, `check:content`, `check:reference` and `check:addresses` also run with `--release`.
