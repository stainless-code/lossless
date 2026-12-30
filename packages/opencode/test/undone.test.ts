import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ingestEntries, LcmStore } from "lossless-core";
import { describe, expect, it, vi } from "vite-plus/test";

import type { SessionMessageInfo } from "../src/host.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { markUndone } from "../src/undone.ts";
import { fakeHost } from "./support/opencode-fake.ts";

const SESSION = "ses_undo";

/** Turn 1 is `u1` with the answer `a1`, which ran one tool. */
function storeOf(turns: number, path = ":memory:"): LcmStore {
  const store = new LcmStore(path);
  for (let turn = 1; turn <= turns; turn++) {
    ingestEntries(
      store,
      [
        { entryId: `${SESSION}:prompt:u${turn}`, role: "user" as const },
        { entryId: `${SESSION}:tool:a${turn}:call`, role: "toolResult" as const },
        { entryId: `${SESSION}:text:a${turn}:0`, role: "assistant" as const },
      ].map((entry) => ({ ...entry, text: `walrus ${entry.entryId}`, timestamp: turn })),
    );
  }
  return store;
}

const history = (...ids: string[]): SessionMessageInfo[] =>
  ids.map((id) => ({ id, type: id.startsWith("u") ? "user" : "assistant" }));

const removed = (store: LcmStore): string[] =>
  store.entryMarks().flatMap((row) => (row.removed ? [row.entryId.split(":")[2]!] : []));

describe("undone messages", () => {
  it("are the ones missing between messages that are there", () => {
    const store = storeOf(4);
    expect(markUndone(store, SESSION, history("u1", "a1", "u4", "a4"))).toEqual({
      removed: 6,
      restored: 0,
    });
    expect(removed(store)).toEqual(["u2", "a2", "a2", "u3", "a3", "a3"]);
    // Nothing changes twice, and what comes back loses its mark.
    expect(markUndone(store, SESSION, history("u1", "a1", "u4", "a4")).removed).toBe(0);
    expect(markUndone(store, SESSION, history("u1", "a1", "u2", "a2", "u4", "a4"))).toEqual({
      removed: 0,
      restored: 3,
    });
    expect(removed(store)).toEqual(["u3", "a3", "a3"]);
    store.close();
  });

  it("can be the first ones of the session", () => {
    const store = storeOf(2);
    markUndone(store, SESSION, history("u2", "a2"));
    expect(removed(store)).toEqual(["u1", "a1", "a1"]);
    store.close();
  });

  it("are not those before a compaction, which the history no longer lists", () => {
    const store = storeOf(4);
    ingestEntries(store, [
      { entryId: `${SESSION}:summary:c1`, role: "custom", text: "a checkpoint", timestamp: 9 },
    ]);
    const compaction: SessionMessageInfo = { id: "c1", type: "compaction", status: "completed" };
    markUndone(store, SESSION, [compaction, ...history("u2", "u4", "a4")]);
    expect(removed(store)).toEqual(["a2", "a2", "u3", "a3", "a3"]);
    store.close();
  });

  it("are not the answer that is being written, nor anything in an empty history", () => {
    const store = storeOf(3);
    markUndone(store, SESSION, history("u1", "a1", "u2", "a2", "u3"));
    markUndone(store, SESSION, []);
    expect(removed(store)).toEqual([]);
    store.close();
  });

  it.each([false, true])("are left out of every search, assembly %s", async (assembly) => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-undone-"));
    storeOf(3, join(dir, `${SESSION}.sqlite`)).close();
    const host = fakeHost(
      { sidecarDir: dir, assembly },
      { history: history("u1", "a1", "u3", "a3") },
    );
    const cleanup = await setupOpencodeLossless(host.ctx, host.options);
    const request = async (sessionID: string) =>
      host.sessionHooks.context?.({ sessionID, messages: [] } as never);
    const grep = host.tools.find((tool) => tool.name === "lcm_grep")!;
    const search = async (sessionID: string, input: Record<string, unknown>): Promise<string> => {
      const answer = await grep.execute(
        { query: "walrus", ...input } as never,
        { sessionID } as never,
      );
      return String((answer as { content: unknown }).content);
    };
    // The undo takes effect with this prompt, and no tool runs in the session.
    host.sessionHooks.prompt?.({ sessionID: SESSION, messageID: "u3", prompt: { text: "x" } });
    await request(SESSION);
    const elsewhere = await search("ses_other", { scope: "all_sessions" });
    expect(elsewhere).toContain(`[${SESSION}:prompt:u1]`);
    expect(elsewhere).not.toContain(":u2]");
    expect(await search(SESSION, {})).not.toContain(":u2]");
    const all = await search(SESSION, { include_removed: true });
    expect(all).toContain(`[${SESSION}:prompt:u2] (user) [removed]`);
    expect(all).toContain(`[${SESSION}:prompt:u1] (user) walrus`);
    await cleanup();
    expect(readFileSync(join(dir, "metrics.jsonl"), "utf8")).toMatch(
      /"kind":"branch-removed","removed":3,"restored":0/,
    );
  });

  it("are looked for once for each prompt, not for each request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-undone-"));
    storeOf(1, join(dir, `${SESSION}.sqlite`)).close();
    const host = fakeHost({ sidecarDir: dir, assembly: false }, { history: history("u1", "a1") });
    const read = vi.spyOn(host.ctx.session, "context");
    const cleanup = await setupOpencodeLossless(host.ctx, host.options);
    const request = async () =>
      host.sessionHooks.context?.({ sessionID: SESSION, messages: [] } as never);
    for (let turn = 1; turn <= 2; turn++) {
      host.sessionHooks.prompt?.({ sessionID: SESSION, messageID: "u1", prompt: { text: "x" } });
      for (let step = 0; step < 3; step++) await request();
      expect(read).toHaveBeenCalledTimes(turn);
    }
    await cleanup();
  });
});
