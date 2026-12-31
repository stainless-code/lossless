# deepseek-lossless

**Lossless Context Management (LCM) for the DeepSeek harness (`dsh`).**

This package is being built and is not published yet. So far it stores every message of
every session, word for word, in one SQLite file per session.

The harness is a developer preview and changes often. This version was tested with
`dsh` 0.4.0-rc.2 and refuses versions outside 0.4.

## What is stored

- What you write, what the model answers, each tool call and its full result, also when the
  harness shortens the result later. Notes that the harness adds to the conversation are
  stored too, and are not taken for your words.
- Images and files by name and size. The harness keeps their content.
- Not stored: the system prompt and the model's reasoning.

You can install it at any time: a session that already exists is stored from its first
message the next time it is open. If the folder cannot be written, the session goes on and
the harness log says why nothing is stored.

## Setting

| Key          | Default                                 | Meaning                                    |
| ------------ | --------------------------------------- | ------------------------------------------ |
| `sidecarDir` | `$DSH_HOME/lossless`, `~/.dsh/lossless` | Folder for the files, one for each session |
