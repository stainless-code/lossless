import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ingestEntries, LcmStore } from "lossless-core";
import { describe, expect, it, vi } from "vite-plus/test";

import type { SessionMessageInfo } from "../src/host.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { hostSaysOf, markUndone, restoreListed, stageListed, stageUndo } from "../src/undone.ts";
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

const assistant = (id: string): SessionMessageInfo => ({ id, type: "assistant" });

const removed = (store: LcmStore): string[] =>
  store.entryMarks().flatMap((row) => (row.removed ? [row.entryId.split(":")[2]!] : []));

describe("undone messages", () => {
  it("are the rows from the one the host names on, and what comes back loses its mark", () => {
    const store = storeOf(4);
    stageUndo(store, "u3");
    expect(markUndone(store, SESSION, history("u1", "a1"), "u3")).toBe(6);
    expect(removed(store)).toEqual(["u3", "a3", "a3", "u4", "a4", "a4"]);
    expect(markUndone(store, SESSION, history("u1", "a1"), "u3")).toBe(0);
    expect(restoreListed(store, SESSION, history("u1", "a1", "u3", "a3"))).toBe(3);
    expect(removed(store)).toEqual(["u4", "a4", "a4"]);
    store.close();
  });

  it("are everything from there on, also beside a compaction", () => {
    const compaction: SessionMessageInfo = { id: "c1", type: "compaction", status: "completed" };
    // Compact after turn 1, undo turn 2.
    const store = storeOf(2);
    stageUndo(store, "u2");
    markUndone(store, SESSION, [compaction], "u2");
    expect(removed(store)).toEqual(["u2", "a2", "a2"]);
    store.close();
    // Undo turn 3, then compact: a turn after the compaction stays.
    const later = storeOf(4);
    stageUndo(later, "u3");
    stageListed(later, history("u1", "a1", "u2", "a2", "u3", "a3"), "u3");
    markUndone(later, SESSION, [compaction, ...history("u4", "a4")], "u3");
    expect(removed(later)).toEqual(["u3", "a3", "a3"]);
    later.close();
  });

  const prompt = (store: LcmStore, id: string) =>
    ingestEntries(store, [
      { entryId: `${SESSION}:prompt:${id}`, role: "user", text: `walrus ${id}`, timestamp: 9 },
    ]);

  it("are not the messages stored after the undo, whatever the history says", () => {
    const store = storeOf(2);
    stageUndo(store, "u2");
    prompt(store, "u3");
    prompt(store, "u4");
    markUndone(store, SESSION, history("u1", "a1"), "u2");
    expect(removed(store)).toEqual(["u2", "a2", "a2"]);
    store.close();
  });

  it("are not the prompts that nobody answered, when the plugin missed the undo", () => {
    const store = storeOf(3);
    prompt(store, "u4");
    prompt(store, "u5");
    markUndone(store, SESSION, history("u1", "a1"), "u2");
    expect(removed(store)).toEqual(["u2", "a2", "a2", "u3", "a3", "a3"]);
    // The host names this one, so it is undone, answered or not.
    markUndone(store, SESSION, history("u1", "a1"), "u4");
    expect(removed(store).slice(6)).toEqual(["u4"]);
    store.close();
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
    stageUndo(store, "msg_2");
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

  describe("in a file that is imported", () => {
    const entry = (kind: string, id: string) =>
      `${SESSION}:${kind}:${id}${kind === "text" ? ":0" : ""}`;
    /** Three turns, and a prompt that nobody has answered. */
    const FILE = [
      ...["u1", "a1", "u2", "a2", "u3", "a3"].map((id) =>
        entry(id.startsWith("u") ? "prompt" : "text", id),
      ),
      entry("prompt", "u4"),
      "ses_other:text:a2:0",
      "p_leafs",
    ];
    const compaction = (id: string): SessionMessageInfo => ({
      id,
      type: "compaction",
      status: "completed",
    });
    const undoneIn = (listed: readonly SessionMessageInfo[], file = FILE) =>
      file.filter((id) => hostSaysOf(SESSION, listed, file)(id) === "undone");

    it("are the answers that a complete history lacks, with their prompts", () => {
      expect(undoneIn(history("u1", "a1"))).toEqual(FILE.slice(2, 6));
      expect(undoneIn(history("u3", "a3"))).toEqual(FILE.slice(0, 4));
      const says = hostSaysOf(SESSION, history("u1", "a1"), FILE);
      expect(says(FILE[0]!)).toBe("live");
      expect(says(entry("prompt", "u4"))).toBe("unknown");
    });

    it("are, after a compaction, only what follows an answer that came after it", () => {
      expect(undoneIn([compaction("c1"), ...history("u2", "a2")])).toEqual(FILE.slice(4, 6));
      expect(undoneIn([compaction("c1"), ...history("u2")])).toEqual([]);
      // Whatever its id says: the client that asked for it can have another clock.
      for (const id of ["a", "u2", "zz"]) expect(undoneIn([compaction(id)])).toEqual([]);
    });

    it("are not the end of a turn that was running when a compaction was asked for", () => {
      const file = ["prompt:u1", "tool:m1:x", "tool:m2:x", "tool:m3:x", "text:m4:0"].map(
        (id) => `${SESSION}:${id}`,
      );
      expect(undoneIn([compaction("m2")], file)).toEqual([]);
      const next = [...file, entry("prompt", "u2"), entry("text", "m6")];
      expect(undoneIn([compaction("m2"), ...history("u2"), assistant("m6")], next)).toEqual([]);
    });

    it("are unknown without a history, and in another session", () => {
      expect(new Set(FILE.map(hostSaysOf(SESSION, [], FILE)))).toEqual(new Set(["unknown"]));
      expect(new Set(FILE.map(hostSaysOf("ses_new", history("u1"), FILE)))).toEqual(
        new Set(["unknown"]),
      );
    });

    it("are never live messages, whatever clocks the ids come from", () => {
      let state = 11;
      const next = (below: number): number => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
        return (state >> 8) % below;
      };
      let proven = 0;
      for (let run = 0; run < 3_000; run++) {
        let made = 0;
        /** An id as a clock makes it that is wrong by up to a whole session. */
        const id = (skew: number) =>
          `msg_${String(500 + made++ + (skew === 0 ? 0 : next(2 * skew) - skew)).padStart(5, "0")}_${made}`;
        const client = next(3) * 20;
        // The clock of the server can be set back too.
        const server = next(3) * 20;
        const rows: Array<{ message: string; entryId: string }> = [];
        const row = (kind: string, message: string) =>
          rows.push({ message, entryId: entry(kind, message) });
        let stored: SessionMessageInfo[] = [];
        const undone = new Set<string>();
        for (let step = 0; step < 3 + next(12); step++) {
          const what = next(10);
          if (what < 7) {
            const user = id(client);
            row("prompt", user);
            // Sent while the turn runs. The host stores it behind the turn.
            const queued = next(4) === 0 ? id(client) : undefined;
            const isCompactionAsked = next(5) === 0 ? id(client) : undefined;
            stored.push({ id: user, type: "user" });
            const steps = 1 + next(4);
            for (let i = 0; i < steps; i++) {
              const answer = id(server);
              if (i === 0 && queued !== undefined) row("prompt", queued);
              row(i === steps - 1 ? "text" : "tool", answer);
              stored.push({ id: answer, type: "assistant" });
            }
            if (isCompactionAsked !== undefined) stored.push(compaction(isCompactionAsked));
            if (queued !== undefined) {
              const answer = id(server);
              stored.push({ id: queued, type: "user" }, { id: answer, type: "assistant" });
              row("text", answer);
            }
          } else if (what === 7) stored.push(compaction(id(client)));
          else {
            const users = stored.flatMap((m, i) => (m.type === "user" ? [i] : []));
            const at = users[next(Math.max(1, users.length))];
            if (at === undefined) continue;
            for (const message of stored.slice(at)) undone.add(message.id);
            stored = stored.slice(0, at);
          }
        }
        const from = Math.max(
          0,
          stored.findLastIndex((m) => m.type === "compaction"),
        );
        const file = rows.map((r) => r.entryId);
        const says = hostSaysOf(SESSION, stored.slice(from), file);
        const wrong = rows.filter((r) => says(r.entryId) === "undone" && !undone.has(r.message));
        expect(wrong, `run ${run}`).toEqual([]);
        proven += rows.filter((r) => says(r.entryId) === "undone").length;
      }
      expect(proven).toBeGreaterThan(1_000);
    });
  });

  /** A host whose sidecar and history a test can drive. */
  async function running(turns: number, ...listed: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-undone-"));
    const path = join(dir, `${SESSION}.sqlite`);
    storeOf(turns, path).close();
    return follow(dir, history(...listed));
  }

  /** One OpenCode that runs on the sidecars of `dir`. */
  async function follow(dir: string, listed: readonly SessionMessageInfo[]) {
    const host = fakeHost({ sidecarDir: dir, assembly: false }, { history: [...listed] });
    const cleanup = await setupOpencodeLossless(host.ctx, host.options);
    const store = new LcmStore(join(dir, `${SESSION}.sqlite`), { queryOnly: true });
    const stop = async () => {
      store.close();
      await cleanup();
    };
    return {
      stop,
      another: () => follow(dir, host.history),
      restart: async () => {
        await stop();
        return follow(dir, host.history);
      },
      host,
      marked: () => removed(store),
      prompt: (messageID: string) =>
        host.sessionHooks.prompt?.({ sessionID: SESSION, messageID, prompt: { text: "new" } }),
      tool: (messageID: string) =>
        host.toolHooks["execute.after"]?.({
          sessionID: SESSION,
          messageID,
          id: "call",
          tool: "read",
          input: {},
          status: "completed",
          result: "x",
        } as never),
      request: async () =>
        host.sessionHooks.context?.({ sessionID: SESSION, messages: [] } as never),
      event: async (type: string, data: object) => {
        host.events.push({ id: `evt_${type}`, type, data: { sessionID: SESSION, ...data } });
        await tick();
        await tick();
      },
    };
  }

  it("are not a message that waits in the queue while a turn goes on", async () => {
    // The queued prompt is stored before the rest of the answer, and the history
    // does not have it until its turn comes.
    const s = await running(1, "u1", "a1", "u2", "a2");
    s.prompt("u2");
    await s.request();
    s.prompt("queued");
    s.tool("a2");
    await s.request();
    s.host.history.push(...history("queued"));
    await s.request();
    expect(s.marked()).toEqual([]);
    await s.stop();
  });

  it("are not the end of a turn that still ran when the undone prompt was sent", async () => {
    // `u2` got its row before the rest of the first answer. A compaction came between
    // the two turns, so the history no longer lists the first one.
    const s = await running(1);
    s.prompt("u2");
    s.tool("a1_end");
    s.prompt("u3");
    s.tool("a2");
    const compaction = { id: "z", type: "compaction", status: "completed" };
    s.host.history.push(compaction, ...history("u2", "a2", "u3"));
    await s.event("session.revert.staged", { revert: { messageID: "u2" } });
    s.host.history.splice(1);
    await s.event("session.revert.committed", { to: "u2" });
    await vi.waitFor(() => expect(s.marked()).toEqual(["u2", "u3", "a2"]));
    await s.stop();
  });

  it("are not a prompt that went into the running turn, ahead of the undone one", async () => {
    // `u2` waits for the end of the first turn, and `steer` goes into that turn.
    const s = await running(1);
    s.prompt("u2");
    s.prompt("steer");
    s.tool("a1_end");
    s.tool("a2");
    const compaction = { id: "z", type: "compaction", status: "completed" };
    s.host.history.push(compaction, ...history("u2", "a2"));
    await s.event("session.revert.staged", { revert: { messageID: "u2" } });
    s.host.history.splice(1);
    await s.event("session.revert.committed", { to: "u2" });
    await vi.waitFor(() => expect(s.marked()).toEqual(["u2", "a2"]));
    await s.stop();
  });

  it("are right when the undo takes effect at once and the host answers late", async () => {
    const s = await running(1);
    s.prompt("u2");
    s.tool("a1_end");
    s.tool("a2");
    const compaction = { id: "z", type: "compaction", status: "completed" };
    s.host.history.push(compaction, ...history("u2", "a2"));
    const { session } = s.host.ctx;
    // Only the first answer is late, so the one for the commit overtakes it.
    let wait = 60;
    session.context = async () => {
      const listed = [...s.host.history];
      const ms = wait;
      wait = 0;
      await new Promise((resolve) => setTimeout(resolve, ms));
      return listed;
    };
    await s.event("session.revert.staged", { revert: { messageID: "u2" } });
    s.host.history.splice(1);
    await s.event("session.revert.committed", { to: "u2" });
    await vi.waitFor(() => expect(s.marked()).toEqual(["u2", "a2"]));
    await s.stop();
  });

  describe("after a restart between the undo and the next prompt", () => {
    const compaction: SessionMessageInfo = { id: "z", type: "compaction", status: "completed" };
    /** Two turns, a compaction, two more turns, and an undo of these two. */
    async function staged() {
      const s = await running(4);
      s.host.history.push(compaction, ...history("u3", "a3", "u4", "a4"));
      await s.event("session.revert.staged", { revert: { messageID: "u3" } });
      return s;
    }
    const UNDONE = ["u3", "a3", "a3", "u4", "a4", "a4"];

    it("are all of them", async () => {
      const s = await (await staged()).restart();
      s.host.history.splice(1);
      s.prompt("u5");
      await s.event("session.revert.committed", { to: "u3" });
      await vi.waitFor(() => expect(s.marked()).toEqual(UNDONE));
      await s.stop();
    });

    it("are not the end of a turn that still ran when the undone prompt was sent", async () => {
      const before = await running(1);
      before.prompt("u2");
      before.tool("a1_end");
      before.tool("a2");
      before.host.history.push(compaction, ...history("u2", "a2"));
      await before.event("session.revert.staged", { revert: { messageID: "u2" } });
      const s = await before.restart();
      s.host.history.splice(1);
      s.prompt("u3");
      await s.event("session.revert.committed", { to: "u2" });
      await vi.waitFor(() => expect(s.marked()).toEqual(["u2", "a2"]));
      await s.stop();
    });

    it("are none when the undo was taken back, before the restart or after it", async () => {
      for (const isBefore of [true, false]) {
        let s = await staged();
        if (isBefore) await s.event("session.revert.cleared", {});
        s = await s.restart();
        if (!isBefore) await s.event("session.revert.cleared", {});
        s.prompt("u5");
        s.tool("a5");
        await s.request();
        expect(s.marked()).toEqual([]);
        // An undo that the plugin did not see begin, back to the same message: what the
        // first one covered does not say where this one ends.
        s.host.history.splice(1);
        await s.event("session.revert.committed", { to: "u3" });
        await vi.waitFor(() => expect(s.marked()).toEqual([...UNDONE, "u5", "a5"]));
        await s.stop();
      }
    });

    it("are the same when two processes follow the session", async () => {
      const one = await staged();
      const two = await one.another();
      two.prompt("u5");
      for (const s of [two, one, two]) {
        s.host.history.splice(1);
        await s.event("session.revert.committed", { to: "u3" });
        await vi.waitFor(() => expect(s.marked()).toEqual(UNDONE));
      }
      await one.stop();
      await two.stop();
    });

    it("are found by their place when an older version saw the undo begin", async () => {
      const before = await running(4);
      const s = await before.restart();
      s.host.history.push(compaction);
      s.prompt("u5");
      await s.event("session.revert.committed", { to: "u3" });
      await vi.waitFor(() => expect(s.marked()).toEqual(UNDONE));
      await s.stop();
    });

    it("are not told by an earlier undo that began elsewhere", async () => {
      const s = await staged();
      s.prompt("u5");
      s.tool("a5");
      s.host.history.splice(1, 4, ...history("u3", "a3", "u4", "a4"));
      await s.event("session.revert.committed", { to: "u5" });
      await vi.waitFor(() => expect(s.marked()).toEqual(["u5", "a5"]));
      await s.stop();
    });
  });

  it("are not a message queued right behind the prompt that ends an undo", async () => {
    const s = await running(2, "u1", "a1");
    // Stopped before its answer, and undone with the turn before it.
    s.prompt("stopped");
    await s.event("session.revert.staged", { revert: { messageID: "u2" } });
    s.prompt("u3");
    s.prompt("queued");
    await s.event("session.revert.committed", { to: "u2" });
    await s.request();
    expect(s.marked()).toEqual(["u2", "a2", "a2", "stopped"]);
    await s.stop();
  });

  it("are not those of an undo that was taken back", async () => {
    const s = await running(3, "u1", "a1", "u2", "a2");
    await s.event("session.revert.staged", { revert: { messageID: "u2" } });
    await s.event("session.revert.cleared", {});
    expect(s.marked()).toEqual([]);
    // What was there at the first undo says nothing about a later one.
    s.prompt("u4");
    s.tool("a4");
    await s.event("session.revert.committed", { to: "u3" });
    expect(s.marked()).toEqual(["u3", "a3", "a3", "u4", "a4"]);
    // What the host lists again is found again.
    s.host.history.push(...history("u3", "a3"));
    s.prompt("u5");
    await s.request();
    expect(s.marked()).toEqual(["u4", "a4"]);
    await s.stop();
  });

  it("get their mark back off at the next request when the history could not be read", async () => {
    const s = await running(2, "u1", "a1");
    await s.event("session.revert.committed", { to: "u2" });
    expect(s.marked()).toEqual(["u2", "a2", "a2"]);
    s.host.history.push(...history("u2", "a2"));
    const { session } = s.host.ctx;
    const context = session.context.bind(session);
    session.context = () => Promise.reject(new Error("busy"));
    s.prompt("u3");
    await s.request();
    expect(s.marked()).toEqual(["u2", "a2", "a2"]);
    session.context = context;
    await s.request();
    expect(s.marked()).toEqual([]);
    await s.stop();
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
    // The undo takes effect, and no tool runs in the session.
    host.events.push({
      id: "evt_1",
      type: "session.revert.committed",
      data: { sessionID: SESSION, to: "u2" },
    });
    await tick();
    host.sessionHooks.prompt?.({ sessionID: SESSION, messageID: "u4", prompt: { text: "x" } });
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
      /"kind":"branch-removed","removed":3/,
    );
  });

  it.each([0, 1])("cost %s looks at the history for each prompt", async (looks) => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-undone-"));
    const stored = storeOf(2, join(dir, `${SESSION}.sqlite`));
    // Without a marked row there is nothing to give back.
    if (looks > 0) stored.setRemoved([`${SESSION}:prompt:u2`], 1);
    stored.close();
    const host = fakeHost({ sidecarDir: dir, assembly: false }, { history: history("u1", "a1") });
    const read = vi.spyOn(host.ctx.session, "context");
    const cleanup = await setupOpencodeLossless(host.ctx, host.options);
    const request = async () =>
      host.sessionHooks.context?.({ sessionID: SESSION, messages: [] } as never);
    for (let turn = 1; turn <= 2; turn++) {
      host.sessionHooks.prompt?.({ sessionID: SESSION, messageID: "u1", prompt: { text: "x" } });
      for (let step = 0; step < 3; step++) await request();
      expect(read).toHaveBeenCalledTimes(turn * looks);
    }
    await cleanup();
  });
});
