/** Loads the packed bundles under Bun and takes a store on disk through its life:
 * search, backup, export, gc. The suite runs on Node, where a builtin export Bun lacks
 * still links, and with another SQLite: on a Mac, Bun uses Apple's. Run `bun run pack`
 * first. */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { OpencodeContext } from "../packages/opencode/src/host.ts";
import { fakeHost } from "../packages/opencode/test/support/opencode-fake.ts";

assert.ok(process.versions["bun"], "run this under Bun: bun run smoke:bun");

const bundle = (name: string): string =>
  new URL(`../packages/${name}/dist/index.mjs`, import.meta.url).href;

const engine = (await import(bundle("core"))) as typeof import("../packages/core/src/index.ts");
const [pi, opencode] = await Promise.all([import(bundle("pi")), import(bundle("opencode"))]);
for (const [name, loaded] of Object.entries({ pi, opencode })) {
  assert.ok(loaded.default, `${name}: the bundle has no default export`);
}
const { setupOpencodeLossless } = opencode as {
  setupOpencodeLossless: (
    ctx: OpencodeContext,
    options: Record<string, unknown>,
  ) => Promise<() => Promise<void>>;
};

const LONG_AGO = new Date(Date.now() - 40 * 86_400_000);
const withLogs = (path: string): string[] => [path, `${path}-wal`, `${path}-shm`];
const age = (path: string): void => {
  for (const file of withLogs(path)) if (existsSync(file)) utimesSync(file, LONG_AGO, LONG_AGO);
};
/** What a SQLite that keeps its log leaves beside a store, and touches on every look. */
const leaveLogs = (path: string): void => {
  for (const file of withLogs(path).slice(1)) writeFileSync(file, "");
};
const mode = (path: string): number => statSync(path).mode & 0o777;

