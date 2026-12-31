/** Random lives of a few sessions: they talk, use tools, fork and compact, the plugin
 * comes and goes, its summarizer fails, the harness restarts. After each compaction the
 * conversation must still tell of every message, and of none twice. After each life the
 * sidecars must hold exactly what the logs say, in their order. */

import { rmSync } from "node:fs";

import type { Agent } from "@deepseek-ai/dsh-agent";
import { LcmStore, readMetricRows } from "lossless-core";
import { expect, test } from "vite-plus/test";

import {
  compact,
  expectedIds,
  marksIn,
  messageOf,
  newHome,
  say,
  sidecarOf,
  startHost,
  stored,
  visible,
} from "./support/host.ts";

/** A small generator with a seed, so a failure can be run again. */
function randomOf(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
    return (((state ^ (state >>> 13)) >>> 0) % 0x7fffffff) % below;
  };
}

/** More of them on request: `LIVES=40`. */
const LIVES = Number(process.env["LIVES"] ?? 12);

/** Every mark that was ever said in a session, in what it says or inherited. */
async function saidIn(agent: Agent): Promise<string[]> {
  return (await agent.session.readEvents())
    .filter((event) => event.type === "user/message")
    .filter((event) => (event as { surfaceOp?: unknown }).surfaceOp === "append")
    .flatMap((event) => marksIn(JSON.stringify(messageOf(event).content)));
}

/** A summary that the conversation names has to be that summary in its sidecar, or none:
 * a fork begins with a copy that names those of another session. */
async function expectNamesToBeRight(dir: string, agent: Agent, note: string): Promise<void> {
  const seen = await visible(agent.session);
  const store = new LcmStore(sidecarOf(dir, agent.session.id), { queryOnly: true });
  try {
    for (const [, id] of seen.matchAll(/\[lcm:summary #(\d+)/g)) {
      const text = store.getSummary(Number(id))?.text;
      if (text !== undefined) expect(seen, `${note}, #${id}`).toContain(text);
    }
  } finally {
    store.close();
  }
}

async function live(seed: number): Promise<Record<"lossless" | "harness" | "ahead", number>> {
  const random = randomOf(seed);
  const home = newHome();
  // In a small window the harness compacts by itself, and summaries are written ahead.
  const contextWindow = random(2) === 0 ? 40_000 : 200_000;
  const start = async () => {
    const started = await startHost(home);
    started.model.contextWindow = contextWindow;
    return started;
  };
  let host = await start();
  let plugin: { dispose(): Promise<void> } | undefined;
  let agents = new Map<string, Agent>([["s0", await host.open("s0")]]);
  const steps: string[] = [];
  let mark = 0;
  const words = (): string => `<m${(mark += 1)}> ${"word ".repeat(200 + random(900))}`;
  const install = () => host.install({ sidecarDir: host.dir, summaryTokens: 900 });
  const by = { lossless: 0, harness: 0, ahead: 0 };
  try {
    // The harness keeps no file for a session in which nothing was ever said.
    await say(agents.get("s0")!, `first ${words()}`);
    for (let step = 0; step < 40; step += 1) {
      const names = [...agents.keys()];
      const name = names[random(names.length)]!;
      const agent = agents.get(name)!;
      const dice = random(16);
      steps.push(`${dice}:${name}`);
      if (dice < 5) await say(agent, `${name} says ${words()}`);
      else if (dice < 8) {
        const what = random(3) === 0 ? "nothing" : `thing ${step}`;
        host.model.replies.push({ tool: "look", args: { what } });
        await say(agent, `${name} asks ${words()}`);
      } else if (dice === 8 && names.length < 4) {
        const child = `s${names.length}`;
        agents.set(child, await host.fork(agent.session, child));
      } else if (dice === 9 && plugin === undefined) plugin = await install();
      else if (dice === 10) {
        await plugin?.dispose();
        plugin = undefined;
      } else if (dice === 11) {
        await host.stop();
        host = await start();
        plugin = random(2) === 0 ? undefined : await install();
        agents = new Map();
        for (const id of names) agents.set(id, await host.resume(id));
      } else if (dice > 11) {
        host.model.failure = random(4) === 0 ? { code: "AUTH", message: "no key" } : undefined;
        const before = host.model.harness.length;
        const answer = await compact(host, agent);
        if (answer.startsWith("Compacted")) {
          by[host.model.harness.length > before ? "harness" : "lossless"] += 1;
        }
        const told = marksIn(await visible(agent.session)).toSorted();
        expect(told, `seed ${seed}, ${name}, steps ${steps.join(" ")}: ${answer}`).toEqual(
          (await saidIn(agent)).toSorted(),
        );
      }
    }
    plugin ??= await install();
    await plugin.dispose();
    for (const [id, agent] of agents) {
      const expected = await expectedIds(agent.session);
      expect(marksIn(await visible(agent.session)).toSorted(), `seed ${seed}, ${id}`).toEqual(
        (await saidIn(agent)).toSorted(),
      );
      await expectNamesToBeRight(host.dir, agent, `seed ${seed}, ${id}, steps ${steps.join(" ")}`);
      const rows = stored(host.dir, id).map((row) => row.entryId);
      expect(rows, `seed ${seed}, ${id}, steps ${steps.join(" ")}`).toEqual(expected);
    }
    const rows = readMetricRows(host.dir) as Array<Record<string, unknown>>;
    by.ahead = rows.filter((row) => row["kind"] === "pass" && row["stage"] === "async").length;
    return by;
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

test("the sidecars hold what the logs say, whatever happens in between", async () => {
  // The harness waits for its files most of the time, so several lives run at once.
  const seeds = Array.from({ length: LIVES }, (_, index) => index + 1);
  const total = { lossless: 0, harness: 0, ahead: 0 };
  const lanes = Array.from({ length: 5 }, async () => {
    for (let seed = seeds.shift(); seed !== undefined; seed = seeds.shift()) {
      const by = await live(seed);
      total.lossless += by.lossless;
      total.harness += by.harness;
      total.ahead += by.ahead;
    }
  });
  await Promise.all(lanes);
  // All of it has to happen, or the lives show nothing.
  expect(total.lossless).toBeGreaterThan(LIVES / 2);
  expect(total.harness).toBeGreaterThan(LIVES / 2);
  expect(total.ahead).toBeGreaterThan(LIVES / 6);
});
