---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

`/lossless-gc` in OpenCode no longer deletes the store of a session that still exists. It went only by age, so a session not used for 30 days lost its store. It now asks OpenCode about each session, and keeps the store when OpenCode still has the session or cannot say.

Several OpenCode databases can share one folder of stores, and each knows only its own sessions. So a store now carries the mark of its database, from the next time its session is used. `/lossless-gc` keeps every store without a mark, with the mark of another database, or of a database that was moved or copied. Old leftovers do not go away by themselves. The command names what it keeps and why, and `--session <id> --force --apply` deletes a store in any case.

`/lossless-gc --apply` writes one export for each store, `lossless-export-gc-<timestamp>-<session>.jsonl`. The old file held all stores, and `/lossless-import` either refused it or put the messages of all sessions into one.

Several processes can open a new store at the same moment. Until now some of them still failed with "database is locked".

`/lcm gc` in Pi gives the true reason when it keeps a store because the system does not say when a folder was made. The README lists the cases in which a store is always kept.