const dir = mkdtempSync(join(tmpdir(), "lcm-smoke-bun-"));
try {
  const path = join(dir, "store.db");
  const writer = new engine.LcmStore(path);
  engine.ingestEntries(writer, [
    { entryId: "e0", role: "user", text: "a needle in the store", timestamp: 1 },
  ]);
  assert.equal(writer.hasEntry("e0"), true);
  assert.equal(writer.hasEntry("missing"), false);
  writer.close();

  const reader = new engine.LcmStore(path, { queryOnly: true });
  assert.equal(reader.stats().messages, 1);
  assert.deepEqual(
    reader.grep("needle", { limit: 5 }).map((hit) => hit.entryId),
    ["e0"],
  );

  // A pattern that Bun cannot stop runs in a process of its own.
  const slow = engine.grepView(reader, (text) => text, { pattern: "n.*l.*e in" });
  assert.match(slow.text, /\[e0/);
  reader.close();

  await engineBackupAndGc();
  await opencodeCommands();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

/** What Pi does: a backup, an export, and the store of a session that is gone. */
async function engineBackupAndGc(): Promise<void> {
  const [stores, sessions, copies] = ["stores", "sessions", "copies"].map((name) => {
    mkdirSync(join(dir, name));
    return join(dir, name);
  }) as [string, string, string];
  const file = join(sessions, "gone.jsonl");
  writeFileSync(file, "{}\n");
  const path = join(stores, `${engine.hashSessionPath(file)}.db`);
  const store = new engine.LcmStore(path);
  store.recordSessionFile(file);
  engine.ingestEntries(store, [{ entryId: "e0", role: "user", text: "walrus", timestamp: 1 }]);

  const copy = join(copies, "backup");
  store.backup(copy);
  assert.throws(() => store.backup(copy), /is a file at .* already/);
  assert.deepEqual([readdirSync(copies), mode(copy)], [["backup"], 0o600]);
  // A backup that 0.2.0 left behind when it was stopped is a file, not a folder.
  const old = ["part", "part-journal"].map((name) => `${path}.backup-1.0a1b2c3d.${name}`);
  for (const file of old) {
    writeFileSync(file, "half a copy");
    utimesSync(file, LONG_AGO, LONG_AGO);
  }
  const leftover = engine
    .checkIntegrity(store)
    .findings.find((finding) => finding.kind === "orphan-sidecar");
  assert.deepEqual(leftover?.sample, old, "doctor names them");
  for (const file of old) rmSync(file);

  const copied = new engine.LcmStore(copy, { queryOnly: true });
  assert.equal(copied.grep("walrus").length, 1, "the search works in the backup");
  copied.close();

  const exported = join(copies, "export.jsonl");
  engine.writeWholeFile(exported, engine.exportTranscript(store).toJSONL());
  assert.match(readFileSync(exported, "utf8"), /walrus/);
  assert.equal(mode(exported), 0o600);
  assert.ok(!readdirSync(copies).some((name) => name.includes(".part")));

  // As a crash leaves it: the message is only in the log.
  const left = withLogs(path)
    .slice(0, 2)
    .map((from) => [from, readFileSync(from)] as const);
  store.close();
  for (const [to, data] of left) writeFileSync(to, data);
  rmSync(file);
  age(path);
  for (const look of ["first", "second"]) {
    const plan = engine.retentionPlan({
      dirs: [stores],
      liveDbPath: undefined,
      now: Date.now(),
    });
    assert.equal(plan.removable.length, 1, `${look} look: ${JSON.stringify(plan.kept)}`);
    leaveLogs(path);
  }
}

/** What OpenCode does, with its real plugin and a host that knows one session. */
async function opencodeCommands(): Promise<void> {
  const stores = join(dir, "sidecars");
  mkdirSync(join(dir, "opencode"));
  writeFileSync(join(dir, "opencode", "opencode.db"), "");
  process.env["XDG_DATA_HOME"] = dir;
  delete process.env["OPENCODE_DB"];
  const sessions = new Set(["ses_a", "ses_b"]);
  const kept = new Map<string, unknown>();
  const host = fakeHost(
    { sidecarDir: stores, assembly: false },
    {
      storage: {
        get: (key) => Promise.resolve(kept.get(key)),
        set: (key, value) => Promise.resolve(void kept.set(key, value)),
      },
      session: {
        get: ({ sessionID }) =>
          sessions.has(sessionID)
            ? Promise.resolve({ id: sessionID })
            : Promise.reject(Object.assign(new Error("gone"), { name: "SessionNotFoundError" })),
      },
    },
  );
  const run = async (name: string, text: string): Promise<string> => {
    const command = host.commands.find((candidate) => candidate.name === name);
    assert.ok(command, `${name} is not registered`);
    await command.execute({ sessionID: "ses_b", prompt: { text } } as never);
    return (host.prompts.at(-1) as { text: string }).text;
  };
  const start = () => setupOpencodeLossless(host.ctx, host.options);
  let stop = await start();
  for (const sessionID of sessions) {
    host.sessionHooks.prompt?.({ sessionID, messageID: "m", prompt: { text: "walrus" } });
  }
  await new Promise((done) => setTimeout(done, 50));
  const fileIn = async (command: string, success: RegExp): Promise<string> => {
    const answer = await run(command, "");
    const file = success.exec(answer)?.[1];
    assert.ok(file, `${command}: ${answer}`);
    return file;
  };
  const backup = await fileIn("lossless-backup", /^LCM backup written: (.+)$/);
  const backedUp = new engine.LcmStore(backup, { queryOnly: true });
  assert.equal(backedUp.grep("walrus").length, 1, "the backup of OpenCode");
  backedUp.close();
  const written = await fileIn(
    "lossless-export",
    /^LCM export: 1 messages \+ 0 summaries -> (.+) \(mode 0600\)\.$/,
  );
  assert.match(readFileSync(written, "utf8"), /walrus/);
  const stopped = `${backup}.0a1b2c3d.part`;
  writeFileSync(stopped, "half a copy");
  utimesSync(stopped, LONG_AGO, LONG_AGO);
  const bundleText = await run("lossless-diagnose", "");
  assert.match(bundleText, /^LCM diagnose bundle: opencode-lossless /m);
  assert.match(bundleText, /orphan-sidecar/);
  await stop();

  const path = join(stores, "ses_a.sqlite");
  const beside = withLogs(path).map((file) => (existsSync(file) ? statSync(file).size : "none"));
  console.log(`after closing: store ${beside[0]}, log ${beside[1]}, index ${beside[2]}`);
  stop = await start();
  leaveLogs(path);
  age(path);
  assert.match(
    await run("lossless-gc", "--session ses_a --force --apply"),
    /^LCM gc: nothing was deleted\. Session ses_a: OpenCode still has this session/,
  );
  sessions.delete("ses_a");
  assert.match(await run("lossless-gc", ""), /^LCM gc dry-run: 1 sidecar\(s\) removable/);
  leaveLogs(path);
  assert.match(
    await run("lossless-gc", "--apply"),
    /^LCM gc: removed 1 of 1 sidecar\(s\)\. Each one is exported to /,
  );
  await stop();
  const names = readdirSync(stores);
  assert.ok(!names.some((name) => name.startsWith("ses_a")), names.join(" "));
  const exported = names.find((name) => name.startsWith("lossless-export-gc-"));
  assert.match(readFileSync(join(stores, exported ?? "none"), "utf8"), /walrus/);
}

const { version } = new DatabaseSync(":memory:")
  .prepare("SELECT sqlite_version() AS version")
  .get() as { version: string };
console.log(
  `Bun ${process.versions["bun"]} on ${process.platform} with SQLite ${version}: three bundles load, and search, backup, export and gc work.`,
);
