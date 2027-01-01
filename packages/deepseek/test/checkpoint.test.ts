import { rmSync } from "node:fs";

import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import { estimateTokens, LcmStore, readMetricRows } from "lossless-core";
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
  type StandIn,
  until,
  visible,
} from "./support/host.ts";

let home: string;
let host: Host;
beforeEach(async () => {
  home = newHome();
  host = await startHost(home);
});
afterEach(async () => {
  await host.stop();
  rmSync(home, { recursive: true, force: true });
});

const OPTIONS = { summaryTokens: 400 };
const install = (more: Config = {}) =>
  host.install(Object.assign({ sidecarDir: host.dir }, OPTIONS, more));

let mark = 0;
beforeEach(() => {
  mark = 0;
});
/** A message with a mark of its own, long enough to be worth a summary. */
const long = (): string => `<m${(mark += 1)}> ${"word ".repeat(250)}`;
const allMarks = (): string[] => Array.from({ length: mark }, (_, index) => `<m${index + 1}>`);
const talk = async (agent: Parameters<typeof say>[0], turns: number): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1) await say(agent, long());
};
const decisions = (): unknown[] =>
  (readMetricRows(host.dir) as Array<Record<string, unknown>>)
    .filter((row) => row["kind"] === "checkpoint")
    .map((row) => row["reason"] ?? row["action"]);

test("a compaction gets the summaries of the sidecar, and the harness asks for none", async () => {
  await install();
  const agent = await host.open("s");
  await talk(agent, 6);
  expect(await compact(host, agent)).toContain("Compacted");
  const seen = await visible(agent.session);
  expect(seen).toContain("[lcm:summary #");
  expect(marksIn(seen).toSorted()).toEqual(allMarks().toSorted());
  expect(host.model.harness).toEqual([]);
  expect(decisions()).toEqual(["lossless"]);

  // The next one pays only for what came after.
  const paid = host.model.ours.length;
  await talk(agent, 4);
  expect(await compact(host, agent)).toContain("Compacted");
  const asked = host.model.ours.slice(paid).flatMap((one) => marksIn(JSON.stringify(one.messages)));
  expect(asked.some((one) => ["<m7>", "<m8>", "<m9>", "<m10>"].includes(one))).toBe(true);
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
});

test("the harness compacts by itself in the middle of the work, and gets them too", async () => {
  await install();
  // Its threshold is 32,768 tokens below the window.
  host.model.contextWindow = 40_000;
  const agent = await host.open("s");
  await talk(agent, 30);
  expect(new Set(decisions())).toEqual(new Set(["lossless"]));
  expect(host.model.harness).toEqual([]);
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
});

test("after a summary of the harness, ours goes on: nothing twice, nothing lost", async () => {
  await install();
  const agent = await host.open("s");
  await talk(agent, 6);
  host.model.failure = { code: "AUTH", message: "no key" };
  expect(await compact(host, agent)).toContain("Compacted");
  expect(host.model.harness).toHaveLength(1);
  expect(decisions()).toEqual(["failed"]);
  expect(await visible(agent.session)).toContain("the harness: <m1>");

  host.model.failure = undefined;
  const paid = host.model.ours.length;
  await talk(agent, 6);
  expect(await compact(host, agent)).toContain("Compacted");
  const seen = await visible(agent.session);
  expect(seen).toContain("the harness: <m1>");
  expect(seen).toContain("ours: ");
  expect(marksIn(seen).toSorted()).toEqual(allMarks().toSorted());
  // What the harness summarized is not paid for again.
  const asked = host.model.ours.slice(paid).flatMap((one) => marksIn(JSON.stringify(one.messages)));
  expect(asked).not.toContain("<m1>");

  // And a third time, over both.
  await talk(agent, 6);
  expect(await compact(host, agent)).toContain("Compacted");
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
  expect(host.model.harness).toHaveLength(1);
});

test("a late install takes the summary of the harness as it is", async () => {
  const agent = await host.open("s");
  await talk(agent, 6);
  await compact(host, agent);
  await install();
  await talk(agent, 6);
  await compact(host, agent);
  const seen = await visible(agent.session);
  expect(marksIn(seen).toSorted()).toEqual(allMarks().toSorted());
  expect(seen).toContain("the harness: <m1>");
  expect(host.model.ours.flatMap((one) => marksIn(JSON.stringify(one.messages)))).not.toContain(
    "<m1>",
  );
});

