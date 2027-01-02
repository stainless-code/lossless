import { rmSync } from "node:fs";

import type { Agent } from "@deepseek-ai/dsh-agent";
import { readMetricRows, withUnread } from "lossless-core";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

import { howToRead } from "../src/tools.ts";
import { callTool, compact, type Host, newHome, say, startHost, visible } from "./support/host.ts";

let home: string;
let host: Host;
let agent: Agent;
beforeEach(async () => {
  home = newHome();
  host = await startHost(home);
  await host.install({ sidecarDir: host.dir, summaryTokens: 400 });
  agent = await host.open("s");
});
afterEach(async () => {
  await host.stop();
  rmSync(home, { recursive: true, force: true });
});

const KEY = `sk-ant-api03-${"aB3dE6gH9jK2mN5p".repeat(5)}`;
const call = (tool: string, args: object, ...then: Parameters<typeof callTool>[4][]) =>
  callTool(host, agent, tool, args, ...then);

/** A conversation whose beginning is only in the sidecar. */
async function compacted(): Promise<void> {
  await say(agent, `The walrus lives in Tromsø. ${"word ".repeat(250)}`);
  for (let turn = 0; turn < 5; turn += 1) await say(agent, `<m${turn}> ${"word ".repeat(250)}`);
  expect(await compact(host, agent)).toContain("Compacted");
  expect(await visible(agent.session)).not.toContain("walrus");
}

test("the agent finds and reads what a compaction took out of its context", async () => {
  await compacted();
  const hits = await stored(() => call("lcm_grep", { query: "walrus" }));
  expect(hits).toContain("Tromsø");
  const id = Number(/#(\d+)/.exec(hits)?.[1]);
  const entryId = /\[([^\]]+)\] \(user\)/.exec(hits)?.[1];
  expect(await call("lcm_expand", { id })).toContain("walrus");
  expect(await call("lcm_expand", { entry_id: entryId })).toContain("The walrus lives in Tromsø.");
  expect(await call("lcm_describe", { id })).toContain(`#${id}`);
});

test("a search does not find itself", async () => {
  await say(agent, "hello");
  expect(await call("lcm_grep", { query: "narwhal" })).not.toContain("lcm_grep");
  // An earlier search was said, like everything else.
  expect(await call("lcm_grep", { query: "narwhal" })).toContain("lcm_grep");
});

test("a message is found in the turn after it, without waiting for anything else", async () => {
  await say(agent, "The heron is grey.");
  expect(await call("lcm_grep", { query: "heron" })).toContain("grey");
});

test("no tool reads another session", async () => {
  const other = await host.open("other");
  await say(other, "The badger is elsewhere.");
  await say(agent, "hello");
  for (const scope of ["sessions", "all_sessions"]) {
    const answer = await call("lcm_grep", { query: "badger", scope });
    expect(answer).toContain("only the session that calls them");
  }
  const id = messageIdOf(
    await stored(() => callTool(host, other, "lcm_grep", { query: "badger" })),
  );
  const answer = await call("lcm_expand", { session: "other", entry_id: id });
  expect(answer).toContain("Nothing was read");
  expect(answer).not.toContain("badger");
});
const messageIdOf = (hits: string): string => /\[([^\]]+)\] \(user\)/.exec(hits)![1]!;
/** A message can be found a moment after it was said, when the harness has written it. */
const stored = (search: () => Promise<string>): Promise<string> =>
  vi.waitFor(
    async () => {
      const hits = await search();
      messageIdOf(hits);
      return hits;
    },
    { timeout: 5_000 },
  );

test("a key is masked on every way out, also on the way to the reader", async () => {
  await say(agent, `The walrus key is ${KEY}`);
  const hits = await stored(() => call("lcm_grep", { query: "walrus" }));
  const entryId = messageIdOf(hits);
  const read = await call("lcm_expand", { entry_id: entryId });
  const found = await call(
    "lcm_expand_query",
    { query: "walrus", prompt: "which key" },
    { tool: "lcm_expand", args: { entry_id: entryId } },
    `it is ${KEY}`,
  );
  for (const text of [hits, read, found]) {
    expect(text).not.toContain(KEY);
    expect(text).toMatch(/walrus|it is/);
  }
  expect(JSON.stringify(readerRequests().map((request) => request.messages))).not.toContain(KEY);
});
const readerRequests = () =>
  host.model.requests.filter((request) => request.purpose === "lossless-reader");

