import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { sidecarPathFor } from "lossless-core";
import { afterEach, expect, test } from "vite-plus/test";

import { expectedIds, type Host, newHome, say, startHost, stored, until } from "./support/host.ts";

const hosts: Host[] = [];
const homes: string[] = [];
const home = (): string => {
  const path = newHome();
  homes.push(path);
  return path;
};
const start = async (path: string): Promise<Host> => {
  const host = await startHost(path);
  hosts.push(host);
  return host;
};
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});
const ids = (host: Host, id: string): string[] => stored(host.dir, id).map((row) => row.entryId);

test("a running session is stored message by message, tools included", async () => {
  const host = await start(home());
  const plugin = await host.install();
  const agent = await host.open("s1");
  host.model.replies.push({ tool: "look", args: { what: "a key" }, say: "I look." }, "Here it is.");
  await say(agent, "Where is the key?");
  await plugin.dispose();
  const rows = stored(host.dir, "s1").filter((row) => row.role !== "custom");
  expect(rows.map((row) => [row.role, row.text])).toEqual([
    ["user", "Where is the key?"],
    ["assistant", 'I look.\ntool-call: look {"what":"a key"}'],
    ["toolResult", "[tool:look]\nfound a key"],
    ["assistant", "Here it is."],
  ]);
  expect(ids(host, "s1")).toEqual(await expectedIds(agent.session));
  expect(host.warnings).toEqual([]);
});

test("a late install stores the whole session, in its order, while it goes on", async () => {
  const host = await start(home());
  const agent = await host.open("long");
  for (let n = 0; n < 1500; n += 1) {
    agent.session.append(
      "user/message",
      createUserMessage({
        content: [{ type: "text", text: `old ${n}` }],
        source: { kind: "user" },
      }),
      { surfaceOp: "append" },
    );
  }
  const plugin = await host.install();
  await say(agent, "new");
  await plugin.dispose();
  const expected = await expectedIds(agent.session);
  expect(expected.length).toBeGreaterThan(1500);
  expect(ids(host, "long")).toEqual(expected);
});

test("a restart goes on where the sidecar ends, and nothing is stored twice", async () => {
  const path = home();
  const first = await start(path);
  await first.install();
  await say(await first.open("s"), "one");
  await first.stop();
  // The harness runs without the plugin for a while.
  const second = await start(path);
  await say(await second.resume("s"), "two");
  await second.stop();
  const third = await start(path);
  const plugin = await third.install();
  const agent = await third.resume("s");
  await say(agent, "three");
  await plugin.dispose();
  expect(ids(third, "s")).toEqual(await expectedIds(agent.session));
  expect(
    stored(third.dir, "s")
      .filter((row) => row.role === "user")
      .map((row) => row.text),
  ).toEqual(["one", "two", "three"]);
});

test("a fork holds what it inherited under the same ids, and its own way after that", async () => {
  const host = await start(home());
  const plugin = await host.install();
  const parent = await host.open("parent");
  await say(parent, "shared");
  const child = await host.fork(parent.session, "child");
  await say(parent, "only the parent");
  await say(child, "only the child");
  await plugin.dispose();
  const [inParent, inChild] = [ids(host, "parent"), ids(host, "child")];
  expect(inParent).toEqual(await expectedIds(parent.session));
  expect(inChild).toEqual(await expectedIds(child.session));
  const shared = inChild.filter((id) => inParent.includes(id));
  expect(shared).toEqual(inParent.slice(0, shared.length));
  expect(shared.length).toBeGreaterThan(1);
  expect(stored(host.dir, "child").map((row) => row.text)).not.toContain("only the parent");
});

test("a shortened tool result does not take the place of the full one", async () => {
  const host = await start(home());
  const plugin = await host.install();
  const agent = await host.open("s");
  host.model.replies.push({ tool: "look", args: { what: "it all" } });
  await say(agent, "look");
  const event = (await agent.session.readEvents()).findLast((one) => one.type === "tool/result")!;
  const data = event.data as { message: object };
  // As the harness's own pruner does it: the same message with other content.
  const message = { ...data.message, content: [{ type: "text", text: "found…" }] };
  agent.session.append("tool/result", { ...data, message } as never, {
    surfaceOp: { op: "replace", startSeq: event.seq, endSeq: event.seq },
    sourceEventSeqs: [event.seq],
  });
  await plugin.dispose();
  const results = stored(host.dir, "s").filter((row) => row.role === "toolResult");
  expect(results.map((row) => row.text)).toEqual(["[tool:look]\nfound it all"]);
});

test("a folder that cannot be used costs the session nothing, and is told once", async () => {
  const path = home();
  const host = await start(path);
  writeFileSync(join(path, "lossless"), "a file is in the way");
  const plugin = await host.install();
  const agent = await host.open("s");
  await say(agent, "one");
  await say(agent, "two");
  await until(() => host.warnings.length > 0);
  expect(host.warnings).toHaveLength(1);
  expect(host.warnings[0]).toContain("Lossless could not store session s");
  expect(host.model.requests).toHaveLength(2);
  // Once it can be used, the next message brings everything in.
  rmSync(join(path, "lossless"));
  mkdirSync(join(path, "lossless"));
  await say(agent, "three");
  await plugin.dispose();
  expect(ids(host, "s")).toEqual(await expectedIds(agent.session));
});

test("a session that the harness closes keeps its last words, and can be opened again", async () => {
  const host = await start(home());
  const plugin = await host.install();
  const handle = await host.ctx.agents.create({
    sessionId: "s" as never,
    agentOptions: { provider: "stand-in", model: "m" },
  });
  await say(handle.agent, "last words");
  const expected = await expectedIds(handle.agent.session);
  await handle.dispose();
  // SQLite removes this file when the last one closes the database.
  await until(() => !existsSync(`${sidecarPathFor(host.dir, "s")}-wal`));
  expect(ids(host, "s")).toEqual(expected);
  const again = await host.resume("s");
  await say(again, "back");
  await plugin.dispose();
  expect(ids(host, "s")).toEqual(await expectedIds(again.session));
  expect(host.warnings).toEqual([]);
});
