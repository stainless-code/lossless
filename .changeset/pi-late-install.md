---
"pi-lossless": patch
---

Installing Lossless into a long session no longer stops Pi for seconds. Every message was
written to the disk on its own while Pi waited. Now they are written 500 at a time. In a
session of 2,000 messages, the first start took 10.4 seconds until the model was asked, and
takes 0.7 seconds now.

A damaged part of a store no longer holds up what comes after it. When the store cannot note
which file a message shows, the message is stored without that, and Pi says once that the
store may be damaged.
