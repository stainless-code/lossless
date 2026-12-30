---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

Replace the old part of a session again after a compaction of Pi that cut through a summary. That summary started before the part Pi kept, so it did not count for the messages in it. No pass summarized them a second time either, so nothing was replaced for the rest of the session, while passes kept running. In OpenCode, the host's compaction could do the same.