test("a summarizer that fails, is silent or is unknown leaves the work to the harness", async () => {
  await install({ summarizer: ["stand-in/missing"] });
  const agent = await host.open("s");
  await talk(agent, 5);
  host.model.failure = { code: "TIMEOUT", message: "stream idle timeout" };
  const before = host.model.ours.length;
  expect(await compact(host, agent)).toContain("Compacted");
  // Silent models are not asked for every part.
  expect(host.model.ours.length - before).toBeLessThanOrEqual(5);
  expect(host.warnings.join()).toContain("stand-in/missing");
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
  const store = new LcmStore(sidecarOf(host.dir, "s"), { queryOnly: true });
  expect(store.allSummaries()).toEqual([]);
  store.close();
});

const talkLarge = async (agent: Parameters<typeof say>[0], turns: number): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1) await say(agent, large(`<m${(mark += 1)}>`));
};
/** The marks of the requests for parts of the conversation, not for summaries of them. */
const askedFor = (from = 0): string[] =>
  host.model.ours
    .slice(from)
    .filter((one) => JSON.stringify(one.messages).includes("word"))
    .flatMap((one) => marksIn(JSON.stringify(one.messages)));

test("a summarizer that gives up in the middle costs the model no message", async () => {
  await install({ summaryTokens: 1_500 });
  const agent = await host.open("s");
  await talkLarge(agent, 24);
  failFrom(host, 6);
  expect(await compact(host, agent)).toContain("Compacted");
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
  expect(host.model.harness).toHaveLength(1);
  // It is not asked for the other parts, each of them twice.
  expect(host.model.ours.length).toBeLessThan(16);
  expect(lostIn(host.dir, "s")).toEqual([]);

  host.model.onRequest = undefined;
  await talkLarge(agent, 8);
  await compact(host, agent);
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
  expect(decisions()).toEqual(["failed", "lossless"]);
});

test("what is paid for is kept when a compaction fails, or somebody cancels it", async () => {
  await install({ summaryTokens: 1_500 });
  const agent = await host.open("s");
  await talkLarge(agent, 12);
  const cancel = new AbortController();
  host.model.onRequest = (options) => {
    if (options.purpose === "lossless-summary" && host.model.ours.length > 6) cancel.abort();
  };
  expect(await compact(host, agent, cancel.signal).catch(String)).toMatch(/cancel|abort/i);
  await until(() => decisions().length > 0);
  expect(decisions()).toEqual(["aborted"]);
  expect(lostIn(host.dir, "s")).toEqual([]);
  const store = new LcmStore(sidecarOf(host.dir, "s"), { queryOnly: true });
  const kept = store.allSummaries().flatMap((node) => marksIn(node.text));
  store.close();

  host.model.onRequest = undefined;
  const before = host.model.ours.length;
  await agent.whenIdle();
  expect(await compact(host, agent)).toContain("Compacted");
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
  expect(kept.length).toBeGreaterThan(0);
  expect(askedFor(before).filter((one) => kept.includes(one))).toEqual([]);
  expect(decisions()).toEqual(["aborted", "lossless"]);
});

test("summaries that cannot be merged are not handed over in shreds", async () => {
  await install({ summaryTokens: 400 });
  const agent = await host.open("s");
  host.model.padding = "detail ".repeat(200);
  await talkLarge(agent, 8);
  // The eight parts work, and merging them does not.
  failFrom(host, 9);
  await compact(host, agent);
  expect(host.model.harness).toHaveLength(1);
  const seen = await visible(agent.session);
  expect(seen).not.toContain("lcm:stub");
  expect(marksIn(seen).toSorted()).toEqual(allMarks().toSorted());
});

test("a summary a little over the budget is handed over whole", async () => {
  await install({ summaryTokens: 400 });
  const agent = await host.open("s");
  host.model.padding = "detail ".repeat(300);
  await talk(agent, 6);
  await compact(host, agent);
  const seen = await visible(agent.session);
  expect(decisions()).toEqual(["lossless"]);
  expect(seen).not.toContain("lcm:stub");
  // The tests trim the space behind the last one.
  expect(seen.match(/detail/g)).toHaveLength(300);
});

test("summaries of up to four times the budget are handed over, and longer ones are not", async () => {
  await install({ summaryTokens: 400 });
  // One summary stands for all in the end: of about 1,300 tokens, then of about 1,900.
  for (const [id, words, decision] of [
    ["fits", 700, "lossless"],
    ["too-long", 1_080, "too-long"],
  ] as const) {
    mark = 0;
    const agent = await host.open(id);
    host.model.padding = "detail ".repeat(words);
    await talkLarge(agent, 8);
    await compact(host, agent);
    expect(decisions().at(-1)).toBe(decision);
    expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
  }
});

