import { existsSync, rmSync } from "node:fs";

import type { Agent } from "@deepseek-ai/dsh-agent";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { LcmStore, readMetricRows } from "lossless-core";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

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
let onScreen: string[];
let mark: number;
beforeEach(async () => {
  onScreen = [];
  mark = 0;
  vi.spyOn(console, "error").mockImplementation((text: string) => void onScreen.push(text));
  home = newHome();
  host = await startHost(home);
  // The harness compacts at 27,232 tokens then, and preparing begins at 19,062.
  host.model.contextWindow = 60_000;
});
afterEach(async () => {
  vi.useRealTimers();
  await host.stop();
  rmSync(home, { recursive: true, force: true });
});

const install = (more: Config = {}) =>
  host.install(Object.assign({ sidecarDir: host.dir, summaryTokens: 600 }, more));
/** About 1,000 tokens. */
const talk = async (agent: Agent, turns: number): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1) {
    await say(agent, `<m${(mark += 1)}> ${"word ".repeat(795)}`);
  }
};
const allMarks = (): string[] => Array.from({ length: mark }, (_, index) => `<m${index + 1}>`);
const rows = (kind: string): Array<Record<string, unknown>> =>
  (readMetricRows(host.dir) as Array<Record<string, unknown>>).filter((row) => row.kind === kind);
const asked = (): string[] =>
  host.model.ours.flatMap((one) => [...new Set(marksIn(JSON.stringify(one.messages)))]);

test("old messages are summarized before the harness has to wait for it", async () => {
  await install();
  const agent = await host.open("s");
  await talk(agent, 17);
  expect(host.model.ours).toEqual([]);
  await talk(agent, 7);
  await until(() => rows("pass").length > 0);
  expect(rows("pass")[0]).toMatchObject({ stage: "async", outcome: "stored" });
  const ahead = asked();
  expect(ahead).toContain("<m1>");
  // The newest ones wait.
  expect(ahead).not.toContain(`<m${mark}>`);

  await compact(host, agent);
  expect(rows("checkpoint")).toHaveLength(1);
  expect(rows("checkpoint")[0]).toMatchObject({ action: "lossless" });
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
  expect(host.model.harness).toEqual([]);
  // What was prepared is not paid for again.
  const leaves = host.model.ours.filter((one) => JSON.stringify(one.messages).includes("word"));
  const paid = leaves.flatMap((one) => marksIn(JSON.stringify(one.messages)));
  expect(paid.toSorted()).toEqual(allMarks().toSorted());
});

test("a short session pays for nothing, and neither does one that must not prepare", async () => {
  await install({ prepareAt: 1 });
  const agent = await host.open("s");
  await talk(agent, 24);
  expect(host.model.ours).toEqual([]);
});

test("a long history is prepared in several passes, each within its budget", async () => {
  host.model.contextWindow = 200_000;
  const agent = await host.open("s");
  await talk(agent, 120);
  await install({ summarizerTokensPerPass: 40_000 });
  await talk(agent, 1);
  // Then what still waits fits into the pass that the compaction can wait for.
  await until(() => rows("pass").length >= 4);
  expect(rows("pass").every((row) => row.outcome === "stored")).toBe(true);
  expect(rows("summarizer-capped")).toEqual([]);
  await compact(host, agent);
  expect(rows("checkpoint")[0]).toMatchObject({ action: "lossless" });
});

test("a summarizer that fails is left alone after three tries, and is told of once", async () => {
  host.model.contextWindow = 200_000;
  await install({ prepareAt: 0.05 });
  host.model.failure = { code: "AUTH", message: "no key" };
  const agent = await host.open("s");
  await talk(agent, 30);
  for (let tries = 1; tries <= 3; tries += 1) {
    await talk(agent, 12);
    await until(() => rows("pass").length === tries);
  }
  for (let round = 0; round < 3; round += 1) {
    await talk(agent, 12);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(rows("pass").map((row) => row.outcome)).toEqual(["failed", "failed", "failed"]);
  expect(onScreen).toHaveLength(1);
  expect(onScreen[0]).toContain("could not be summarized ahead");

  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });
  host.model.failure = undefined;
  await talk(agent, 12);
  await until(() => rows("pass").length > 3);
  expect(rows("pass")[3]).toMatchObject({ outcome: "stored" });
});

test("what is prepared is whole, or it is not there", async () => {
  host.model.contextWindow = 200_000;
  await install({ prepareAt: 0.2 });
  const agent = await host.open("s");
  failFrom(host, 4);
  for (let turn = 0; turn < 24; turn += 1) await say(agent, large(`<m${(mark += 1)}>`));
  await until(() => rows("pass").length > 0);
  expect(rows("pass")[0]).toMatchObject({ stage: "async", outcome: "incomplete" });
  expect(lostIn(host.dir, "s")).toEqual([]);
  const paid = new Set(asked().slice(0, 3));

  const before = host.model.ours.length;
  host.model.onRequest = undefined;
  await compact(host, agent);
  expect(rows("checkpoint")[0]).toMatchObject({ action: "lossless" });
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
  expect(lostIn(host.dir, "s")).toEqual([]);
  // What it had before is not paid for again.
  const again = host.model.ours
    .slice(before)
    .filter((one) => JSON.stringify(one.messages).includes("word"));
  const marks = again.flatMap((one) => marksIn(JSON.stringify(one.messages)));
  expect(marks.filter((one) => paid.has(one))).toEqual([]);
});

