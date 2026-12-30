---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

The search finds what is there:

- `lcm_grep` with `summary_id` finds every match in that summary, with `query` and with `pattern`. Before, it could find nothing when the summary was not among the first rows.
- The pages of a `pattern` search no longer repeat hits, and no page skips one.
- A slow regular expression ends after one second, also in the middle of a message. One with 30 letters could block the agent for 7 seconds, and each further letter doubled that. The answer says how to go on, and no message is passed over in silence: until now, the one in which the time ran out counted as searched. The compiled Pi, which runs on Bun, matches a pattern that can take long in a process of its own, because Bun cannot end every pattern.
- A search across sessions looks at the newest 20, however many there are. With more than 200 sessions, the newest could be missing.
- In Pi, a message keeps the date it was written, so `date_start` and `date_end` find messages from before the install. Dates in an existing store are corrected when its session is opened.
- In OpenCode, `lcm_expand` with an `id` lists at most about 30,000 characters. It could put 500,000 into the session. With `anchor` and an `offset`, the page begins at the offset.

For code that calls `lossless-core` directly: `SESSION_HEADER_CAP` is gone, `scanRows` also answers `skipped` and `cutEntryId` and counts only rows it searched to their end, and `sessionsForScope` answers `refs` and `unread`.
