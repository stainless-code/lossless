import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LcmStore } from "lossless-core";
import { describe, expect, it } from "vite-plus/test";

import { followHistory } from "../src/history.ts";
import type { SessionMessageInfo } from "../src/host.ts";
import { storedEntries } from "../src/map.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { fakeHost, tick, type FakeHost } from "./support/opencode-fake.ts";

const SESSION = "ses_late";
const BODY = "x".repeat(1_000);

/** One turn as the host stores it: a prompt, an answer with two parallel tool
 * calls, and the closing answer. About 1,000 tokens. */
function turnMessages(turn: number): SessionMessageInfo[] {
  const tool = (call: number) => ({
    type: "tool",
    id: `call_${turn}_${call}`,
    name: "read",
    state: {
      status: "completed",
      input: {},
      content: [{ type: "text", text: `r${call} ${BODY}` }],
    },
  });
  return [
    { id: `msg_${turn}u`, type: "user", text: `question ${turn}` },
    {
      id: `msg_${turn}a`,
      type: "assistant",
      content: [{ type: "text", text: `looking ${turn}` }, tool(0), tool(1)],
    },
    {
      id: `msg_${turn}b`,
      type: "assistant",
      content: [{ type: "text", text: `answer ${turn} ${BODY}` }],
    },
  ];
}

function outgoing(history: readonly SessionMessageInfo[]): unknown[] {
  return history.flatMap((message): unknown[] => {
    const parts = (message.content ?? [{ type: "text", text: message.text }]) as Array<{
      type: string;
      id?: string;
    }>;
    return [
      { id: message.id, role: message.type, content: parts.filter((p) => p.type === "text") },
      ...parts.filter((p) => p.type === "tool").map((p) => ({ role: "tool", content: [p.id] })),
    ];
  });
}

/** The rows a session's history stands for, in its order. */
function rowIds(history: readonly SessionMessageInfo[]): string[] {
  return history.flatMap((message) =>
    message.type === "user"
      ? [`${SESSION}:prompt:${message.id}`]
      : (message.content as Array<{ type: string; id?: string }>).map((part) =>
          part.type === "tool"
            ? `${SESSION}:tool:${message.id}:${part.id}`
            : `${SESSION}:text:${message.id}:0`,
        ),
  );
}

async function request(host: FakeHost): Promise<unknown[]> {
  const event = {
    sessionID: SESSION,
    model: { providerID: "test", id: "model" },
    system: [],
    messages: outgoing(host.history),
    options: {},
    agent: "build",
    tools: {},
  };
  await host.sessionHooks.context?.(event);
  await tick();
  return event.messages;
}

/** Plays a turn through every hook. The second tool call finishes first. */
async function play(host: FakeHost, turn: number): Promise<unknown[]> {
  const [user, tools, answer] = turnMessages(turn) as [
    SessionMessageInfo,
    SessionMessageInfo,
    SessionMessageInfo,
  ];
  const text = (message: SessionMessageInfo, value: string) =>
    host.events.push({
      id: `evt_${message.id}`,
      type: "session.text.ended",
      data: { sessionID: SESSION, assistantMessageID: message.id, ordinal: 0, text: value },
    });
  host.sessionHooks.prompt?.({
    sessionID: SESSION,
    messageID: user.id,
    prompt: { text: user.text ?? "" },
  });
  host.history.push(user);
  await request(host);
  for (const call of [1, 0]) {
    host.toolHooks["execute.after"]?.({
      tool: "read",
      sessionID: SESSION,
      messageID: tools.id,
      id: `call_${turn}_${call}`,
      input: {},
      status: "completed",
      result: { content: [{ type: "text", text: `r${call} ${BODY}` }] },
    });
  }
  text(tools, `looking ${turn}`);
  host.history.push(tools);
  const sent = await request(host);
  text(answer, `answer ${turn} ${BODY}`);
  await tick();
  host.history.push(answer);
  return sent;
}

async function install(turnsBefore: number, dir = mkdtempSync(join(tmpdir(), "oc-late-"))) {
  const bodies: string[] = [];
  const host = fakeHost(
    { sidecarDir: dir, contextWindow: 20_000, keepRecentTokens: 3_000, summaryTokens: 600 },
    {
      history: Array.from({ length: turnsBefore }, (_, turn) => turnMessages(turn)).flat(),
      generate: {
        text: ({ prompt }) => {
          bodies.push(prompt);
          return Promise.resolve({ text: `summary ${bodies.length}` });
        },
      },
    },
  );
  return { dir, host, bodies, cleanup: await setupOpencodeLossless(host.ctx, host.options) };
}

function readStore<T>(dir: string, read: (store: LcmStore) => T): T {
  const store = new LcmStore(join(dir, `${SESSION}.sqlite`));
  try {
    return read(store);
  } finally {
    store.close();
  }
}

