---
"lossless-core": patch
---

`SidecarStores` can close the sidecar of one session and keep the others open: `release(sessionId)`.
A host can choose how a session id becomes a file name (`stemOf`), and how long a write waits for
another process (`busyTimeoutMs`).
