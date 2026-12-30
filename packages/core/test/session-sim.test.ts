import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import { playRandomSession, SimSession } from "./support/session-sim.ts";

const BODY = "x".repeat(12_000);

/** One turn: a question, the tool calls between its requests, and an answer. */
async function turn(session: SimSession, requests: number): Promise<void> {
  session.add("user", "next question");
  for (let r = 1; r <= requests; r++) {
    await session.request();
    if (r === requests) {
      session.add("assistant", `answer ${BODY}`);
    } else {
      session.add("assistant", [{ type: "toolCall", id: `c${r}`, name: "read", arguments: {} }]);
      session.add("toolResult", `result ${BODY}`);
    }
  }
  session.ingest();
}

for (const perTurn of [1, 2, 5]) {
  test(`session: ${perTurn} request(s) per turn, the old part is replaced at the swap line`, async () => {
    const session = new SimSession();
    while (session.requests.length < 90) await turn(session, perTurn);
    const highest = Math.max(...session.requests.map((r) => r.occupancy));
    assert.ok(session.swaps >= 2, `replaced ${session.swaps} times`);
    assert.ok(highest < 0.95, `highest request at ${(highest * 100).toFixed(0)}% of the window`);
    session.store.close();
  });
}

test("session: whatever the session does, every message is sent or summarized once", async () => {
  for (let seed = 1; seed <= 10; seed++) {
    try {
      await playRandomSession(seed);
    } catch (error) {
      throw new Error(`seed ${seed}`, { cause: error });
    }
  }
}, 30_000);
