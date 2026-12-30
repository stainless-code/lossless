---
"lossless-core": patch
"pi-lossless": patch
---

A `pattern` of `lcm_grep` takes `\p{L}`, `\p{Script=Han}` and `\u{1F600}`. Until now it read them as plain text and found nothing. An emoji counts as one character.
