import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { LcmStore, SidecarStores } from "lossless-core";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

import { sessionNotedIn } from "../src/log-place.ts";
import { stemOf } from "../src/sidecar-name.ts";
import {
  expectedIds,
  type Host,
  newHome,
  say,
  sidecarOf,
  startHost,
  stored,
  until,
} from "./support/host.ts";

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
let onScreen: string[] = [];
beforeEach(() => {
  onScreen = [];
  vi.spyOn(console, "error").mockImplementation((text: string) => void onScreen.push(text));
});
afterEach(async () => {
  vi.useRealTimers();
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

/** Lets the pause after a failure pass. */
function later(): void {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * 60_000 });
}

/** A failure can come just after the clock was moved, and then another pause begins. */
async function untilStored(host: Host, agent: Agent): Promise<void> {
  for (;;) {
    later();
    await say(agent, "again");
    const expected = await expectedIds(agent.session);
    for (let look = 0; look < 20; look += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const found = ids(host, agent.session.id);
      if (found.length === expected.length) return expect(found).toEqual(expected);
    }
  }
}

test("a folder that cannot be used costs the session nothing, and is told once", async () => {
  const path = home();
  const host = await start(path);
  writeFileSync(join(path, "lossless"), "a file is in the way");
  const plugin = await host.install();
  const agent = await host.open("s");
  await say(agent, "one");
  await until(() => host.warnings.length > 0);
  later();
  await say(agent, "two");
  expect(host.model.requests).toHaveLength(2);
  expect(host.warnings).toHaveLength(1);
  expect(onScreen).toHaveLength(1);
  expect(onScreen[0]).toContain("deepseek-lossless: Session s: Its messages cannot be stored now");
  // Once it can be used, the next message brings everything in.
  rmSync(join(path, "lossless"));
  mkdirSync(join(path, "lossless"));
  await untilStored(host, agent);
  await plugin.dispose();
});

