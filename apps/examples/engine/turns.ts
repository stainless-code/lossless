import { LcmStore } from "lossless-core";
import type { IngestibleEntry } from "lossless-core";

import { createMemory } from "./memory.ts";
import { messageAt, standIn } from "./stand-in.ts";

const store = new LcmStore(":memory:");
const memory = createMemory({
  store,
  host: standIn,
  contextWindow: 16_000,
  keepRecentTokens: 3000,
});

const session: IngestibleEntry[] = [];
let last = "";
console.log("messages  outcome  sent  tokens");
for (let n = 0; n < 80; n += 2) {
  session.push(messageAt(n));
  const { outcome, send, tokens } = memory.prepare(session);
  // Your request goes here, with `send`. Then comes the answer.
  session.push(messageAt(n + 1));
  // Only for this example: a real loop doesn't wait.
  await memory.idle();

  if (outcome === last) continue;
  last = outcome;
  const cells = [
    String(n + 1).padEnd(8),
    outcome.padEnd(7),
    String(send.length).padEnd(4),
  ];
  console.log(
    [...cells, tokens.toLocaleString("en-US").padStart(6)].join(
      "  ",
    ),
  );
}
store.close();
