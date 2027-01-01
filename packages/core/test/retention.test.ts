import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { test } from "vite-plus/test";

import {
  closeUnused,
  hashSessionPath,
  listDbFootprints,
  RECENT_USE_MS,
  retentionPlan,
  SCRATCH_MAX_AGE_MS,
  UnreadablePlace,
} from "../src/retention.ts";
import { folderIdentity, hasEntryIn, LcmStore } from "../src/store.ts";

const NOW = 1_800_000_000_000;

interface Place {
  root: string;
  stores: string;
  /** A session file in `folder`, and the store that an open session writes for it. */
  session: (folder: string, name: string) => { file: string; store: string };
  /** The kept stores as counts by reason. */
  plan: (liveDbPath?: string) => { removable: string[]; kept: Array<[string, number]> };
}

function age(path: string, ms: number): void {
  const at = new Date(NOW - ms);
  utimesSync(path, at, at);
}

function place(): Place {
  const root = mkdtempSync(join(tmpdir(), "lcm-retention-"));
  const stores = join(root, "lcm");
  mkdirSync(stores);
  return {
    root,
    stores,
    session: (folder, name) => {
      const file = join(root, folder, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "{}\n");
      const path = join(stores, `${hashSessionPath(file)}.db`);
      const store = new LcmStore(path);
      store.recordSessionFile(file);
      store.close();
      age(path, 2 * RECENT_USE_MS);
      return { file, store: basename(path) };
    },
    plan: (liveDbPath) => {
      const { removable, kept } = retentionPlan({ dirs: [stores], liveDbPath, now: NOW });
      const counts = new Map<string, number>();
      for (const { why } of kept) counts.set(why, (counts.get(why) ?? 0) + 1);
      return { removable: removable.map((c) => c.name), kept: [...counts] };
    },
  };
}

test("retention: a store goes only when its session file is gone from a folder that is there", () => {
  const { root, session, plan, stores } = place();
  const alive = session("sessions/a", "alive.jsonl");
  const elsewhere = session("work/of/mine", "elsewhere.jsonl");
  const gone = session("sessions/a", "gone.jsonl");
  assert.deepEqual(plan(), { removable: [], kept: [] });
  rmSync(gone.file);
  assert.deepEqual(plan(), { removable: [gone.store], kept: [] });
  const [candidate] = retentionPlan({ dirs: [stores], liveDbPath: undefined, now: NOW }).removable;
  assert.equal(candidate?.why, `its session file is gone: ${gone.file}`);
  assert.deepEqual(plan(join(stores, gone.store)), { removable: [], kept: [] }, "the live one");
  assert.ok(alive.store !== elsewhere.store);
  rmSync(root, { recursive: true });
});

test("retention: a folder that is missing or another one keeps its stores", () => {
  const { root, session, plan } = place();
  session("disk", "one.jsonl");
  session("disk", "two.jsonl");
  const disk = join(root, "disk");
  renameSync(disk, join(root, "away"));
  assert.deepEqual(plan(), { removable: [], kept: [[`the folder ${disk} is missing`, 2]] });
  // The mount point of a disk that is not there: an empty folder of the same name.
  mkdirSync(disk);
  const why = `${disk} is not known to be the folder it was: a disk may be missing, or the system does not say when a folder was made`;
  assert.deepEqual(plan(), { removable: [], kept: [[why, 2]] });
  rmSync(disk, { recursive: true });
  renameSync(join(root, "away"), disk);
  assert.deepEqual(plan(), { removable: [], kept: [] });
  // A link to nowhere is still an entry: what it points to can come back.
  rmSync(join(disk, "one.jsonl"));
  symlinkSync(join(root, "not-mounted", "one.jsonl"), join(disk, "one.jsonl"));
  assert.deepEqual(plan(), { removable: [], kept: [] });
  rmSync(root, { recursive: true });
});

