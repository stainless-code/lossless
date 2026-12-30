---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

Mask keys in the descriptions of large files. `lcm_describe` printed the first line of a file as it is, for example `ANTHROPIC_API_KEY=sk-ant-…`. In addition, descriptions were cut before they were masked, so a piece of a key at a cut could reach the summarizer as well. Descriptions are now made from the stored file again and masked before each cut, on every way to a model, also for files that are already in the store. A summary that already holds such a piece keeps it.

Mask four more kinds of secrets: the password in an address such as `postgres://user:password@host`, `Authorization: Basic`, secret keys of Stripe, and tokens of GitLab. Quoted passwords inside stored JSON are masked too. Placeholders such as `$DB_PASSWORD` or `<password>` stay as they are.

The store keeps the original text, as before. No config key or migration changes.
