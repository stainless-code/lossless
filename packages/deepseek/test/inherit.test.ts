import { copyFileSync, existsSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import type { Agent } from "@deepseek-ai/dsh-agent";
import { LcmStore, type SummaryNode } from "lossless-core";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";

import type { Config } from "../src/index.ts";
import {
  compact,
  failFrom,
  type Host,
  large,
  lostIn,
  marksIn,
  newHome,
  say,
  sidecarOf,
  startHost,
  until,
  visible,
} from "./support/host.ts";

let home: string;
let host: Host;
let mark: number;
beforeEach(async () => {
  mark = 0;
  home = newHome();
  host = await startHost(home);
});
afterEach(async () => {
  await host.stop();
  rmSync(home, { recursive: true, force: true });
});

const install = (more: Config = {}) =>
  host.install(Object.assign({ sidecarDir: host.dir, summaryTokens: 400 }, more));
const talk = async (agent: Agent, turns: number): Promise<string[]> => {
  const said: string[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    said.push(`<m${(mark += 1)}>`);
    await say(agent, `${said.at(-1)} ${"word ".repeat(250)}`);
  }
  return said;
};
/** Once its sidecar has looked for what it inherited, a fork is ready. */
async function untilReady(id: string): Promise<void> {
  await until(() => {
    if (!existsSync(sidecarOf(host.dir, id))) return false;
    const store = new LcmStore(sidecarOf(host.dir, id), { queryOnly: true });
    try {
      return store.note("inherited") !== undefined;
    } finally {
      store.close();
    }
  });
}
function summariesOf(id: string): SummaryNode[] {
  const store = new LcmStore(sidecarOf(host.dir, id), { queryOnly: true });
  try {
    return store.allSummaries();
  } finally {
    store.close();
  }
}
/** The summaries that the conversation names, as its own sidecar has them. */
async function namedBy(agent: Agent): Promise<Array<{ id: number; isRight: boolean | undefined }>> {
  const seen = await visible(agent.session);
  const summaries = new Map(summariesOf(agent.session.id).map((node) => [node.id, node.text]));
  return [...seen.matchAll(/\[lcm:summary #(\d+)/g)].map(([, id]) => {
    const text = summaries.get(Number(id));
    return { id: Number(id), isRight: text === undefined ? undefined : seen.includes(text) };
  });
}
const asked = (from: number): string[] =>
  host.model.ours.slice(from).flatMap((one) => marksIn(JSON.stringify(one.messages)));

/** A session with a checkpoint of ours, and some more after it. */
async function parentWithSummaries(): Promise<{ parent: Agent; said: string[] }> {
  const parent = await host.open("parent");
  const said = await talk(parent, 6);
  await compact(host, parent);
  return { parent, said: [...said, ...(await talk(parent, 2))] };
}

for (const [what, meta] of Object.entries({
  "an ordinary fork, which does not say where it comes from": {},
  "a side chat": { origin: "side", parentSession: "parent" },
  "a subagent with the context of its parent": { origin: "subagent", parentSession: "parent" },
  "a session after a retracted message": { origin: "rewind", parentSession: "parent" },
})) {
  test(`${what} has the summaries that it names, and pays for none of them again`, async () => {
    const plugin = await install();
    const { parent, said } = await parentWithSummaries();
    const child = await host.fork(parent.session, "child", undefined, meta as never);
    const paid = host.model.ours.length;
    const more = await talk(child, 5);
    await untilReady("child");
    const named = await namedBy(child);
    expect(named.length).toBeGreaterThan(0);
    expect(named.every((one) => one.isRight)).toBe(true);
    await compact(host, child);
    expect(marksIn(await visible(child.session)).toSorted()).toEqual([...said, ...more].toSorted());
    expect(asked(paid)).not.toContain("<m1>");
    expect(host.model.harness).toEqual([]);
    expect((await namedBy(child)).every((one) => one.isRight)).toBe(true);
    // The parent goes its own way.
    const later = await talk(parent, 4);
    await compact(host, parent);
    expect(marksIn(await visible(parent.session)).toSorted()).toEqual(
      [...said, ...later].toSorted(),
    );
    await plugin.dispose();
  });
}

test("a fork of a fork, after the first one is gone, still finds them", async () => {
  await install();
  const { parent, said } = await parentWithSummaries();
  const child = await host.fork(parent.session, "child");
  await talk(child, 1);
  await untilReady("child");
  const grandchild = await host.fork(child.session, "grandchild");
  await host.ctx.parallel("workspace/session-deleted", { sessionIds: ["parent"] as never });
  const more = await talk(grandchild, 5);
  await untilReady("grandchild");
  const named = await namedBy(grandchild);
  expect(named.length).toBeGreaterThan(0);
  expect(named.every((one) => one.isRight)).toBe(true);
  await compact(host, grandchild);
  const seen = marksIn(await visible(grandchild.session));
  expect(seen.toSorted()).toEqual([...said, "<m9>", ...more].toSorted());
});

test("a fork from before a compaction gets only what tells of its own messages", async () => {
  await install();
  const parent = await host.open("parent");
  await talk(parent, 14);
  const early = parent.session.seq - 1;
  await talk(parent, 10);
  await compact(host, parent);
  const child = await host.fork(parent.session, "child", early);
  await talk(child, 1);
  await untilReady("child");
  const store = new LcmStore(sidecarOf(host.dir, "child"), { queryOnly: true });
  const own = new Set(store.allMessages().map((message) => message.id));
  const nodes = store.allSummaries();
  expect(nodes.length).toBeGreaterThan(0);
  expect(nodes.length).toBeLessThan(summariesOf("parent").length);
  for (const node of nodes) {
    expect(store.coveredMessageIds(node.id).every((id) => own.has(id))).toBe(true);
    expect(marksIn(node.text).every((one) => Number(one.slice(2, -1)) <= 14)).toBe(true);
  }
  store.close();
});

test("without a proven origin the ids of the copy stay free, and nothing is lost", async () => {
  const plugin = await install();
  const { parent, said } = await parentWithSummaries();
  const highest = Math.max(...(await namedBy(parent)).map((one) => one.id));
  await plugin.dispose();
  rmSync(sidecarOf(host.dir, "parent"));
  const child = await host.fork(parent.session, "child");
  await install();
  const more = await talk(child, 6);
  await compact(host, child);
  expect(marksIn(await visible(child.session)).toSorted()).toEqual([...said, ...more].toSorted());
  const ids = summariesOf("child").map((node) => node.id);
  expect(Math.min(...ids)).toBeGreaterThan(highest);
  expect((await namedBy(child)).some((one) => one.isRight === false)).toBe(false);
});

test("a sidecar that differs in one word, or did not write the checkpoint, is not the origin", async () => {
  const plugin = await install();
  const { parent } = await parentWithSummaries();
  await plugin.dispose();
  // Two that look like it: with another text, and without the note of its checkpoints.
  const original = sidecarOf(host.dir, "parent");
  for (const [name, change] of [
    ["changed", "UPDATE messages SET text = text || ' not' WHERE role = 'user'"],
    ["unnoted", "DELETE FROM notes"],
  ] as const) {
    copyFileSync(original, sidecarOf(host.dir, name));
    const db = new DatabaseSync(sidecarOf(host.dir, name));
    db.exec(change);
    db.close();
  }
  rmSync(original);
  const child = await host.fork(parent.session, "child");
  await install();
  await talk(child, 1);
  await untilReady("child");
  expect(summariesOf("child")).toEqual([]);
});

test("a fork takes over no half summaries when the summarizer gave up in the middle", async () => {
  await install({ summaryTokens: 1_500 });
  const parent = await host.open("s");
  for (let turn = 0; turn < 12; turn += 1) await say(parent, large(`<m${(mark += 1)}>`));
  failFrom(host, 5);
  await compact(host, parent);
  host.model.onRequest = undefined;
  const child = await host.fork(parent.session, "child");
  await say(child, large(`<m${(mark += 1)}>`));
  await untilReady("child");
  expect(lostIn(host.dir, "s")).toEqual([]);
  expect(lostIn(host.dir, "child")).toEqual([]);
  await compact(host, child);
  const all = Array.from({ length: mark }, (_, index) => `<m${index + 1}>`);
  expect(marksIn(await visible(child.session)).toSorted()).toEqual(all.toSorted());
});

test("forks that begin while their origin is being summarized pay for nothing twice", async () => {
  // The harness compacts at 27,232 tokens then, and preparing begins at 19,062.
  host.model.contextWindow = 60_000;
  await install();
  let isSlow = true;
  host.model.onRequest = async (options) => {
    if (isSlow && options.purpose === "lossless-summary") {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  };
  const parent = await host.open("parent");
  const long = async (agent: Agent, turns: number): Promise<void> => {
    for (let turn = 0; turn < turns; turn += 1) {
      await say(agent, `<m${(mark += 1)}> ${"word ".repeat(795)}`);
    }
  };
  while (host.model.ours.length === 0) await long(parent, 1);
  const children = await Promise.all(
    [1, 2, 3, 4, 5].map((n) => host.fork(parent.session, `child${n}`)),
  );
  for (const child of children) await long(child, 1);
  isSlow = false;
  for (const child of children) {
    const { id } = child.session;
    await untilReady(id);
    await until(() => summariesOf(id).length > 0);
  }
  // Long enough for one of them to begin a pass that it should not make.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const paid = host.model.ours
    .filter((one) => JSON.stringify(one.messages).includes("word word"))
    .flatMap((one) => [...new Set(marksIn(JSON.stringify(one.messages)))]);
  expect(paid.length).toBe(new Set(paid).size);
});

test("a summary of the harness that quotes ours does not hide the origin", async () => {
  await install();
  const { parent } = await parentWithSummaries();
  const quoted = (await visible(parent.session)).match(/\[lcm:summary #\d+ [^\]]*\]/)![0];
  host.model.failure = { code: "AUTH", message: "no key" };
  host.model.quote = quoted;
  await compact(host, parent);
  host.model.quote = "";
  host.model.failure = undefined;
  expect(await visible(parent.session)).toContain("the harness: ");
  const child = await host.fork(parent.session, "child");
  await talk(child, 1);
  await untilReady("child");
  expect(summariesOf("child").length).toBeGreaterThan(0);
});
