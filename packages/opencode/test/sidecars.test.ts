import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LcmStore } from "lossless-core";
import { describe, expect, it } from "vite-plus/test";

import { Sidecars } from "../src/sidecars.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "opencode-lossless-sidecars-"));
}

describe("Sidecars", () => {
  it("creates its directory owner-only", () => {
    const root = tempDir();
    const dir = join(root, "sidecars");
    const sidecars = new Sidecars(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    sidecars.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("repairs an existing group-readable directory to owner-only", () => {
    const root = tempDir();
    const dir = join(root, "sidecars");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    const sidecars = new Sidecars(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    sidecars.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("the file of a session", () => {
  const inDir = (run: (dir: string) => void): void => {
    const dir = tempDir();
    try {
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const write = (path: string, ...entryIds: string[]): void => {
    const store = new LcmStore(path);
    for (const entryId of entryIds) {
      store.insertMessage({ entryId, role: "user", text: entryId, tokens: 1, timestamp: 1 });
    }
    store.close();
  };
  const said = (id: string): string => `${id}:prompt:msg_1`;
  /** What each session has in its file after all of them were used, one after the other,
   * by a server that starts new for each. */
  const useAll = (dir: string, ids: readonly string[]): string[][] => {
    for (const id of ids) {
      const sidecars = new Sidecars(dir);
      const store = sidecars.for(id);
      if (!store.hasEntry(said(id))) {
        store.insertMessage({ entryId: said(id), role: "user", text: id, tokens: 1, timestamp: 1 });
      }
      sidecars.close();
    }
    const sidecars = new Sidecars(dir);
    const found = ids.map((id) =>
      sidecars
        .for(id)
        .allMessages()
        .map((message) => message.entryId),
    );
    sidecars.close();
    return found;
  };
  const ALIKE = ["ses.a", "ses_a", "ses:a", "ses a", "ses/../a", "sesA", "sesa", "ses_A"];

  it("keeps the name it always had for an id that OpenCode makes", () =>
    inDir((dir) => {
      const id = "ses_2cbd5b145001X0BfebJQ73WeiV";
      expect(useAll(dir, [id])).toEqual([[said(id)]]);
      expect(readdirSync(dir)).toEqual([`${id}.sqlite`]);
    }));

  it("is its own for ids that look alike, in any order", () =>
    inDir((dir) => {
      for (const [index, ids] of [ALIKE, ALIKE.toReversed()].entries()) {
        const part = join(dir, String(index));
        expect(useAll(part, ids)).toEqual(ids.map((id) => [said(id)]));
        const names = readdirSync(part).filter((name) => name.endsWith(".sqlite"));
        // On a Mac this also shows that capitals are told apart.
        expect(names).toHaveLength(ids.length);
      }
    }));

  it("can be named for an id of any length, and is told apart and listed as well", () =>
    inDir((dir) => {
      const ids = ["a", "b"].map((end) => `ses.${"x".repeat(400)}${end}`);
      // The longest one that 0.1.10 could store, with a name of its own then.
      const old = `ses.${"y".repeat(236)}`;
      write(join(dir, `ses_${"y".repeat(236)}.sqlite`), said(old));
      expect(useAll(dir, [...ids, old])).toEqual([...ids, old].map((id) => [said(id)]));
      const names = readdirSync(dir).filter((name) => name.endsWith(".sqlite"));
      expect(names).toHaveLength(3);
      const sidecars = new Sidecars(dir);
      expect(sidecars.list().map((ref) => ref.id)).toEqual(expect.arrayContaining(ids));
      sidecars.close();
    }));

  it("is found when an older version has named it", () =>
    inDir((dir) => {
      const old = join(dir, "ses_a.sqlite");
      write(old, said("ses.a"));
      const sidecars = new Sidecars(dir);
      expect(sidecars.pathFor("ses.a")).toBe(old);
      // The one that the file is named after has never written into it.
      expect(sidecars.pathFor("ses_a")).not.toBe(old);
      expect(existsSync(sidecars.pathFor("ses_a"))).toBe(false);
      sidecars.close();
      expect(useAll(dir, ["ses_a", "ses.a"])).toEqual([[said("ses_a")], [said("ses.a")]]);
    }));

  it("stays the same one for sessions that an older version has put together", () =>
    inDir((dir) => {
      const old = join(dir, "ses_a.sqlite");
      write(old, said("ses.a"), said("ses_a"));
      const sidecars = new Sidecars(dir);
      expect(["ses.a", "ses_a"].map((id) => sidecars.pathFor(id))).toEqual([old, old]);
      expect(sidecars.pathFor("ses:a")).not.toBe(old);
      sidecars.close();
    }));

  it("is found when it has only imported messages, or cannot be read now", () =>
    inDir((dir) => {
      write(join(dir, "ses_a.sqlite"), "ses_other:prompt:msg_1");
      mkdirSync(join(dir, "ses_b.sqlite"));
      const sidecars = new Sidecars(dir);
      for (const [id, name] of [
        ["ses_a", "ses_a"],
        ["ses.a", "ses_a"],
        ["ses_b", "ses_b"],
      ]) {
        expect(sidecars.pathFor(id!)).toBe(join(dir, `${name}.sqlite`));
      }
      sidecars.close();
    }));

  it("is listed with the id of its session", () =>
    inDir((dir) => {
      useAll(dir, ["ses.a", "ses_a"]);
      const sidecars = new Sidecars(dir);
      expect(
        sidecars
          .list()
          .map((ref) => ref.id)
          .toSorted(),
      ).toEqual(["ses.a", "ses_a"]);
      expect(sidecars.list("ses.a").map((ref) => ref.id)).toEqual(["ses_a"]);
      sidecars.close();
    }));

  it("is not listed with an id that looks alike and came with an import", () =>
    inDir((dir) => {
      const probe = new Sidecars(dir);
      const own = probe.pathFor("ses.a");
      probe.close();
      write(own, said("ses:a"), said("ses.a"));
      const sidecars = new Sidecars(dir);
      expect(sidecars.list().map((ref) => ref.id)).toEqual(["ses.a"]);
      sidecars.close();
    }));
});
