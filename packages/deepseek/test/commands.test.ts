import { constants } from "node:buffer";
import {
  copyFileSync,
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { LcmStore } from "lossless-core";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";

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
  until,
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

const old = new Date(Date.now() - 48 * 3_600_000);
/** Without the files that SQLite keeps beside an open one, whenever that is. */
const sidecars = (dir = host.dir) =>
  readdirSync(dir).filter((name) => name.endsWith(".sqlite") && !name.startsWith("open"));

function placeIn(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const store = new LcmStore(path, { queryOnly: true });
  try {
    return store.note("log-places");
  } finally {
    store.close();
  }
}

/** Sessions of an earlier run, all of them used two days ago. */
async function oldSessions(...ids: string[]): Promise<void> {
  await install();
  for (const id of ids) await say(await host.open(id), `in ${id}`);
  // On a busy machine a harness that stops at once has not written its log yet.
  await until(() => ids.every((id) => placeIn(sidecarOf(host.dir, id)) !== undefined));
  await host.stop();
  for (const id of ids) utimesSync(sidecarOf(host.dir, id), old, old);
}

/** What `/lcm gc` lists in a new run, and what `/lcm gc --apply` says then. */
async function collect(): Promise<{ list: string; applied: string }> {
  host = await startHost(home);
  await install();
  const id = `open-${crypto.randomUUID()}`;
  const agent = await host.open(id);
  await say(agent, "now");
  // Its log is there then, and with it the folder of the project.
  await until(() => placeIn(sidecarOf(host.dir, id)) !== undefined);
  const list = (await lcm(host, agent, "gc")).text;
  const applied = (await lcm(host, agent, "gc --apply")).text;
  return { list, applied };
}

const logs = () => join(home, "sessions");
function logFolderOf(id: string): string {
  const found = readdirSync(logs(), { recursive: true, encoding: "utf8" }).find(
    (path) => path.split("/").at(-1) === id,
  );
  return join(logs(), found!);
}
/** As the harness does it while the plugin is not there. */
const deleteSession = (id: string): void => rmSync(logFolderOf(id), { recursive: true });

function edit(id: string, change: (store: LcmStore) => void): void {
  const store = new LcmStore(sidecarOf(host.dir, id));
  change(store);
  store.close();
  utimesSync(sidecarOf(host.dir, id), old, old);
}

test("gc deletes the files of deleted sessions, and only when it is told to", async () => {
  await oldSessions("gone", "exists", "young", "machine");
  for (const id of ["gone", "young", "machine"]) deleteSession(id);
  utimesSync(sidecarOf(host.dir, "young"), new Date(), new Date());
  edit("machine", (store) => {
    const [place] = JSON.parse(store.note("log-places")!);
    store.setNote("log-places", JSON.stringify([place, { ...place, machine: "another" }]));
  });
  host = await startHost(home);
  await install();
  const agent = await host.open("open");
  await say(agent, "now");

  expect((await lcm(host, agent, "gc --apply")).text).toContain("Nothing was deleted. Look first");
  const { text } = await lcm(host, agent, "gc");
  expect(text).toContain("1 file of deleted sessions");
  expect(text).toContain("- gone,");
  expect(text).toContain("Kept: 1 file, because the session still exists.");
  expect(text).toContain("Kept: 1 file, because the machine another had the session too: machine.");
  expect(text).toContain("Kept: 1 file, because used in the last 24 hours.");
  expect(sidecars().toSorted()).toEqual(
    ["exists", "gone", "machine", "young"].map((id) => `${id}.sqlite`),
  );

  expect((await lcm(host, agent, "gc --all")).kind).toBe("error");
  expect((await lcm(host, agent, "gc --apply")).text).toContain("1 file deleted");
  expect(existsSync(sidecarOf(host.dir, "gone"))).toBe(false);
  const [exported] = readdirSync(host.dir).filter((name) => name.endsWith("-gone.jsonl"));
  const fresh = await host.open("fresh");
  const back = await lcm(host, fresh, `import ${join(host.dir, exported!)}`);
  expect(back.text).toContain("2 messages");
  await until(() => existsSync(sidecarOf(host.dir, "open")) && stored(host.dir, "open").length > 0);
  for (const id of ["exists", "young", "machine"]) {
    expect(stored(host.dir, id).length, id).toBeGreaterThan(0);
  }
});

test("gc deletes nothing when the harness cannot say what it has", async () => {
  await oldSessions("gone");
  deleteSession("gone");
  host = await startHost(home);
  await install();
  const agent = await host.open("open");
  host.ctx.sessionPersistence.stat = () => Promise.reject(new Error("not now"));
  expect((await lcm(host, agent, "gc")).text).toContain("could not say whether the session exists");
  await lcm(host, agent, "gc --apply");
  expect(sidecars()).toEqual(["gone.sqlite"]);
});

test("gc takes nothing when the logs are only somewhere else", async () => {
  await oldSessions("a", "b");
  renameSync(logs(), `${logs()}.away`);
  // The new session makes the folder of the same project again.
  const { list } = await collect();
  expect(list).toContain("Nothing to delete.");
  expect(list).toContain("is not known to be the folder it was");
  expect(sidecars()).toHaveLength(2);
});

test("gc keeps the only copy that is left after a crash", async () => {
  await oldSessions("empty", "torn");
  for (const [id, text] of Object.entries({ empty: "", torn: "not a log" })) {
    const [log] = readdirSync(logFolderOf(id)).filter((name) => name.includes(".jsonl"));
    writeFileSync(join(logFolderOf(id), log!), text);
  }
  expect((await collect()).list).toContain("Nothing to delete.");
  expect(sidecars()).toHaveLength(2);
});

test("a copy that somebody made of a sidecar stays, and so does any other file", async () => {
  await oldSessions("s");
  deleteSession("s");
  for (const name of ["s.backup", "s-2026-12-01"]) {
    copyFileSync(sidecarOf(host.dir, "s"), join(host.dir, `${name}.sqlite`));
  }
  writeFileSync(join(host.dir, "notes.sqlite"), "my own file");
  for (const name of sidecars()) utimesSync(join(host.dir, name), old, old);
  const { list, applied } = await collect();
  expect(list).toContain("1 file of deleted sessions");
  expect(list).toMatch(/because it is a copy: s\S+, s\S+\./);
  expect(list).toContain("end dsh and delete <name>.sqlite in ");
  expect(list).toContain("Not if its folder is only away");
  expect(applied).toContain("1 file deleted");
  expect(sidecars().toSorted()).toEqual(["notes.sqlite", "s-2026-12-01.sqlite", "s.backup.sqlite"]);
});

test("gc lists every file, and applies only what it has listed", async () => {
  const ids = Array.from({ length: 23 }, (_, index) => `s${index}`);
  await oldSessions(...ids, "later");
  for (const id of ids) deleteSession(id);
  host = await startHost(home);
  await install();
  const agent = await host.open("open");
  await say(agent, "now");
  const { text } = await lcm(host, agent, "gc");
  expect(text.match(/^- s\d+,/gm)).toHaveLength(23);
  deleteSession("later");
  const applied = (await lcm(host, agent, "gc --apply")).text;
  expect(applied).toContain("23 files deleted");
  expect(applied).toContain("Not deleted: 1 file that /lcm gc did not list before.");
  expect(sidecars()).toEqual(["later.sqlite"]);
});

test("a session that two homes have stays until both have deleted it", async () => {
  const other = newHome();
  try {
    const shared = join(home, "lossless");
    await oldSessions("s");
    cpSync(logs(), join(other, "sessions"), { recursive: true });
    host = await startHost(other);
    await host.install({ sidecarDir: shared });
    const agent = await host.resume("s");
    await say(agent, "looked at from the other home");
    await until(() => placeIn(sidecarOf(shared, "s"))!.includes(other));
    await until(() => stored(shared, "s").length >= 4);
    // The other home deletes its copy, and the plugin is told.
    const [project] = readdirSync(join(other, "sessions"));
    await host.stop();
    host = await startHost(other);
    await host.install({ sidecarDir: shared });
    rmSync(join(other, "sessions", project!, "s"), { recursive: true });
    await host.ctx.parallel("workspace/session-deleted", { sessionIds: ["s"] as never });
    await host.stop();
    expect(stored(shared, "s").length).toBeGreaterThanOrEqual(4);
    // Then the first one, while the plugin is not there.
    deleteSession("s");
    utimesSync(sidecarOf(shared, "s"), old, old);
    expect((await collect()).applied).toContain("1 file deleted");
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test("a file that is too long to be read is refused before it is read", async () => {
  await install();
  const agent = await host.open("s");
  await say(agent, "hello");
  const file = join(home, "large.jsonl");
  writeFileSync(file, "");
  truncateSync(file, constants.MAX_STRING_LENGTH + 1);
  const { kind, text } = await lcm(host, agent, `import ${file}`);
  expect(kind).toBe("error");
  expect(text).toMatch(/the file has [\d.]+ MB, and at most [\d.]+ MB can be read/);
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
