---
"lossless-core": patch
---

New `ingestHistory` stores a history of any length in parts of 500 messages. Each part is one
write to the disk. `ingestEntries` still leaves the transaction to its caller.

`IngestStats` has a new field `unlinked`: messages that `ingestHistory` stored without the link
to their file, because that part of the store is damaged. A locked store and a full disk are
passing faults, so there the message waits for the next call. An error of a full disk now says
so, instead of "cannot rollback - no transaction is active".