test("a reader looks into the history, and only its answer reaches the agent", async () => {
  await compacted();
  const answer = await call(
    "lcm_expand_query",
    { query: "walrus", prompt: "where does it live" },
    { tool: "lcm_grep", args: { query: "walrus" }, say: "I look." },
    "In Tromsø.",
  );
  expect(answer).toContain("<recovered_findings>\nIn Tromsø.\n</recovered_findings>");
  const [first, second, ...more] = readerRequests();
  expect(more).toEqual([]);
  expect(first).toMatchObject({ provider: "stand-in", model: "m", sessionId: "s" });
  expect(first!.tools!.map((tool) => tool.name)).toEqual([
    "lcm_grep",
    "lcm_describe",
    "lcm_expand",
  ]);
  const [brief, asked, result] = second!.messages;
  expect(first!.messages).toEqual([brief]);
  expect(asked).toMatchObject({ role: "assistant", source: { kind: "model", model: "m" } });
  expect(asked!.content).toHaveLength(2);
  const callId = (asked!.content[1] as { id: string }).id;
  expect(result).toMatchObject({ role: "tool", toolCallId: callId, isError: false });
  expect(JSON.stringify(result!.content)).toContain("walrus");
  const row = (readMetricRows(host.dir) as Array<Record<string, unknown>>).findLast(
    (one) => one["tool"] === "lcm_expand_query",
  );
  expect(row).toMatchObject({ outcome: "hit", steps: 2, session: "s" });
});

test("the call that a summary prints about an unread part begins where that part does", async () => {
  await say(agent, `The walrus ${"holds oil ".repeat(1_200)}and lives in Tromsø.`);
  const entryId = messageIdOf(await stored(() => call("lcm_grep", { query: "walrus" })));
  const part = { entryId, from: 8_000, to: 12_000, total: 12_000, offset: 8_000 };
  const text = withUnread("A walrus.", { parts: [part], more: { messages: 0, missing: 0 } });
  const [, name, args] = /: (\w+)\((\{.*\})\)\]/.exec(text)!;
  await call(name!, JSON.parse(args!), "In Tromsø.");
  expect(JSON.stringify(readerRequests()[0]!.messages)).toContain("char_offset: 8000");
});

test("an address that names nothing costs no request", async () => {
  await say(agent, "hello");
  const args = { query: "x", prompt: "y" };
  const both = await call("lcm_expand_query", { ...args, summary_id: 1, entry_id: "e" });
  expect(both).toBe("Nothing was read: pass summary_id or entry_id, not both.");
  const none = await call("lcm_expand_query", { ...args, summary_id: 99 });
  expect(none).toBe("Nothing was read: no summary with id 99.");
  expect(readerRequests()).toEqual([]);
});

test("a reader that fails says so, and the conversation goes on", async () => {
  await say(agent, "hello");
  host.model.onRequest = (request) => {
    if (request.purpose === "lossless-reader") throw new Error("no credit left");
  };
  const answer = await call("lcm_expand_query", { query: "x", prompt: "y" });
  expect(answer).toBe("Retrieval failed: UNKNOWN: no credit left");
});

test("what was compacted says how to read the rest, with the names that the agent can call", async () => {
  await compacted();
  expect(await visible(agent.session)).toContain("`lcm_expand_query` answers a question");
  expect(howToRead(["lcm_grep", "bash"])).not.toContain("run_code");
  expect(howToRead(["run_code"], "tools.lcm_grep: (args")).toContain("tools.lcm_grep(...)");
  expect(howToRead(["run_code"], "tools.read: (args")).toBeUndefined();
  expect(howToRead(["web_search"])).toBeUndefined();
  expect(howToRead([])).toBeUndefined();
});
