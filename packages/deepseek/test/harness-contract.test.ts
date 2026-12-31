/** What the storage rests on and only the harness can keep. A red test here means that
 * a new version changed a rule, not that the plugin has a fault. The plugin is not
 * mounted: these are the logs of the harness itself. */

import { rmSync } from "node:fs";

import type { Session } from "@deepseek-ai/dsh-session";
import { afterEach, expect, test } from "vite-plus/test";

import { type Host, messageOf, newHome, say, startHost, stored } from "./support/host.ts";

let home: string;
let host: Host;
afterEach(async () => {
  await host.stop();
  rmSync(home, { recursive: true, force: true });
});

async function messages(session: Session): Promise<Array<{ seq: number; id: string }>> {
  return (await session.readEvents())
    .filter((event) => (event as { surfaceOp?: unknown }).surfaceOp !== undefined)
    .map((event) => ({ seq: event.seq, id: messageOf(event).id }));
}

test("a fork keeps the message ids, a fork of a fork and a restart as well", async () => {
  home = newHome();
  host = await startHost(home);
  const parent = await host.open("parent");
  host.model.replies.push({ tool: "look", args: { what: "a key" } });
  await say(parent, "one");
  const atFork = await messages(parent.session);
  expect(atFork.length).toBeGreaterThanOrEqual(4);
  expect(new Set(atFork.map((one) => one.id)).size).toBe(atFork.length);

  const child = await host.fork(parent.session, "child");
  const grandchild = await host.fork(child.session, "grandchild");
  for (const { session } of [child, grandchild]) {
    expect((await messages(session)).slice(0, atFork.length)).toEqual(atFork);
  }

  // From here on the numbers are the same and the messages are not.
  await say(parent, "two");
  await say(child, "other");
  const own = (list: Array<{ seq: number; id: string }>) => list.slice(atFork.length);
  const ofParent = own(await messages(parent.session)).map((one) => one.id);
  const ofChild = own(await messages(child.session)).map((one) => one.id);
  expect(ofChild.length).toBeGreaterThan(0);
  expect(ofChild.filter((id) => ofParent.includes(id))).toEqual([]);

  const before = await messages(child.session);
  await host.stop();
  host = await startHost(home);
  expect(await messages((await host.resume("child")).session)).toEqual(before);
});

test("a rewritten tool result keeps the id of its message", async () => {
  home = newHome();
  host = await startHost(home);
  const agent = await host.open("s");
  host.model.replies.push({ tool: "look", args: { what: "a key" } });
  await say(agent, "one");
  const event = (await agent.session.readEvents()).findLast((one) => one.type === "tool/result")!;
  const rewrite = (id: string) =>
    agent.session.append(
      "tool/result",
      { ...event.data, message: { ...messageOf(event), id, content: [] } } as never,
      {
        surfaceOp: { op: "replace", startSeq: event.seq, endSeq: event.seq },
        sourceEventSeqs: [event.seq],
      },
    );
  expect(() => rewrite("another")).toThrow("may change only content");
  expect(() => rewrite(messageOf(event).id)).not.toThrow();
});

test("a session from the time when 0.3 could retract a message is stored like a fork", async () => {
  home = newHome();
  host = await startHost(home);
  const source = await host.open("source");
  await say(source, "kept");
  const kept = source.session.seq - 1;
  await say(source, "retracted");
  const child = await host.fork(source.session, "child", kept, {
    origin: "rewind",
    parentSession: source.session.id,
  });
  expect(child.session.header.origin).toBe("rewind");
  const plugin = await host.install();
  await say(child, "instead");
  await plugin.dispose();
  const said = stored(host.dir, "child").filter((row) => row.role === "user");
  expect(said.map((row) => row.text)).toEqual(["kept", "instead"]);
});
