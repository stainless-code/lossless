import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { LcmStore, cutIndexFor, ingestEntries, normalizeRole } from "lossless-core";
import { describe, expect, it, vi } from "vite-plus/test";

import type { SessionMessageInfo } from "../src/host.ts";
import { storedEntries } from "../src/map.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { fakeHost, tick, type FakeHost } from "./support/opencode-fake.ts";

const SESSION = "ses_async";
const MODEL = { providerID: "test", id: "model" } as const;
const CONTEXT_WINDOW = 1000;

const USER_1 = "the first request asks about the northern passage. ".repeat(24);
const ASSISTANT_1 = "the first answer charts the shoals. ".repeat(24);
const USER_2 = "the second request asks about the southern route. ".repeat(24);
const ASSISTANT_2 = "the second answer names the southern harbor. ".repeat(24);

const HISTORY: SessionMessageInfo[] = [
  { id: "msg_u1", type: "user", text: USER_1 },
  {
    id: "msg_a1",
    type: "assistant",
    content: [{ type: "text", text: ASSISTANT_1 }],
    tokens: { input: 500, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
  },
  { id: "msg_u2", type: "user", text: USER_2 },
  {
    id: "msg_a2",
    type: "assistant",
    content: [{ type: "text", text: ASSISTANT_2 }],
    tokens: { input: 700, output: 10, reasoning: 0, cache: { read: 100, write: 0 } },
  },
];

function outgoing(): unknown[] {
  return [
    { id: "msg_u1", role: "user", content: [{ type: "text", text: USER_1 }] },
    { id: "msg_a1", role: "assistant", content: [{ type: "text", text: ASSISTANT_1 }] },
    { id: "msg_u2", role: "user", content: [{ type: "text", text: USER_2 }] },
    { id: "msg_a2", role: "assistant", content: [{ type: "text", text: ASSISTANT_2 }] },
  ];
}

function sidecarPath(dir: string): string {
  return join(dir, `${SESSION}.sqlite`);
}

function keepFor(): number {
  const wrapped = storedEntries(SESSION, HISTORY).entries.map((entry) => ({
    role: entry.role,
    content: entry.text,
  }));
  for (let keep = 1; keep <= 20_000; keep++) {
    if (cutIndexFor(wrapped, keep) === 2) return keep;
  }
  throw new Error("no keep budget cuts at two entries");
}

function committedSummaries(path: string): number {
  const db = new DatabaseSync(path);
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS count FROM summaries WHERE status = 'committed'")
      .get() as { count: number };
    return Number(row.count);
  } finally {
    db.close();
  }
}