test("retention: the store of a session in the top folder of a disk is kept", () => {
  const { root, stores, plan } = place();
  const file = "/lcm-no-such-session.jsonl";
  const path = join(stores, `${hashSessionPath(file)}.db`);
  const store = new LcmStore(path);
  store.recordSessionFile(file);
  store.close();
  age(path, 2 * RECENT_USE_MS);
  const why = "another disk could be at /, nothing tells them apart";
  assert.deepEqual(plan(), { removable: [], kept: [[why, 1]] });
  const { kept } = retentionPlan({ dirs: [stores], liveDbPath: undefined, now: NOW });
  assert.equal(kept[0]?.name, basename(path), "the plan names the store");
  rmSync(root, { recursive: true });
});

test("retention: two folders with one number are told apart by their birth", () => {
  const root = mkdtempSync(join(tmpdir(), "lcm-retention-"));
  const first = folderIdentity(root);
  assert.match(String(first), /^\d+:[1-9]\d*$/);
  assert.equal(folderIdentity(root), first);
  assert.equal(folderIdentity(join(root, "missing")), undefined);
  // The top folder of a disk that is mounted there.
  if (existsSync("/dev/shm")) assert.equal(folderIdentity("/dev/shm"), undefined);
  rmSync(root, { recursive: true });
});

test.skipIf(process.getuid?.() === 0)(
  "retention: a folder that cannot be read stops it all",
  () => {
    const { root, session, plan } = place();
    const gone = session("readable", "gone.jsonl");
    const hidden = session("locked/project", "hidden.jsonl");
    rmSync(gone.file);
    assert.deepEqual(plan().removable, [gone.store]);
    const stops = (folder: string, mode: number) => {
      chmodSync(folder, mode);
      try {
        assert.throws(
          () => plan(),
          (error) =>
            error instanceof UnreadablePlace &&
            /cannot read .*locked.* \(EACCES\)/.test(error.message),
        );
      } finally {
        chmodSync(folder, 0o700);
      }
    };
    stops(join(root, "locked"), 0);
    stops(join(root, "locked", "project"), 0);
    // A folder that answers for a name, but does not list what it holds.
    rmSync(hidden.file);
    stops(join(root, "locked", "project"), 0o300);
    rmSync(root, { recursive: true });
  },
);

test("retention: a store that does not name its session is kept", () => {
  const { root, stores, session, plan } = place();
  const old = join(stores, "aaaaaaaaaaaaaaaa.db");
  new LcmStore(old).close();
  const before = join(stores, "bbbbbbbbbbbbbbbb.db");
  new LcmStore(before).close();
  const raw = new DatabaseSync(before);
  raw.exec("DROP TABLE session_file; PRAGMA user_version = 1");
  raw.close();
  writeFileSync(join(stores, "cccccccccccccccc.db"), "not a database");
  const copied = session("sessions", "copied.jsonl");
  renameSync(join(stores, copied.store), join(stores, "dddddddddddddddd.db"));
  rmSync(copied.file);
  for (const name of ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb", "cccccccccccccccc"]) {
    age(join(stores, `${name}.db`), 9 * RECENT_USE_MS);
  }
  assert.deepEqual(plan(), {
    removable: [],
    kept: [
      ["does not name its session, because an older version wrote it", 3],
      ["names the session of another store", 1],
    ],
  });
  rmSync(root, { recursive: true });
});

test("retention: a store used in the last day is kept, also when only its log is new", () => {
  const { root, stores, session, plan } = place();
  const { file, store } = session("sessions", "not-written-yet.jsonl");
  rmSync(file);
  age(join(stores, store), RECENT_USE_MS / 2);
  const kept = { removable: [], kept: [["used in the last 24 hours", 1]] };
  assert.deepEqual(plan(), kept);
  age(join(stores, store), 2 * RECENT_USE_MS);
  assert.deepEqual(plan().removable, [store]);
  const open = new LcmStore(join(stores, store));
  open.insertMessage({ entryId: "e1", role: "user", text: "x", tokens: 1, timestamp: 0 });
  age(join(stores, store), 2 * RECENT_USE_MS);
  age(join(stores, `${store}-wal`), 1_000);
  assert.deepEqual(plan(), kept);
  open.close();
  rmSync(root, { recursive: true });
});

