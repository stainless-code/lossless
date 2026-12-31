# deepseek-lossless

**Lossless Context Management (LCM) for the DeepSeek harness (`dsh`).**

This package is being built and is not published yet. So far it stores every message of
every session, word for word, in one SQLite file per session.

The harness is a developer preview and changes often. This version was tested with
`dsh` 0.4.0-rc.2. Any other line than 0.4.0 skips the plugin and says so when it starts.

## What is stored

- What you write, what the model answers, each tool call and its full result, also when the
  harness shortens the result later. Notes that the harness adds to the conversation are
  stored too, and are not taken for your words.
- Images and files by name and size. The harness keeps their content.
- Not stored: the system prompt and the model's reasoning.

You can install it at any time: a session that already exists is stored from its first
message the next time it is open.

A message is stored once the harness has it on its own disk. When you delete a session in the
harness, its file goes too.

If the messages cannot be stored, the session goes on. The reason appears once in the terminal
where `dsh` runs, and the plugin tries again after a pause. Nothing is lost by that, because it
reads the rest from the harness's own log later. It also says so when a new version of the
harness writes messages in a way that this version does not know.

## Setting

| Key          | Default                                 | Meaning                                    |
| ------------ | --------------------------------------- | ------------------------------------------ |
| `sidecarDir` | `$DSH_HOME/lossless`, `~/.dsh/lossless` | Folder for the files, one for each session |