async function waitFor(check: () => boolean): Promise<void> {
  while (!check()) {
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface Seeded {
  readonly dir: string;
  readonly host: FakeHost;
  readonly cleanup: () => Promise<void>;
  readonly calls: () => number;
  readonly release: () => void;
}

async function setup(): Promise<Seeded> {
  const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-async-"));
  const mapped = storedEntries(SESSION, HISTORY);
  const store = new LcmStore(sidecarPath(dir));
  try {
    ingestEntries(
      store,
      mapped.entries.map((entry) => ({
        entryId: entry.entryId,
        role: normalizeRole(entry.role),
        text: entry.text,
        timestamp: 1,
      })),
    );
  } finally {
    store.close();
  }

  let calls = 0;
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const host = fakeHost(
    {
      sidecarDir: dir,
      assembly: true,
      contextWindow: CONTEXT_WINDOW,
      keepRecentTokens: keepFor(),
      summaryTokens: 400,
    },
    {
      history: [...HISTORY],
      model: {
        list: () =>
          Promise.resolve({
            data: [
              { providerID: MODEL.providerID, id: MODEL.id, limit: { context: CONTEXT_WINDOW } },
            ],
          }),
      },
      generate: {
        text: async () => {
          calls++;
          await gate;
          return { text: "the asynchronous summary" };
        },
      },
    },
  );
  const cleanup = await setupOpencodeLossless(host.ctx, host.options);
  host.sessionHooks.prompt?.({
    sessionID: SESSION,
    messageID: "msg_open",
    prompt: { text: "open the sidecar" },
  });
  return { dir, host, cleanup, calls: () => calls, release };
}

function event(messages: unknown[]): {
  sessionID: string;
  model: { providerID: string; id: string };
  system: unknown[];
  messages: unknown[];
  options: Record<string, unknown>;
  agent: string;
  tools: Record<string, { description: string; input: unknown }>;
} {
  return {
    sessionID: SESSION,
    model: MODEL,
    system: [],
    messages,
    options: {},
    agent: "build",
    tools: {},
  };
}

function lastAction(dir: string): { action: string; reason?: string; cutCount?: number } {
  const lines = readFileSync(join(dir, "metrics.jsonl"), "utf8").trim().split("\n");
  return JSON.parse(lines[lines.length - 1] ?? "{}") as {
    action: string;
    reason?: string;
    cutCount?: number;
  };
}

/** A plain chat, one request per turn, with an answer of about 500 tokens each. */
async function chat(turns: number, answer: () => Promise<{ text: string }>) {
  const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-chat-"));
  const host = fakeHost(
    { sidecarDir: dir, contextWindow: 4000, keepRecentTokens: 600, summaryTokens: 300 },
    { generate: { text: answer } },
  );
  const history = host.history;
  const cleanup = await setupOpencodeLossless(host.ctx, host.options);
  const sent: unknown[][] = [];
  try {
    for (let turn = 0; turn < turns; turn++) {
      const text = `question ${turn}`;
      host.sessionHooks.prompt?.({
        sessionID: SESSION,
        messageID: `msg_u${turn}`,
        prompt: { text },
      });
      history.push({ id: `msg_u${turn}`, type: "user", text });
      const request = event(
        history.map((message) => ({
          id: message.id,
          role: message.type,
          content: [{ type: "text", text: message.text ?? `answer ${"x".repeat(2_000)}` }],
        })),
      );
      await host.sessionHooks.context?.(request);
      sent.push(request.messages);
      const reply = `answer ${"x".repeat(2_000)}`;
      history.push({
        id: `msg_a${turn}`,
        type: "assistant",
        content: [{ type: "text", text: reply }],
        tokens: { input: Math.ceil(JSON.stringify(request.messages).length / 4) },
      });
      host.events.push({
        id: `evt_${turn}`,
        type: "session.text.ended",
        data: { sessionID: SESSION, assistantMessageID: `msg_a${turn}`, ordinal: 0, text: reply },
      });
      await tick();
    }
  } finally {
    await cleanup();
  }
  const rows = readFileSync(join(dir, "metrics.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { kind: string; action?: string; outcome?: string });
  return { sent, rows };
}

describe("async pass", () => {
  it("replaces the old part of a plain chat, one request per turn", async () => {
    let calls = 0;
    const { sent, rows } = await chat(10, () =>
      Promise.resolve({ text: `the summary ${++calls}` }),
    );
    const swaps = rows.filter((row) => row.kind === "projection" && row.action === "swap");
    expect(swaps).toHaveLength(1);
    const fronts = sent.map((messages) => JSON.stringify(messages[0]));
    expect(fronts.filter((front, i) => i > 0 && front !== fronts[i - 1])).toHaveLength(1);
    expect(JSON.stringify(sent[9]).length / 4).toBeLessThan(0.86 * 4000);
    expect(calls).toBeLessThan(10);
  });

  it("stops asking a summarizer that never answers, however many turns follow", async () => {
    const { rows } = await chat(16, () => Promise.reject(new Error("no model")));
    const failed = rows.filter((row) => row.kind === "pass" && row.outcome === "failed");
    expect(failed).toHaveLength(3);
  });

  it("ends quietly when the plugin is reloaded or stopped while it runs", async () => {
    const seeded = await setup();
    const unhandled: unknown[] = [];
    const listen = (error: unknown) => void unhandled.push(error);
    process.on("unhandledRejection", listen);
    try {
      await seeded.host.sessionHooks.context?.(event(outgoing()));
      expect(seeded.calls()).toBe(1);
      await seeded.cleanup();
      seeded.release();
      await vi.waitFor(() =>
        expect(lastAction(seeded.dir)).toMatchObject({
          kind: "pass",
          outcome: "nothing",
          reason: "store-closed",
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      expect(committedSummaries(sidecarPath(seeded.dir))).toBe(0);
    } finally {
      process.off("unhandledRejection", listen);
    }
  });

  it("starts none while another pass of the session runs, and does not count that as a try", async () => {
    const seeded = await setup();
    const other = new LcmStore(sidecarPath(seeded.dir));
    try {
      const { token } = other.openRun({ session: SESSION });
      for (let i = 0; i < 5; i++) await seeded.host.sessionHooks.context?.(event(outgoing()));
      expect(seeded.calls()).toBe(0);
      expect(lastAction(seeded.dir)).toMatchObject({ action: "kick", reason: "kick-in-flight" });
      other.abandonRun(token);
      await seeded.host.sessionHooks.context?.(event(outgoing()));
      expect(seeded.calls()).toBe(1);
      expect(lastAction(seeded.dir)).toMatchObject({ action: "kick", reason: "summary-missing" });
    } finally {
      other.close();
      seeded.release();
      await seeded.cleanup();
    }
  });

  it("starts one pass per boundary and applies its frontier on the next request", async () => {
    const seeded = await setup();
    try {
      const first = event(outgoing());
      await seeded.host.sessionHooks.context?.(first);
      expect(seeded.calls()).toBe(1);
      expect(first.messages).toHaveLength(4);
      expect(lastAction(seeded.dir)).toMatchObject({
        action: "kick",
        reason: "summary-missing",
      });

      const second = event(outgoing());
      await seeded.host.sessionHooks.context?.(second);
      expect(seeded.calls()).toBe(1);
      expect(second.messages).toHaveLength(4);
      expect(lastAction(seeded.dir)).toMatchObject({
        action: "kick",
        reason: "kick-in-flight",
      });

      seeded.release();
      await waitFor(() => committedSummaries(sidecarPath(seeded.dir)) > 0);
      await tick();

      const third = event(outgoing());
      await seeded.host.sessionHooks.context?.(third);
      expect(third.messages).toHaveLength(3);
      const head = third.messages[0] as { content: Array<{ text: string }> };
      expect(head.content[0]?.text).toContain("[LCM session memory");
      expect(head.content[0]?.text).toContain("the asynchronous summary");
      expect(lastAction(seeded.dir)).toMatchObject({ action: "swap", cutCount: 2 });
    } finally {
      seeded.release();
      await seeded.cleanup();
    }
  });
});
