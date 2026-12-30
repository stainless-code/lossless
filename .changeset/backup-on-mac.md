---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

On a Mac, `/lossless-backup` in OpenCode and `/lcm backup` in the ready-made Pi program work again instead of failing with "output file already exists". After a full disk, gc no longer takes a store for just used because it only looked into it.