test("a tool that is only shortened, as the user wants it, is no reason to give up", async () => {
  await install({ mechanicalTools: ["look"] });
  const agent = await host.open("s");
  await talk(agent, 3);
  host.model.replies.push({ tool: "look", args: { what: `<m9> ${"word ".repeat(3_000)}` } });
  await talk(agent, 3);
  await compact(host, agent);
  expect(decisions()).toEqual(["lossless"]);
});

test("a summarizer that was silent for minutes is not waited for again and again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await install();
    const agent = await host.open("s");
    host.model.onRequest = (options) => {
      if (options.purpose !== "lossless-summary") return;
      vi.setSystemTime(Date.now() + 5 * 60_000);
    };
    host.model.failure = { code: "TIMEOUT", message: "stream idle timeout" };
    await talk(agent, 6);
    await compact(host, agent);
    const asked = host.model.ours.length;
    await talk(agent, 6);
    await compact(host, agent);
    expect(host.model.ours).toHaveLength(asked);
    expect(host.model.harness).toHaveLength(2);
    expect(decisions()).toEqual(["failed", "resting"]);

    vi.setSystemTime(Date.now() + 61 * 60_000);
    host.model.onRequest = undefined;
    // One that takes long to fail, but says why, is asked again at once.
    host.model.failure = { code: "RATE_LIMIT", message: "too many requests" };
    host.model.onRequest = (options) => {
      if (options.purpose === "lossless-summary") vi.setSystemTime(Date.now() + 2 * 60_000);
    };
    await talk(agent, 6);
    await compact(host, agent);
    host.model.onRequest = undefined;
    host.model.failure = undefined;
    await talk(agent, 6);
    await compact(host, agent);
    expect(decisions()).toEqual(["failed", "resting", "failed", "lossless"]);
  } finally {
    vi.useRealTimers();
  }
});

test("too little to be worth it, or more than the budget, is left to the harness", async () => {
  await install({ summarizerTokensPerPass: 2_000 });
  const agent = await host.open("s");
  await say(agent, "<m1> short");
  await compact(host, agent);
  mark = 1;
  await talk(agent, 12);
  await compact(host, agent);
  expect(decisions()).toEqual(["small", "too-much"]);
  expect(host.model.ours).toEqual([]);
});

test("a cancelled compaction changes nothing", async () => {
  await install();
  const agent = await host.open("s");
  await talk(agent, 6);
  const before = await visible(agent.session);
  const cancel = new AbortController();
  host.model.onRequest = (options) => {
    if (options.purpose === "lossless-summary") cancel.abort();
  };
  expect(await compact(host, agent, cancel.signal).catch(String)).toMatch(/cancel|abort/i);
  host.model.onRequest = undefined;
  expect(await visible(agent.session)).toBe(before);
  await until(() => decisions().length > 0);
  expect(decisions()).toEqual(["aborted"]);
  expect(host.model.harness).toEqual([]);
  await agent.whenIdle();
  expect(await compact(host, agent)).toContain("Compacted");
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
});

test("a masked key does not reach a summarizer, nor the checkpoint", async () => {
  await install();
  const agent = await host.open("s");
  const key = `sk-${"a1B2c3D4".repeat(5)}`;
  await say(agent, `${long()} the key is ${key}`);
  await talk(agent, 5);
  await compact(host, agent);
  expect(JSON.stringify(host.model.ours.map((one) => one.messages))).not.toContain(key);
  expect(await visible(agent.session)).not.toContain(key);
});

test("a long session keeps its memory small, also with a summary of the harness in front", async () => {
  await install();
  const agent = await host.open("s");
  await talk(agent, 6);
  host.model.failure = { code: "AUTH", message: "no key" };
  await compact(host, agent);
  host.model.failure = undefined;
  host.model.padding = "and more ".repeat(60);
  const sizes: number[] = [];
  for (let round = 0; round < 8; round += 1) {
    await talk(agent, 5);
    expect(await compact(host, agent)).toContain("Compacted");
    sizes.push(estimateTokens(await visible(agent.session)));
  }
  expect(host.model.harness).toHaveLength(1);
  expect(await visible(agent.session)).toContain("the harness: <m1>");
  // The preamble of the harness and its summary take some of it, ours at most 400.
  expect(Math.max(...sizes), sizes.join(" ")).toBeLessThan(900);
});

