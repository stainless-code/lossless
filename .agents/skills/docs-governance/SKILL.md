---
name: docs-governance
description: Doc lanes for this repo. Use when creating or editing README.md, docs/roadmap.md, CHANGELOG.md, the comparison sources, a package README, a changeset, or any file under .agents/; each doc has one job and content never gets copied between them.
---

# Docs governance

Each doc has exactly one job, keep content in its lane:

| File                                 | Is for                                                                                  | Never contains                                                          |
| ------------------------------------ | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `README.md`                          | What Lossless is, the three packages, where to work, the checks                         | Version history, roadmap, internal rationale                            |
| `packages/*/README.md`               | What npm shows: what it does, install, one tested example, links                        | Version history, roadmap, repo map, engine internals                    |
| `packages/*/CHANGELOG.md`            | Each package's version history, written by changesets                                   | Marketing prose, roadmap                                                |
| `apps/docs/content/**`               | The site for users. [`docs-voice`](../docs-voice/SKILL.md) says what each folder is for | A copy of a package README, rationale for people who work on the engine |
| `apps/docs/content/compare.mdx`      | The audited comparison with other packages. The page and the source are one file        | Feature marketing, unverified cells                                     |
| `apps/docs/content/reference/api/**` | Written by `bun run api` from the types of the engine                                   | Anything written by hand                                                |
| `apps/examples/**`                   | Recorded outputs, settings and programs that the pages print                            | Prose, real sessions                                                    |
| `packages/*/skills/**`               | What a coding agent needs: rules, commands, settings, a list of pages                   | Text that the site has, typed by hand                                   |
| `docs/roadmap.md`                    | Forward-looking work, evidence gates, rejected items                                    | Shipped-feature history                                                 |
| `docs/engine.md`                     | How the engine works inside, with the paper sections and the limits                     | Guides for users                                                        |
| `.agents/**`                         | Agent rules, skills, lessons                                                            | Product docs                                                            |

## Rules

1. **Never copy content between these docs by hand.** Link instead. The READMEs and
   the skills of the packages take their texts, examples and outputs from the site:
   between comments such as `<!-- page: agents/pi#install-it -->` and `<!-- end -->`,
   `bun run examples` in `apps/docs` writes them, and `check:content` compares them.
   `apps/docs/scripts/package-texts.ts` lists the comments. Text that only skills
   need is in `apps/docs/texts/`. On the site, a page is there once for both agents. Where a step
   differs, each agent has its own part of the same page.
2. **Version bumps flow through changesets**, run `bun run changeset` with
   your change; `bun run version` generates the CHANGELOG entry. Every changeset
   names the package it bumps in the frontmatter, the engine included: all
   three packages publish, so all three take changesets. Never hand-bump `package.json`
   version for shipped work. The generator in
   `.changeset/config.json` must stay `@changesets/cli/changelog`: the
   `changelog-github` generator aborts `bun run version` without a
   `GITHUB_TOKEN` and a live remote, and this repo has neither (it aborts
   with "We have escaped applying the changesets", consuming nothing).
   The generator also stays local after publication: upstream history is one
   init commit, so the SHAs in the generated `- <sha>: ...` lines name commits
   the public repo does not contain, and a `changelog-github` link built from
   them would 404.
   Consume the pending set with `bun run version` at each milestone; a
   backlog of unconsumed changesets is release notes for releases that were
   never cut. `apps/docs` and `apps/examples` ship nothing to npm, so a
   site-only change takes no changeset. A new version of the engine gets its page
   in `apps/docs/content/changelog/`, written for users by hand, and the versions
   in `content/reference/imports.mdx` go along. `bun run check:reference --release`
   in `apps/docs` names what is missing.
3. **Comparison claims are verified against tarballs, dated, and peer-named
   only on the comparison page.** Check a peer package against its published
   tarball and npm metadata (`npm view <pkg> peerDependencies dependencies
   time.modified`), never against its README, and name
   the version of each package and the day on the page before treating a cell as settled. Credit a peer's win in
   the cell: a comparison that shows only our wins is marketing.
   Peer package names appear in
   `apps/docs/content/compare.mdx`, and nowhere else in this repo or on the site
   (owner policy). That page is both the audited source and the rendered page:
   edit a cell there, with its version and date, never in a second copy. There are no inspiration
   credits: the design cites the LCM paper (algorithmic
   spec) and the smart-zone framing (Matt Pocock) only, because the code is an
   original implementation. The docs site carries no credit line; a concept page
   cites the paper where a mechanism comes from, as
   [the rules behind it](../../../apps/docs/content/concepts/principles.mdx) does.
   Attribution lives in `packages/*/README.md`, the comparison page, and
   the licence preamble (owner decision).
   The comparison page is not a spec: a design decision cites a paper section or a
   measured result, never a comparison cell, and a cell that scores a
   mechanism as a peer's cost is not a reason to lack it.
4. **Each published package owns its landing docs.** `packages/<name>/README.md` is
   the landing npm shows, `packages/<name>/CHANGELOG.md` is the version history
   changesets writes in place, and `packages/<name>/LICENSE` is a copy of the root
   licence. The comparison lives in `apps/docs/content/compare.mdx`, so the
   tarball doesn't ship it. The
   holder named there is the org brand, `stainless-code`, as in every other
   stainless-code package, never a personal name. npm
   always includes `README` and `LICENSE` from the package directory, so the
   adapter's `files` names `dist` plus the changelog npm has to be told about, and
   nothing is copied in at prepack. Keep the shipped docs consumer-appropriate:
   the published tarball's CHANGELOG starts at the first published version, and
   nothing that predates the public init commit appears in it. The engine
   publishes the same way (`lossless-core` 0.1.0): same
   landing docs, same licence copy, `files` names `dist` and its changelog, and
   changesets owns that changelog from the engine's first changeset.
5. Prose standard for any of these files: [`technical-writing`](../technical-writing/SKILL.md) (pick the Diátaxis mode first; README is how-to plus reference, ROADMAP is explanation).

Related: [`../../README.md`](../../README.md) · [`lessons.md`](../../lessons.md).