/** What the model is sent stands for the whole session, once and in order. */
function expectWhole(
  dir: string,
  asked: readonly SessionMessageInfo[],
  sent: readonly unknown[],
): void {
  const head = JSON.stringify(sent[0]);
  const shown = [...head.matchAll(/\[lcm:summary #(\d+) /g)].map((match) => Number(match[1]));
  const covered = readStore(dir, (store) =>
    shown.flatMap((id) =>
      store.messagesByIds(store.coveredMessageIds(id)).map((message) => message.entryId),
    ),
  );
  const kept = new Set(sent.map((message) => (message as { id?: string }).id));
  const replaced = asked.filter((message) => !kept.has(message.id));
  expect(shown.length).toBeGreaterThan(0);
  expect(covered).toEqual(rowIds(replaced));
}

describe("a plugin installed in a running session", () => {
  for (const before of [0, 20, 35]) {
    it(`keeps the order of the session after ${before} turns without it`, async () => {
      const { dir, host, cleanup } = await install(before);
      try {
        let sent: unknown[] = [];
        let first = 0;
        for (let turn = before; turn < before + (before === 0 ? 20 : 4); turn++) {
          sent = await play(host, turn);
          if (first === 0 && JSON.stringify(sent[0]).includes("[LCM session memory")) first = turn;
        }
        if (before > 0) expect(first).toBe(before);
        // The answer to the last request is in the history by now.
        expectWhole(dir, host.history.slice(0, -1), sent);
        const listed = new Set(rowIds(host.history));
        const stored = readStore(dir, (store) => store.allMessages().map((m) => m.entryId));
        expect(stored.filter((id) => listed.has(id)).slice(0, -1)).toEqual(
          rowIds(host.history).slice(0, -1),
        );
      } finally {
        await cleanup();
      }
    });
  }

  for (const other of ["no other pass", "passes of another process, one after the other"]) {
    it(`loses no result of parallel tools, with ${other}`, async () => {
      const { dir, host, cleanup } = await install(0);
      let release = (): void => {};
      try {
        host.sessionHooks.prompt?.({ sessionID: SESSION, messageID: "u", prompt: { text: "go" } });
        host.history.push({ id: "u", type: "user", text: "go" });
        let replaced = 0;
        for (let step = 0; step < 60; step++) {
          const id = `m${step}`;
          const calls = [0, 1].map((call) => ({
            type: "tool",
            id: `c${step}_${call}`,
            name: "read",
            state: {
              status: "completed",
              input: {},
              content: [{ type: "text", text: `r${call} ${BODY}` }],
            },
          }));
          // The last one finishes first, so its row comes before its sibling's.
          for (const call of [...calls].reverse()) {
            host.toolHooks["execute.after"]?.({
              tool: "read",
              sessionID: SESSION,
              messageID: id,
              id: call.id,
              input: {},
              status: "completed",
              result: { content: call.state.content },
            });
          }
          host.history.push({ id, type: "assistant", content: calls });
          if (other !== "no other pass" && step < 45 && step % 5 === 4) {
            const store = new LcmStore(join(dir, `${SESSION}.sqlite`));
            const { token } = store.openRun();
            release = () => {
              store.abandonRun(token);
              store.close();
              release = () => {};
            };
          }
          for (let i = 0; i < 2; i++) {
            const sent = await request(host);
            if (!JSON.stringify(sent[0]).includes("[LCM session memory")) continue;
            replaced++;
            expectWhole(dir, host.history, sent);
          }
          if (step % 5 === 3) release();
        }
        expect(replaced).toBeGreaterThan(10);
      } finally {
        release();
        await cleanup();
      }
    });
  }

  it("puts a store right that an older version filled in the wrong order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-late-"));
    const history = Array.from({ length: 12 }, (_, turn) => turnMessages(turn)).flat();
    // The older version stored new turns as they came and the ones before the
    // install behind them, one row per message, named by its last part.
    const { entries } = storedEntries(SESSION, history);
    readStore(dir, (store) => {
      const rows = [...entries.slice(24), ...entries.slice(0, 24)];
      for (const { entryId, text } of rows) {
        store.insertMessage({ entryId, role: "user", text, tokens: 1, timestamp: 1 });
      }
      store.insertSummary({
        kind: "leaf",
        text: "turn 11 and turn 0",
        tokens: 5,
        depth: 0,
        firstEntryId: rows[10]!.entryId,
        lastEntryId: rows[13]!.entryId,
        messageIds: store
          .messagesInSpan(rows[10]!.entryId, rows[13]!.entryId)
          .map((message) => message.id),
      });
    });
    const { host, cleanup } = await install(12, dir);
    try {
      await request(host);
      const { ids, summaries } = readStore(dir, (store) => ({
        ids: store.allMessages().map((message) => message.entryId),
        summaries: store.allSummaries().map((summary) => summary.text),
      }));
      expect(ids).toEqual(entries.map((entry) => entry.entryId));
      expect(summaries).not.toContain("turn 11 and turn 0");
      const rows = readFileSync(join(dir, "metrics.jsonl"), "utf8");
      expect(rows).toContain('"kind":"history-arranged"');
    } finally {
      await cleanup();
    }
  });

  it("does not store an answer that is still being written", async () => {
    const { dir, host, cleanup } = await install(1);
    try {
      host.history.push({
        id: "msg_open",
        type: "assistant",
        content: [{ type: "text", text: "half an ans" }],
        time: { created: 1 },
      });
      await request(host);
      const ids = readStore(dir, (store) => store.allMessages().map((m) => m.entryId));
      expect(ids).toEqual(rowIds(host.history.slice(0, -1)));
    } finally {
      await cleanup();
    }
  });

  it("stores what it missed in one write, not one per message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-late-write-"));
    const store = new LcmStore(join(dir, "store.sqlite"));
    const other = new LcmStore(join(dir, "store.sqlite"), { queryOnly: true });
    const history = [0, 1, 2].flatMap(turnMessages);
    const seen: number[] = [];
    const arrange = store.arrange.bind(store);
    store.arrange = (ids) => {
      seen.push(store.stats().messages, other.stats().messages);
      return arrange(ids);
    };
    followHistory(store, storedEntries(SESSION, history), () => undefined);
    const rows = rowIds(history).length;
    expect(seen).toEqual([rows, 0]);
    expect(other.stats().messages).toBe(rows);
    other.close();
    store.close();
  });
});
