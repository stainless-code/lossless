---
"lossless-core": patch
"pi-lossless": patch
---

`/lcm gc --apply` no longer deletes the stores of sessions that still exist. It took every session as gone whose file it did not find under `~/.pi/agent/sessions`: sessions started with `--session-dir` or another agent folder, and every session when that folder could not be read. A store now names its session file, and only a store whose file is known to be gone can be removed. The command names every store, with the reason why it can go or why it is kept. A session in the top folder of a disk is always kept, because another disk can be mounted in the same place. A folder that cannot be read stops the command, and nothing is deleted.

`/lcm gc --apply` writes one export for each store, `lcm-export-gc-<timestamp>-<store>.jsonl`. `/lcm import` refused the old file when it held more than one store. The command now also says what an import does not bring back.

Stores that no session has opened since version 0.1.6 do not name their session. They are always kept.

`PI_CODING_AGENT_DIR` and `--agent-dir` now also move the stores, the metrics and `lcm.json`. Files that are only in `~/.pi/agent` stay in use.

For code that uses `lossless-core` directly: `retentionPlan` replaces `retentionCandidates`.
