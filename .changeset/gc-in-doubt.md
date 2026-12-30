---
"lossless-core": patch
"pi-lossless": patch
---

`/lcm gc --apply` no longer deletes the stores of sessions that still exist. It took every session as gone whose file it did not find under `~/.pi/agent/sessions`: sessions started with `--session-dir` or another agent folder, and every session when that folder could not be read. A store now names its session file, and only a store whose file is known to be gone can be removed. The dry run says why for each one. A folder that cannot be read stops the command, and nothing is deleted.

Stores that no session has opened since version 0.1.6 do not name their session. They are always kept.

`PI_CODING_AGENT_DIR` and `--agent-dir` now also move the stores, the metrics and `lcm.json`. Files that are only in `~/.pi/agent` stay in use.

For code that uses `lossless-core` directly: `retentionPlan` replaces `retentionCandidates`.