test("retention: scratch stores expire only after the age limit", () => {
  const { root, stores, plan } = place();
  for (const [name, ms] of [
    ["scratch-abc.db", 1_000],
    ["scratch-def.db", SCRATCH_MAX_AGE_MS + 60_000],
  ] as const) {
    writeFileSync(join(stores, name), "x");
    age(join(stores, name), ms);
  }
  assert.deepEqual(plan(), { removable: ["scratch-def.db"], kept: [] });
  rmSync(root, { recursive: true });
});

test("retention: an absent directory lists nothing", () => {
  const absent = join(tmpdir(), "lcm-does-not-exist-xyz");
  assert.deepEqual(listDbFootprints(absent), []);
});

test("retention: hashSessionPath is the first 16 hex chars of the path's sha256", () => {
  assert.equal(hashSessionPath("/some/session.jsonl"), "456e52c316cbe37b");
  assert.notEqual(hashSessionPath("/some/other.jsonl"), "456e52c316cbe37b");
});

test("retention: to look at a store that a crash left behind does not make it look used", () => {
  const { stores, session } = place();
  const { file, store } = session("sessions/a", "crashed.jsonl");
  const path = join(stores, store);
  // The system sets the real time, so the age and the question have to use it too.
  const before = (Date.now() - 2 * RECENT_USE_MS) / 1_000;
  const setAge = (left: string): void => utimesSync(left, before, before);
  const removable = (): string[] =>
    retentionPlan({ dirs: [stores], liveDbPath: undefined, now: Date.now() }).removable.map(
      (c) => c.name,
    );
  // The log of an open store, as a killed process leaves it.
  const open = new LcmStore(path);
  open.insertMessage({ entryId: "a", role: "user", text: "x", tokens: 1, timestamp: 1 });
  const [data, log] = [readFileSync(path), readFileSync(`${path}-wal`)];
  open.close();
  writeFileSync(path, data);
  writeFileSync(`${path}-wal`, log);
  rmSync(file);
  for (const left of [path, `${path}-wal`]) setAge(left);
  for (let look = 0; look < 3; look++) assert.deepEqual(removable(), [store]);
  assert.equal(existsSync(`${path}-wal`), false, "the log was folded in");

  // What another process wrote while this one looked is a use.
  const looking = new LcmStore(path, { queryOnly: true });
  const other = new LcmStore(path);
  other.recordSessionFile(`${file}.moved`);
  other.close();
  assert.ok(existsSync(`${path}-wal`));
  setAge(path);
  closeUnused(path, looking);
  assert.equal(existsSync(`${path}-wal`), false);
  assert.ok(Date.now() - statSync(path).mtimeMs < 60_000);
});

test("a store that is gone does not come back because somebody looks into it", () => {
  const path = join(mkdtempSync(join(tmpdir(), "lcm-gone-")), "gone.db");
  for (const how of [{ queryOnly: true }, { readOnly: true }]) {
    assert.throws(() => new LcmStore(path, how), /no store at/);
    assert.equal(hasEntryIn(path, "e1"), false);
    assert.equal(existsSync(path), false);
  }
});

test("retention: the size of an open store counts what is still in its log", () => {
  const path = join(mkdtempSync(join(tmpdir(), "lcm-size-")), "open.db");
  const store = new LcmStore(path);
  try {
    const text = "word ".repeat(100_000);
    store.insertMessage({ entryId: "e1", role: "user", text, tokens: 1, timestamp: 1 });
    const { size } = statSync(path);
    assert.ok(size < text.length, `the store alone has ${size} bytes`);
    assert.ok((listDbFootprints(dirname(path))[0]?.sizeBytes ?? 0) > text.length);
  } finally {
    store.close();
  }
});
