import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "vite-plus/test";

import { SidecarStores } from "../src/util/sidecar-store.ts";

test("releasing one session closes its store, keeps its file and the other sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-release-"));
  const stores = new SidecarStores({ dir });
  try {
    const first = stores.for("a");
    const other = stores.for("b");
    first.insertMessage({ entryId: "e", role: "user", text: "kept", tokens: 1, timestamp: 1 });
    stores.release("a");
    stores.release("never opened");
    expect(stores.ids()).toEqual(["b"]);
    expect(() => first.messageCount()).toThrow();
    expect(other.messageCount()).toBe(0);
    expect(existsSync(stores.pathFor("a"))).toBe(true);
    expect(stores.for("a").messageCount()).toBe(1);
  } finally {
    stores.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
