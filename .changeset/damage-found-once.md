---
"pi-lossless": patch
"lossless-core": patch
---

A damaged store no longer makes the first start into a long session take up to a minute longer. That
its list of files is damaged is found once, and not again for every message with a file. After a
rollback that failed, nothing more is written in that call. The links of files that such a start leaves out do not come
back later, but the messages do not need them to be searched and read.
