---
"lossless-core": patch
"pi-lossless": patch
"opencode-lossless": patch
---

`/lcm heal` and `/lossless-heal` respect `mechanicalTools`. They took summaries that this option makes short for failed ones, and sent the tool output to a model after all, which is the cost the option is there to avoid. Now that output never goes to the model, also when a failed summary holds ordinary messages next to it. A summary that is short only because of the option is left as it is, and the answer says how many there are. To have such summaries written by a model after all, take the tool off the list and run the command again.
