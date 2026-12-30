---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

Old messages are replaced again on Node 22.19, Node 23 and Node 24.0 to 24.6. Since the last releases, Pi paid for summaries there and never used them, and the extension failed with "column index out of range". OpenCode was affected only where its SDK runs on such a Node. The `opencode` program brings its own runtime and was not.
