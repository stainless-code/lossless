---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

Mask keys in the descriptions of large files. `lcm_describe` printed the first line of a file as it is, for example `ANTHROPIC_API_KEY=sk-ant-…`. In addition, descriptions were cut before they were masked, so a piece of a key at a cut could reach the summarizer as well. Descriptions are now made from the stored file again and masked before each cut, also for files that are already in the store. A summary that already holds such a piece keeps it.

Mask everything that goes to a model at the place where it leaves. Summaries that an older version stored, the summary Pi made before, an older OpenCode checkpoint and the error text of a failed search went out as they were. Error texts are now masked before they are cut to length, in answers and in the metrics log.

Recognize more secrets: the password in an address such as `postgres://user:password@host`, `Authorization: Basic`, secret keys of Stripe, tokens of GitLab, temporary keys of AWS (`ASIA…`), a private key whose end is missing, and an env value with a comma. A key after an escaped line break, as in stored tool arguments, or after an underscore no longer slips through. Placeholders such as `$DB_PASSWORD` or `<password>` stay as they are. The Pi README lists what is not caught.

Masking now takes the same short time for any text. A tool result of 100 kB such as `key_key_key_…` kept the agent waiting for three seconds.

The store keeps the original text, as before. No config key or migration changes.
