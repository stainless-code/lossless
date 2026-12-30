import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ingestEntries, LcmStore } from "lossless-core";
import { describe, expect, it, vi } from "vite-plus/test";

import type { SessionMessageInfo } from "../src/host.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { markUndone } from "../src/undone.ts";
import { fakeHost, tick } from "./support/opencode-fake.ts";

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

  it("are everything from the message the host names, also beside a compaction", () => {
    const compaction: SessionMessageInfo = { id: "c1", type: "compaction", status: "completed" };
    // Compact after turn 1, undo turn 2. The prompt after it is not in the history yet.
    const store = storeOf(2);
    expect(markUndone(store, SESSION, [compaction]).removed).toBe(0);
    markUndone(store, SESSION, [compaction], "u2");
    expect(removed(store)).toEqual(["u2", "a2", "a2"]);
    store.close();
    // Undo turn 3, then compact: a turn after the compaction stays.
    const later = storeOf(4);
    markUndone(later, SESSION, [compaction, ...history("u4", "a4")], "u3");
    expect(removed(later)).toEqual(["u3", "a3", "a3"]);
    later.close();
  });

  it("are found when the message the host names has no row", () => {
    const store = new LcmStore(":memory:");
    for (const id of ["msg_1", "msg_3", "msg_4"]) {
      ingestEntries(store, [
        { entryId: `${SESSION}:text:${id}:0`, role: "assistant", text: id, timestamp: 1 },
      ]);
    }
    markUndone(store, SESSION, history("msg_1"), "msg_5");
    expect(removed(store)).toEqual([]);
    markUndone(store, SESSION, history("msg_1"), "msg_2");
    expect(removed(store)).toEqual(["msg_3", "msg_4"]);
    store.close();
  });

  it("are marked when the host drops them, without another prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-undone-"));
    const path = join(dir, `${SESSION}.sqlite`);
    storeOf(3, path).close();
    const host = fakeHost({ sidecarDir: dir }, { history: history("u1", "a1") });
    const cleanup = await setupOpencodeLossless(host.ctx, host.options);
    for (const sessionID of ["ses_no_store", SESSION]) {
      host.events.push({
        id: `evt_${sessionID}`,
        type: "session.revert.committed",
        data: { sessionID, to: "u2" },
      });
    }
    const store = new LcmStore(path, { queryOnly: true });
    await vi.waitFor(() => expect(removed(store)).toEqual(["u2", "a2", "a2", "u3", "a3", "a3"]));
    expect(existsSync(join(dir, "ses_no_store.sqlite"))).toBe(false);
    store.close();
    await cleanup();
  });

  it("are not the prompt that made the host drop them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-undone-"));
    const path = join(dir, `${SESSION}.sqlite`);
    storeOf(2, path).close();
    // The first look is slow, and does not have the new prompt yet.
    let answerFirst: (history: SessionMessageInfo[]) => void = () => undefined;
    const context = vi
      .fn()
      .mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)))
      .mockResolvedValue(history("u1", "a1", "u3"));
    const host = fakeHost({ sidecarDir: dir, assembly: false }, { session: { context } });
    const cleanup = await setupOpencodeLossless(host.ctx, host.options);
    host.sessionHooks.prompt?.({ sessionID: SESSION, messageID: "u3", prompt: { text: "new" } });
    host.events.push({
      id: "evt_1",
      type: "session.revert.committed",
      data: { sessionID: SESSION, to: "u2" },
    });
    await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(1));
    const request = host.sessionHooks.context?.({ sessionID: SESSION, messages: [] } as never);
    await tick();
    answerFirst(history("u1", "a1"));
    await request;
    const store = new LcmStore(path, { queryOnly: true });
    expect(removed(store)).toEqual(["u2", "a2", "a2"]);
    store.close();
    await cleanup();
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