test("a file that another process holds does not hold up the session", async () => {
  const host = await start(home());
  const plugin = await host.install();
  const agent = await host.open("s");
  await say(agent, "one");
  const expected = await expectedIds(agent.session);
  await until(() => ids(host, "s").length === expected.length);
  const other = new DatabaseSync(sidecarOf(host.dir, "s"));
  other.exec("BEGIN IMMEDIATE");
  const tries = vi.spyOn(LcmStore.prototype, "transaction");
  for (let turn = 0; turn < 5; turn += 1) {
    host.model.replies.push({ tool: "look", args: { what: "it" } });
    await say(agent, `turn ${turn}`);
    await until(() => onScreen.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // It waits once, not for every event.
  expect(tries).toHaveBeenCalledTimes(1);
  tries.mockRestore();
  expect(onScreen).toHaveLength(1);
  other.exec("ROLLBACK");
  other.close();
  await untilStored(host, agent);
  await plugin.dispose();
});

test("nothing is stored before the harness has it on its disk", async () => {
  const host = await start(home());
  const plugin = await host.install();
  const agent = await host.open("s");
  await say(agent, "one");
  const known = (await expectedIds(agent.session)).length;
  await until(() => ids(host, "s").length === known);
  const atFlush: number[] = [];
  host.ctx.on("session/flush", async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    atFlush.push(ids(host, "s").length);
  });
  agent.session.append(
    "user/message",
    createUserMessage({ content: [{ type: "text", text: "two" }], source: { kind: "user" } }),
    { surfaceOp: "append" },
  );
  await plugin.dispose();
  expect(atFlush[0]).toBe(known);
  expect(ids(host, "s")).toHaveLength(known + 1);
});

test("a message that the log does not have is not part of the conversation", async () => {
  const path = home();
  const first = await start(path);
  await first.install();
  await say(await first.open("s"), "one");
  await first.stop();
  // Written by a version that did not wait for the harness, just before a crash.
  const store = new LcmStore(sidecarOf(first.dir, "s"));
  store.insertMessage({ entryId: "lost", role: "user", text: "lost", tokens: 1, timestamp: 1 });
  store.close();
  const second = await start(path);
  const plugin = await second.install();
  const agent = await second.resume("s");
  await say(agent, "two");
  await plugin.dispose();
  const rows = stored(second.dir, "s");
  expect(rows.filter((row) => row.removedAt !== undefined).map((row) => row.entryId)).toEqual([
    "lost",
  ]);
  expect(rows.filter((row) => row.removedAt === undefined).map((row) => row.entryId)).toEqual(
    await expectedIds(agent.session),
  );
});

test("a harness that gives fewer events than asked, or none, does not hang the plugin", async () => {
  const host = await start(home());
  const agent = await host.open("s");
  await say(agent, "one");
  await say(agent, "two");
  const { session } = agent;
  const readEvents = session.readEvents.bind(session);
  session.readEvents = async (from, to) => (await readEvents(from, to)).slice(0, 2);
  const plugin = await host.install();
  await plugin.dispose();
  session.readEvents = async () => [];
  const again = await host.install({ sidecarDir: join(host.dir, "other") });
  await again.dispose();
  session.readEvents = readEvents;
  expect(ids(host, "s")).toEqual(await expectedIds(session));
  expect(onScreen).toHaveLength(1);
  expect(onScreen[0]).toContain("gave no events");
});

test("sessions whose ids look alike do not share a file, and none leaves the folder", async () => {
  const host = await start(home());
  const plugin = await host.install();
  const long = "x".repeat(240);
  const alike = [
    "team.alpha",
    "team_alpha",
    "team:alpha",
    "team~003Aalpha",
    "../team",
    "..",
    "Team.alpha",
    "TEAM.ALPHA",
    long,
    long.toUpperCase(),
  ];
  const agents = await Promise.all(alike.map((id) => host.open(id)));
  for (const agent of agents) await say(agent, `in ${agent.session.id}`);
  await plugin.dispose();
  // macOS and Windows take `A` and `a` for the same file, and the harness names the folder
  // of a session with its id as it is. So there it can write only one of such sessions. Its
  // own ids have no capitals.
  const isOneFile = existsSync(join(dirname(host.dir), basename(host.dir).toUpperCase()));
  const fileOf = (id: string): string => (isOneFile ? id.toLowerCase() : id);
  const isStored = (id: string): boolean => stored(host.dir, id).length > 0;
  const kept = alike.filter(isStored);
  expect(kept.map(fileOf).toSorted()).toEqual([...new Set(alike.map(fileOf))].toSorted());
  for (const id of alike) {
    const said = stored(host.dir, id).filter((row) => row.role === "user");
    expect(said.map((row) => row.text)).toEqual(isStored(id) ? [`in ${id}`] : []);
    const complaint = `Session ${id}: The harness itself cannot write it`;
    expect(
      onScreen.some((text) => text.includes(complaint)),
      id,
    ).toBe(!isStored(id));
  }
  const files = readdirSync(host.dir).filter((name) => name.endsWith(".sqlite"));
  expect(files).toHaveLength(kept.length);
  const stems = files.map((name) => name.slice(0, -".sqlite".length));
  // As on a disk that takes `A` and `a` for the same.
  expect(new Set(stems.map((stem) => stem.toLowerCase())).size).toBe(kept.length);
  expect(new Set(alike.map((id) => stemOf(id).toLowerCase())).size).toBe(alike.length);
  expect(stems.every((stem) => stem.length <= 200)).toBe(true);
  // Each one says whose it is.
  for (const stem of stems) {
    const store = new LcmStore(join(host.dir, `${stem}.sqlite`), { queryOnly: true });
    expect(stemOf(sessionNotedIn(store)!)).toBe(stem);
    store.close();
  }
});

const agentOptions = { provider: "stand-in", model: "m" };
/** SQLite removes the second file when the plugin lets go of the sidecar. */
const isReleased = (path: string): boolean => existsSync(path) && !existsSync(`${path}-wal`);

test("a session that the harness cannot write is stored when it ends", async () => {
  const host = await start(home());
  await host.install();
  host.ctx.sessions.flush = () => Promise.reject(new Error("the disk is full"));
  const handle = await host.ctx.agents.create({ sessionId: "s" as never, agentOptions });
  await say(handle.agent, "one");
  await until(() => onScreen.length > 0);
  expect(onScreen[0]).toContain("The harness itself cannot write it: the disk is full.");
  expect(ids(host, "s")).toEqual([]);
  const expected = await expectedIds(handle.agent.session);
  await handle.dispose();
  await until(() => isReleased(sidecarOf(host.dir, "s")));
  expect(ids(host, "s")).toEqual(expected);
});

test("a session whose log is nowhere does not keep a later one from noting its own", async () => {
  const host = await start(home());
  await host.install();
  const { sessionPersistence } = host.ctx;
  const stat = sessionPersistence.stat.bind(sessionPersistence);
  let isLate = true;
  sessionPersistence.stat = async (id, options) => {
    const found = await stat(id, options);
    if (found === undefined || (String(id) !== "nowhere" && !isLate)) return found;
    const { location: _location, ...rest } = found;
    return rest;
  };
  for (const id of ["nowhere", "late"]) {
    const handle = await host.ctx.agents.create({ sessionId: id as never, agentOptions });
    await say(handle.agent, "one");
    await handle.dispose();
    // The harness has written the log of the second one only when all of it was read here.
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (id === "late") isLate = false;
    await until(() => isReleased(sidecarOf(host.dir, id)));
  }
  const placed = ["nowhere", "late"].map((id) => {
    const store = new LcmStore(sidecarOf(host.dir, id), { queryOnly: true });
    try {
      return sessionNotedIn(store);
    } finally {
      store.close();
    }
  });
  expect(placed).toEqual([undefined, "late"]);
});

test("a sidecar that cannot be closed or deleted does not end the harness", async () => {
  const host = await start(home());
  await host.install();
  const handle = await host.ctx.agents.create({
    sessionId: "s" as never,
    agentOptions: { provider: "stand-in", model: "m" },
  });
  await say(handle.agent, "one");
  const release = vi.spyOn(SidecarStores.prototype, "release").mockImplementation(() => {
    throw new Error("it is stuck");
  });
  const unhandled: unknown[] = [];
  const take = (error: unknown): void => void unhandled.push(error);
  process.on("unhandledRejection", take);
  await handle.dispose();
  await until(() => onScreen.length === 1);
  await host.ctx.parallel("workspace/session-deleted", { sessionIds: ["s"] as never });
  await until(() => onScreen.length === 2);
  release.mockRestore();
  process.off("unhandledRejection", take);
  expect(onScreen.join()).toMatch(/could not be closed.*could not be deleted/);
  expect(unhandled).toEqual([]);
});

test("what the harness deletes is deleted here too, and nothing else", async () => {
  const host = await start(home());
  const plugin = await host.install();
  const handle = await host.ctx.agents.create({
    sessionId: "gone" as never,
    agentOptions: { provider: "stand-in", model: "m" },
  });
  await say(handle.agent, "a secret");
  const kept = await host.open("kept");
  await say(kept, "stays");
  await handle.dispose();
  await until(() => existsSync(sidecarOf(host.dir, "gone")));
  // One that the plugin has not opened since it was started belongs to it as well.
  copyFileSync(sidecarOf(host.dir, "gone"), sidecarOf(host.dir, "older"));
  await host.ctx.parallel("workspace/session-deleted", { sessionIds: ["gone", "older"] as never });
  await until(() => !existsSync(sidecarOf(host.dir, "older")));
  const left = readdirSync(host.dir).filter((name) => !name.startsWith("kept"));
  expect(left).toEqual([]);
  await plugin.dispose();
  expect(ids(host, "kept")).toEqual(await expectedIds(kept.session));
  expect(onScreen).toEqual([]);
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
  // SQLite removes the second file when the last one closes the database. A look into it
  // before that, or after, can leave one behind.
  const file = sidecarOf(host.dir, "s");
  await until(() => existsSync(file) && !existsSync(`${file}-wal`));
  expect(ids(host, "s")).toEqual(expected);
  const again = await host.resume("s");
  await say(again, "back");
  await plugin.dispose();
  expect(ids(host, "s")).toEqual(await expectedIds(again.session));
  expect(host.warnings).toEqual([]);
});
