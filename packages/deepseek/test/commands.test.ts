import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";

import { LcmStore } from "lossless-core";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";

import { OWNER } from "../src/mirror.ts";
import {
  callTool,
  compact,
  type Host,
  lcm,
  newHome,
  say,
  sidecarOf,
  startHost,
  stored,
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

const install = () => host.install({ sidecarDir: host.dir, summaryTokens: 400 });
async function restart(): Promise<void> {
  await host.stop();
  host = await startHost(home);
  await install();
}
const long = (mark: string): string => `${mark} ${"word ".repeat(250)}`;

test("status says what is stored, and what has gone wrong in this session", async () => {
  await install();
  const agent = await host.open("s");
  const other = await host.open("other");
  expect((await lcm(host, agent, "status")).text).toContain("Nothing is stored");
  for (let turn = 0; turn < 6; turn += 1) await say(agent, long(`<m${turn}>`));
  await compact(host, agent);
  rmSync(sidecarOf(host.dir, "other"), { force: true });
  const { kind, text } = await lcm(host, agent, "");
  expect(kind).toBe("success");
  expect(text).toMatch(/^Stored: 12 messages and \d+ summar/);
  expect(text).toContain("Compactions: 1 with these summaries, 0 summarized by the harness.");
  expect(text).toContain("Problems since dsh started: none.");

  other.session.readEvents = () => Promise.reject(new Error("the disk is gone"));
  await say(other, "hello");
  await expect.poll(async () => (await lcm(host, other, "status")).text).toContain("disk is gone");
  expect((await lcm(host, agent, "status")).text).toContain("none.");
});

test("a word that is no command says which ones there are", async () => {
  await install();
  const agent = await host.open("s");
  const { kind, text } = await lcm(host, agent, "compact");
  expect(kind).toBe("error");
  expect(text).toContain("/lcm export [file]");
});

test("an exported conversation can be read in a new session, also after a restart", async () => {
  await install();
  const agent = await host.open("s");
  await say(agent, long("The walrus lives in Tromsø."));
  for (let turn = 0; turn < 5; turn += 1) await say(agent, long(`<m${turn}>`));
  await compact(host, agent);
  const file = join(home, "my export.jsonl");
  expect((await lcm(host, agent, `export ${file}`)).text).toContain("12 messages");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const again = await lcm(host, agent, `export ${file}`);
  expect(again.kind).toBe("error");
  expect(again.text).toContain("there is a file at");

  const fresh = await host.open("fresh");
  expect((await lcm(host, fresh, `import ${file}`)).text).toContain("12 messages");
  await say(fresh, "hello");
  await restart();
  const resumed = await host.resume("fresh");
  for (let turn = 0; turn < 6; turn += 1) await say(resumed, long(`<n${turn}>`));
  await compact(host, resumed);
  // What is imported is not what was said here.
  const summary = host.model.ours.map((request) => JSON.stringify(request.messages)).join("");
  expect(summary).toContain("<n0>");
  expect(summary).not.toContain("walrus");
  expect(await callTool(host, resumed, "lcm_grep", { query: "walrus" })).toContain("Tromsø");
  const status = await lcm(host, resumed, "status");
  expect(status.text).not.toContain("left the conversation");
});

test("an import into a conversation is refused, and so is a file that is none", async () => {
  await install();
  const agent = await host.open("s");
  await say(agent, "hello");
  const file = join(home, "out.jsonl");
  await lcm(host, agent, `export ${file}`);
  const other = await host.open("other");
  await say(other, "something else");
  expect((await lcm(host, other, `import ${file}`)).text).toContain("into an empty store");
  expect(stored(host.dir, "other")).toHaveLength(2);
  expect((await lcm(host, other, "import")).kind).toBe("error");
  expect((await lcm(host, other, "import /nowhere.jsonl")).text).toContain("ENOENT");
});

/** Sessions of an earlier run, all of them used two days ago. */
async function oldSessions(...ids: string[]): Promise<void> {
  await install();
  for (const id of ids) await say(await host.open(id), `in ${id}`);
  await host.stop();
  const old = new Date(Date.now() - 48 * 3_600_000);
  for (const id of ids) utimesSync(sidecarOf(host.dir, id), old, old);
  host = await startHost(home);
}

/** As the harness does it while the plugin is not there. */
function deleteSession(id: string): void {
  const root = join(home, "sessions");
  const found = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((path) =>
    path.split("/").at(-1)!.startsWith(id),
  );
  expect(found.length).toBeGreaterThan(0);
  for (const path of found) rmSync(join(root, path), { recursive: true, force: true });
}

test("gc deletes the files of deleted sessions, and only when it is told to", async () => {
  await oldSessions("gone", "exists", "young", "foreign", "open");
  for (const id of ["gone", "young", "foreign"]) deleteSession(id);
  utimesSync(sidecarOf(host.dir, "young"), new Date(), new Date());
  const store = new LcmStore(sidecarOf(host.dir, "foreign"));
  store.setNote(OWNER, "another home");
  store.close();
  const old = new Date(Date.now() - 48 * 3_600_000);
  utimesSync(sidecarOf(host.dir, "foreign"), old, old);
  await install();
  const agent = await host.resume("open");

  // Without the files that SQLite keeps beside an open one.
  const sidecars = () => readdirSync(host.dir).filter((name) => name.endsWith(".sqlite"));
  const before = sidecars();
  const { text } = await lcm(host, agent, "gc");
  expect(text).toContain("1 file of deleted sessions");
  expect(text).toContain("- gone,");
  expect(text).toContain("Kept: 1 file, because the session still exists.");
  expect(text).toContain("Kept: 1 file, because another home folder of dsh had the session.");
  expect(text).toContain("Kept: 1 file, because it was used in the last 24 hours.");
  expect(sidecars()).toEqual(before);

  expect((await lcm(host, agent, "gc --all")).kind).toBe("error");
  expect((await lcm(host, agent, "gc --apply")).text).toContain("1 file deleted");
  expect(existsSync(sidecarOf(host.dir, "gone"))).toBe(false);
  for (const id of ["exists", "young", "foreign", "open"]) {
    expect(stored(host.dir, id).length, id).toBeGreaterThan(0);
  }
});

test("gc deletes nothing when the harness cannot say what it has", async () => {
  await oldSessions("gone", "open");
  deleteSession("gone");
  await install();
  const agent = await host.resume("open");
  host.ctx.sessionPersistence.stat = () => Promise.reject(new Error("not now"));
  const { text } = await lcm(host, agent, "gc --apply");
  expect(text).toContain("could not say whether the session exists");
  expect(existsSync(sidecarOf(host.dir, "gone"))).toBe(true);
});

test("an export without a name lands beside the sidecars", async () => {
  await install();
  const agent = await host.open("s");
  expect((await lcm(host, agent, "export")).kind).toBe("error");
  await say(agent, "hello");
  await lcm(host, agent, "export");
  const [file] = readdirSync(host.dir).filter((name) => name.startsWith("export-s-"));
  expect(readFileSync(join(host.dir, file!), "utf8")).toContain("hello");
});