test("a message that the harness has lost is told to nobody", async () => {
  await install();
  await talk(await host.open("s"), 6);
  await host.stop();
  const store = new LcmStore(sidecarOf(host.dir, "s"));
  const lost = `<m99> ${"word ".repeat(250)}`;
  store.insertMessage({ entryId: "lost", role: "user", text: lost, tokens: 300, timestamp: 1 });
  store.close();
  host = await startHost(home);
  await install();
  const agent = await host.resume("s");
  await talk(agent, 6);
  await compact(host, agent);
  expect(decisions()).toEqual(["lossless"]);
  expect(JSON.stringify(host.model.ours.map((one) => one.messages))).not.toContain("<m99>");
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
});

test("a plugin that is unloaded in the middle leaves the work to the harness", async () => {
  const plugin = await install();
  const agent = await host.open("s");
  await talk(agent, 6);
  let unloading: Promise<void> | undefined;
  host.model.onRequest = async (options) => {
    if (options.purpose !== "lossless-summary") return;
    unloading ??= plugin.dispose();
    await unloading;
  };
  expect(await compact(host, agent)).toContain("Compacted");
  expect(host.model.harness).toHaveLength(1);
  expect(decisions()).toEqual(["store-closed"]);
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
});

/** Another plugin that answers the same request. */
const other = (text: string) =>
  async function* (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) {
    if (options.purpose !== "compaction") yield* next();
    else {
      yield { type: "block-start", index: 0, blockType: "text" } as StreamChunk;
      yield { type: "block-end", index: 0, block: { type: "text", text } } as StreamChunk;
      yield { type: "finish", reason: { kind: "stop" } } as StreamChunk;
    }
  };

test("another plugin that answers first wins, and the next checkpoint respects its text", async () => {
  const stop = host.ctx.on("llm/stream", other("somebody else: <m1> <m2> <m3> <m4> <m5> <m6>"));
  await install();
  const agent = await host.open("s");
  await talk(agent, 6);
  await compact(host, agent);
  expect(await visible(agent.session)).toContain("somebody else");
  expect(host.model.ours).toEqual([]);
  stop();
  await talk(agent, 6);
  await compact(host, agent);
  const seen = await visible(agent.session);
  expect(seen).toContain("somebody else");
  expect(marksIn(seen).toSorted()).toEqual(allMarks().toSorted());
});

test("another plugin that comes after is not asked, unless we leave the work to others", async () => {
  await install();
  host.ctx.on("llm/stream", other("somebody else: <m1> <m2> <m3> <m4> <m5> <m6>"));
  const agent = await host.open("s");
  await talk(agent, 6);
  host.model.failure = { code: "AUTH", message: "no key" };
  await compact(host, agent);
  expect(await visible(agent.session)).toContain("somebody else");
  host.model.failure = undefined;
  await talk(agent, 6);
  await compact(host, agent);
  expect(await visible(agent.session)).toContain("ours: ");
  expect(marksIn(await visible(agent.session)).toSorted()).toEqual(allMarks().toSorted());
});

test("the checkpoint is known again after a restart", async () => {
  await install();
  const agent = await host.open("s");
  await talk(agent, 6);
  await compact(host, agent);
  await host.stop();
  host = await startHost(home);
  await install();
  const again = await host.resume("s");
  await talk(again, 5);
  await compact(host, again);
  expect(host.model.ours.flatMap((one) => marksIn(JSON.stringify(one.messages)))).toContain("<m7>");
  expect(marksIn(await visible(again.session)).toSorted()).toEqual(allMarks().toSorted());
  expect(decisions()).toEqual(["lossless", "lossless"]);
});

/** Red when a version of the harness names its request in another way: then it would
 * summarize by itself, and nobody would notice that the plugin does nothing. */
test("the harness still marks its request for a summary", async () => {
  const agent = await host.open("s");
  await talk(agent, 4);
  const model: StandIn = host.model;
  const before = model.requests.length;
  await compact(host, agent);
  const asked = model.requests.slice(before);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ purpose: "compaction", sessionId: "s" });
  const said = asked[0]!.messages.filter((message) => message.role !== "system");
  expect(said.slice(0, -1).every((message) => "id" in message)).toBe(true);
  expect(said.at(-1)).not.toHaveProperty("id");
});
