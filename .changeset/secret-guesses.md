---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

`lcm_grep` no longer tells whether a guess at a part of a masked secret is right. The secret was masked in the answer, but what a search found, its order and its count could still depend on it. Now they come from the text outside the mask.

- A `query` still lists the best match first. The rank is counted from visible text, so the order can differ a little from before.
- In a session with very many matches, the answer says "of more than 20" instead of an exact number, and an older message with a masked secret can come last.
- `NEAR` leaves out messages with a masked secret.
- A `pattern` sees the masked text only. It takes longer in large sessions, because all of the text is masked first.

How long a search takes can still differ in very large stores. Masking is not a lock either: the store on disk holds the text as it was.
