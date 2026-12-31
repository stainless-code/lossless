---
"lossless-core": patch
---

`SidecarStores` can close the sidecar of one session and keep the others open: `release(sessionId)`.
A host can choose how a session id becomes a file name (`stemOf`), and how long a write waits for
another process (`busyTimeoutMs`).
A store without summaries can take over those of another one that holds the same messages, under
their ids (`adoptSummaries`, `reserveSummaryIds`). How a pass runs is part of the core now
(`runPass`).

`retrievalText` gives the text that an agent reads of a retrieval run.

A pass can refuse to put cut text in the place of a summary (`refuseCuts`). It keeps the
summaries that are whole, also after an abort, and fails with `PassIncomplete`.
