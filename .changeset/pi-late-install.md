---
"pi-lossless": patch
---

Installing Lossless into a long session no longer stops Pi for seconds. Every message was
written to the disk on its own while Pi waited. Now they are written 500 at a time. In a
session of 2,000 messages, the first start took 10.4 seconds until the model was asked, and
takes 0.7 seconds now.
