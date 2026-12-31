---
"lossless-core": patch
---

New `ingestHistory` stores a history of any length in parts of 500 messages. Each part is one
write to the disk. `ingestEntries` still leaves the transaction to its caller.
