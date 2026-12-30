/** The connection to a provider, against a server on this computer that answers like one. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  ingestEntries,
  LcmStore,
  makeLlm,
  redactSecrets,
  runRetrieval,
} from "lossless-core";

import { openaiHost, openaiReader } from "./openai.ts";
import { messageAt } from "./stand-in.ts";

let answers: {
  status?: number;
  finish_reason?: string;
  message?: object;
}[] = [];
const bodies: {
  model: string;
  messages: { role: string; content: string }[];
}[] = [];
const server = createServer(async (request, response) => {
  let body = "";
  for await (const part of request) body += String(part);
  bodies.push(JSON.parse(body));
  const { status = 200, ...choice } = answers.shift()!;
  response.writeHead(status, {
    "content-type": "application/json",
  });
  response.end(
    JSON.stringify({
      choices: [{ finish_reason: "stop", ...choice }],
    }),
  );
});
await new Promise<void>((done) =>
  server.listen(0, "127.0.0.1", done),
);
const { port } = server.address() as AddressInfo;
const provider = {
  url: `http://127.0.0.1:${port}/v1`,
  key: "none",
  model: "small",
};

const host = openaiHost(provider);
const ask = () =>
  host.complete(host.session()!, {
    prompt: "Summarize.",
    maxTokens: 100,
  });
answers = [{ message: { content: "Short." } }];
assert.equal((await ask()).outcome, "answer");
answers = [
  { finish_reason: "length", message: { content: "Cut o" } },
];
assert.partialDeepStrictEqual(await ask(), {
  outcome: "failed",
  capped: true,
});
answers = [{ status: 500 }];
assert.partialDeepStrictEqual(await ask(), {
  outcome: "failed",
  capped: false,
});

// The first model is away, twice, and the second one is asked.
bodies.length = 0;
answers = [
  { status: 500 },
  { status: 500 },
  { message: { content: "From the second." } },
];
const span = { firstEntryId: "m0", lastEntryId: "m1" };
const llm = makeLlm(
  host,
  { summarizer: ["openai/first", "openai/second"] },
  { session: "s1", span, sink: () => {} },
)!;
assert.equal(
  await llm("Summarize.", "Text", 100),
  "From the second.",
);
assert.deepEqual(
  bodies.map(({ model }) => model),
  ["first", "first", "second"],
);

const store = new LcmStore(":memory:");
ingestEntries(
  store,
  Array.from({ length: 12 }, (_, n) => messageAt(n)),
);
const read = {
  id: "1",
  function: {
    name: "lcm_grep",
    arguments: '{"query":"staging port"}',
  },
};
answers = [
  { message: { tool_calls: [read] } },
  { message: { content: "Port 48213 (m7)." } },
];
bodies.length = 0;
// #region code
const answer = await runRetrieval(
  store,
  {
    query: "staging port",
    prompt: "Which port does staging have?",
    budgetTokens: 10_000,
    maxSteps: 6,
    redact: redactSecrets,
  },
  openaiReader(provider),
);
// #endregion
assert.partialDeepStrictEqual(answer, {
  kind: "answered",
  text: "Port 48213 (m7).",
});
assert.match(bodies[1]!.messages.at(-1)!.content, /48213/u);
store.close();
server.close();
console.log("The connection works");
