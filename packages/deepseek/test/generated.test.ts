/** Random lives of a few sessions: they talk, use tools, fork, the plugin comes and
 * goes, the harness restarts. After each life the sidecars must hold exactly what the
 * logs say, in their order. */

import { rmSync } from "node:fs";

import type { Agent } from "@deepseek-ai/dsh-agent";
import { expect, test } from "vite-plus/test";

import { expectedIds, newHome, say, startHost, stored } from "./support/host.ts";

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

async function live(seed: number): Promise<void> {
  const random = randomOf(seed);
  const home = newHome();
  let host = await startHost(home);
  let plugin: { dispose(): Promise<void> } | undefined;
  let agents = new Map<string, Agent>([["s0", await host.open("s0")]]);
  const steps: string[] = [];
  try {
    // The harness keeps no file for a session in which nothing was ever said.
    await say(agents.get("s0")!, "first");
    for (let step = 0; step < 25; step += 1) {
      const names = [...agents.keys()];
      const name = names[random(names.length)]!;
      const agent = agents.get(name)!;
      const dice = random(12);
      steps.push(`${dice}:${name}`);
      if (dice < 5) await say(agent, `${name} says ${step}`);
      else if (dice < 8) {
        const what = random(3) === 0 ? "nothing" : `thing ${step}`;
        host.model.replies.push({ tool: "look", args: { what } });
        await say(agent, `${name} asks ${step}`);
      } else if (dice === 8 && names.length < 4) {
        const child = `s${names.length}`;
        agents.set(child, await host.fork(agent.session, child));
      } else if (dice === 9 && plugin === undefined) plugin = await host.install();
      else if (dice === 10) {
        await plugin?.dispose();
        plugin = undefined;
      } else if (dice === 11) {
        await host.stop();
        host = await startHost(home);
        plugin = random(2) === 0 ? undefined : await host.install();
        agents = new Map();
        for (const id of names) agents.set(id, await host.resume(id));
      }
    }
    plugin ??= await host.install();
    await plugin.dispose();
    for (const [id, agent] of agents) {
      const expected = await expectedIds(agent.session);
      const rows = stored(host.dir, id).map((row) => row.entryId);
      expect(rows, `seed ${seed}, ${id}, steps ${steps.join(" ")}`).toEqual(expected);
    }
    expect(host.warnings, `seed ${seed}`).toEqual([]);
  } finally {
    await host.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

test("the sidecars hold what the logs say, whatever happens in between", async () => {
  // The harness waits for its files most of the time, so several lives run at once.
  const seeds = Array.from({ length: LIVES }, (_, index) => index + 1);
  const lanes = Array.from({ length: 5 }, async () => {
    for (let seed = seeds.shift(); seed !== undefined; seed = seeds.shift()) await live(seed);
  });
  await Promise.all(lanes);
});