/** Holds our requests until it is told to go on. */
function gate(): { open: () => void; reached: () => boolean } {
  let open = (): void => {};
  let isReached = false;
  const opened = new Promise<void>((resolve) => (open = resolve));
  host.model.onRequest = async (options: GenerateOptions) => {
    if (options.purpose !== "lossless-summary") return;
    isReached = true;
    await opened;
  };
  return { open, reached: () => isReached };
}

test("a compaction in the middle of it waits, and pays only for the rest", async () => {
  await install();
  const held = gate();
  const agent = await host.open("s");
  await talk(agent, 22);
  await until(held.reached);
  const compacting = compact(host, agent);
  await new Promise((resolve) => setTimeout(resolve, 50));
  held.open();
  expect(await compacting).toContain("Compacted");
  const leaves = host.model.ours.filter((one) => JSON.stringify(one.messages).includes("word"));
  const paid = leaves.flatMap((one) => marksIn(JSON.stringify(one.messages)));
  expect(paid.toSorted()).toEqual(allMarks().toSorted());
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
});

test("a session that is closed in the middle keeps what is being written", async () => {
  await install();
  const held = gate();
  const handle = await host.ctx.agents.create({
    sessionId: "s" as never,
    agentOptions: { provider: "stand-in", model: "m" },
  });
  await talk(handle.agent, 22);
  await until(held.reached);
  await handle.dispose();
  held.open();
  await until(() => rows("pass").length > 0 && !existsSync(`${sidecarOf(host.dir, "s")}-wal`));
  expect(rows("pass")).toMatchObject([{ outcome: "stored" }]);
  const store = new LcmStore(sidecarOf(host.dir, "s"), { queryOnly: true });
  expect(store.allSummaries().length).toBeGreaterThan(0);
  store.close();
});

test("a session that is deleted in the middle leaves nothing behind", async () => {
  await install();
  gate();
  const handle = await host.ctx.agents.create({
    sessionId: "s" as never,
    agentOptions: { provider: "stand-in", model: "m" },
  });
  await talk(handle.agent, 22);
  await until(() => host.model.ours.length > 0);
  await handle.dispose();
  await host.ctx.parallel("workspace/session-deleted", { sessionIds: ["s"] as never });
  await until(() => !existsSync(sidecarOf(host.dir, "s")));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(existsSync(sidecarOf(host.dir, "s"))).toBe(false);
});

test("unloading the plugin does not wait for a model", async () => {
  const plugin = await install();
  gate();
  const agent = await host.open("s");
  await talk(agent, 22);
  await until(() => host.model.ours.length > 0);
  await plugin.dispose();
  expect(onScreen).toEqual([]);
});

test("nothing is prepared in a process that ends with its answer", async () => {
  host.ctx.provide("headlessStartup" as never, { task: "go" } as never);
  await install();
  const agent = await host.open("s");
  await talk(agent, 24);
  expect(host.model.ours).toEqual([]);
  // Whoever has to be told of the old messages is told of them at a compaction.
  await compact(host, agent);
  expect(rows("checkpoint")[0]).toMatchObject({ action: "lossless" });
});

test("a number that is none is refused", async () => {
  await expect(install({ prepareAt: Number.NaN })).rejects.toThrow("prepareAt has to be a number");
});

test("while a compaction waits, no other part is begun", async () => {
  host.model.contextWindow = 200_000;
  const agent = await host.open("s");
  await talk(agent, 120);
  await install({ summarizerTokensPerPass: 40_000 });
  let isSlow = true;
  host.model.onRequest = async (options) => {
    if (isSlow && options.purpose === "lossless-summary") {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  };
  await talk(agent, 1);
  await until(() => host.model.ours.length > 0);
  await compact(host, agent);
  // Too much is missing for the pass of a compaction, so the harness writes it at once.
  expect(rows("checkpoint")[0]).toMatchObject({ action: "harness", reason: "too-much" });
  expect(rows("pass")).toHaveLength(1);
  isSlow = false;
});

test("a message that no model can summarize does not hold up those behind it", async () => {
  host.model.contextWindow = 200_000;
  await install({ prepareAt: 0.1 });
  const agent = await host.open("s");
  host.model.onRequest = (options) => {
    const isBad = JSON.stringify(options.messages).includes("<m3> ");
    if (options.purpose === "lossless-summary" && isBad) throw new Error("refused by a filter");
  };
  // It is tried three times, a part at a time. Then what is behind it goes on.
  while (mark < 140 && !rows("pass").some((row) => row.outcome === "stored")) {
    const [passes, requests] = [rows("pass").length, host.model.ours.length];
    await talk(agent, 4);
    // On a busy machine a pass takes longer than the conversation.
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (host.model.ours.length > requests) await until(() => rows("pass").length > passes);
  }
  expect(rows("pass").map((row) => row.outcome)).toEqual([
    "incomplete",
    "incomplete",
    "incomplete",
    "stored",
  ]);
});

test("ours takes the place of a summary that the harness wrote only for want of one", async () => {
  await install();
  const agent = await host.open("s");
  host.model.failure = { code: "RATE_LIMIT", message: "429 too many requests" };
  await talk(agent, 20);
  await compact(host, agent);
  expect(await visible(agent.session)).toContain("the harness: ");
  host.model.failure = undefined;
  await talk(agent, 22);
  await until(() => rows("pass").some((row) => row.outcome === "stored"));
  await until(() => new Set(asked()).has("<m1>"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await compact(host, agent);
  const seen = await visible(agent.session);
  expect(seen).not.toContain("the harness: ");
  expect(new Set(marksIn(seen))).toEqual(new Set(allMarks()));
});
