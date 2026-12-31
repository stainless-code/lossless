import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { LcmStore, cutIndexFor, ingestEntries, normalizeRole, runCompaction } from "lossless-core";
import { describe, expect, it, vi } from "vite-plus/test";

import type { SessionCompactionEvent, SessionMessageInfo } from "../src/host.ts";
import { storedEntries } from "../src/map.ts";
import { readMetricRows } from "../src/metrics.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { fakeHost, type FakeHost } from "./support/opencode-fake.ts";

const SESSION = "ses_compaction_hook";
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

/** The prepared request the host would hand the hook: the full transcript, as
 * `toLLMMessages` builds it. */
function transcript(): unknown[] {
  return [
    { id: "msg_u1", role: "user", content: [{ type: "text", text: USER_1 }] },
    { id: "msg_a1", role: "assistant", content: [{ type: "text", text: ASSISTANT_1 }] },
    { id: "msg_u2", role: "user", content: [{ type: "text", text: USER_2 }] },
    { id: "msg_a2", role: "assistant", content: [{ type: "text", text: ASSISTANT_2 }] },
  ];
}

function event(messages: unknown[]): SessionCompactionEvent {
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

function sidecarPath(dir: string): string {
  return join(dir, `${SESSION}.sqlite`);
}

function keepFor(wanted: number): number {
  const wrapped = storedEntries(SESSION, HISTORY).entries.map((entry) => ({
    role: entry.role,
    content: entry.text,
  }));
  for (let keep = 1; keep <= 20_000; keep++) {
    if (cutIndexFor(wrapped, keep) === wanted) return keep;
  }
  throw new Error(`no keep budget cuts at ${wanted} entries`);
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

interface MetricRow {
  readonly kind?: string;
  readonly action?: string;
  readonly reason?: string;
  readonly source?: string;
  readonly cutCount?: number;
  readonly summaryIds?: number[];
  readonly checkpoint?: string;
}

function lastMetric(dir: string): MetricRow {
  const rows = readFileSync(join(dir, "metrics.jsonl"), "utf8").trim().split("\n");
  return JSON.parse(rows[rows.length - 1] ?? "{}") as MetricRow;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Mode = "covered" | "uncovered" | "failing";

interface Seeded {
  readonly dir: string;
  readonly host: FakeHost;
  readonly cleanup: () => Promise<void>;
  readonly calls: () => number;
  readonly summaryId?: number;
}

async function setup(mode: Mode, keep?: number, callBudget?: number): Promise<Seeded> {
  const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-compact-hook-"));
  const mapped = storedEntries(SESSION, HISTORY);
  const budget = keep ?? keepFor(2);
  const store = new LcmStore(sidecarPath(dir));
  let summaryId: number | undefined;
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
    if (mode === "covered") {
      const first = mapped.entries[0];
      const last = mapped.entries[1];
      if (!first || !last) throw new Error("no aged set");
      summaryId = store.insertSummary({
        kind: "leaf",
        text: "the first two entries, summarized",
        tokens: 6,
        depth: 1,
        firstEntryId: first.entryId,
        lastEntryId: last.entryId,
        messageIds: store.messagesInSpan(first.entryId, last.entryId).map((message) => message.id),
      }).id;
    }
  } finally {
    store.close();
  }

  let calls = 0;
  const host = fakeHost(
    {
      sidecarDir: dir,
      assembly: true,
      contextWindow: CONTEXT_WINDOW,
      keepRecentTokens: budget,
      summaryTokens: 400,
      ...(callBudget === undefined ? {} : { summarizerTokensPerCall: callBudget }),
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
        text: () => {
          calls++;
          return mode === "failing"
            ? Promise.reject(new Error("the summarizer is down"))
            : Promise.resolve({ text: "the blocking summary" });
        },
      },
    },
  );
  const cleanup = await setupOpencodeLossless(host.ctx, host.options);
  return { dir, host, cleanup, calls: () => calls, summaryId };
}

describe("compaction checkpoint", () => {
  it("returns the covered frontier without calling a model", async () => {
    const seeded = await setup("covered");
    try {
      const request = event(transcript());
      await seeded.host.sessionHooks.compaction?.(request);

      expect(seeded.calls()).toBe(0);
      const result = request.result;
      expect(result).toBeDefined();
      expect(result?.summary).toContain("[LCM session memory");
      expect(result?.summary).toContain("the first two entries, summarized");
      expect(result?.metadata).toEqual({
        lcm: true,
        summaryIds: [seeded.summaryId],
        cutCount: 2,
        checkpoint: expect.any(String),
        keepID: "msg_u2",
      });
      expect(result?.tokens).toBeUndefined();
      expect(result?.native).toBeUndefined();
      expect(lastMetric(seeded.dir)).toMatchObject({
        kind: "compaction-checkpoint",
        action: "checkpoint",
        source: "frontier",
        cutCount: 2,
        summaryIds: [seeded.summaryId],
      });
    } finally {
      await seeded.cleanup();
    }
  });

  it("runs one blocking pass for an uncovered span and returns its frontier", async () => {
    const seeded = await setup("uncovered");
    try {
      const request = event(transcript());
      await seeded.host.sessionHooks.compaction?.(request);

      expect(seeded.calls()).toBe(1);
      expect(request.result?.summary).toContain("[LCM session memory");
      expect(request.result?.summary).toContain("the blocking summary");
      const ids = request.result?.metadata?.summaryIds;
      expect(Array.isArray(ids)).toBe(true);
      expect(ids).toHaveLength(1);
      expect(request.result?.metadata?.cutCount).toBe(2);
      expect(committedSummaries(sidecarPath(seeded.dir))).toBe(1);
      expect(lastMetric(seeded.dir)).toMatchObject({
        action: "checkpoint",
        source: "pass",
        cutCount: 2,
      });
    } finally {
      await seeded.cleanup();
    }
  });

  it("uses a summary that reaches past the cut, without a pass", async () => {
    const seeded = await setup("uncovered");
    try {
      const { entries } = storedEntries(SESSION, HISTORY);
      const span = [entries[0]!.entryId, entries.at(-1)!.entryId] as const;
      const store = new LcmStore(sidecarPath(seeded.dir));
      store.insertSummary({
        kind: "leaf",
        text: "all of it, summarized",
        tokens: 4,
        depth: 0,
        firstEntryId: span[0],
        lastEntryId: span[1],
        messageIds: store.messagesInSpan(...span).map((message) => message.id),
      });
      store.close();
      const request = event(transcript());
      await seeded.host.sessionHooks.compaction?.(request);
      expect(seeded.calls()).toBe(0);
      expect(request.result?.summary).toContain("all of it, summarized");
      expect(request.result?.metadata?.cutCount).toBe(2);
      expect(lastMetric(seeded.dir)).toMatchObject({ action: "checkpoint", source: "frontier" });
    } finally {
      await seeded.cleanup();
    }
  });

  it("uses a summary that reaches past the cut also after a pass", async () => {
    const seeded = await setup("uncovered");
    try {
      const { entries } = storedEntries(SESSION, HISTORY);
      const span = [entries[1]!.entryId, entries.at(-1)!.entryId] as const;
      const store = new LcmStore(sidecarPath(seeded.dir));
      store.insertSummary({
        kind: "leaf",
        text: "all but the first, summarized",
        tokens: 5,
        depth: 0,
        firstEntryId: span[0],
        lastEntryId: span[1],
        messageIds: store.messagesInSpan(...span).map((message) => message.id),
      });
      store.close();
      const request = event(transcript());
      await seeded.host.sessionHooks.compaction?.(request);
      expect(seeded.calls()).toBe(1);
      expect(request.result?.summary).toContain("the blocking summary");
      expect(request.result?.summary).toContain("all but the first, summarized");
      expect(lastMetric(seeded.dir)).toMatchObject({ action: "checkpoint", source: "pass" });
    } finally {
      await seeded.cleanup();
    }
  });

  it("needs no summary for a message that was undone between the others", async () => {
    const seeded = await setup("uncovered", 1);
    try {
      const [first, , third] = storedEntries(SESSION, HISTORY).entries;
      const path = sidecarPath(seeded.dir);
      const store = new LcmStore(path);
      // The answer in between was taken back. Its row stays, and so did its summary.
      store.insertSummary({
        kind: "leaf",
        text: "tells the undone answer",
        tokens: 3,
        depth: 0,
        firstEntryId: first!.entryId,
        lastEntryId: third!.entryId,
        messageIds: store
          .messagesInSpan(first!.entryId, third!.entryId)
          .map((message) => message.id),
      });
      const next = "the third request asks about the way home";
      seeded.host.history.splice(1, 1);
      seeded.host.history.push({ id: "msg_u3", type: "user", text: next });
      store.setRemoved([storedEntries(SESSION, HISTORY).entries[1]!.entryId], 1);
      const request = event([
        ...transcript().filter((message) => isRecord(message) && message.id !== "msg_a1"),
        { id: "msg_u3", role: "user", content: [{ type: "text", text: next }] },
      ]);
      await seeded.host.sessionHooks.compaction?.(request);
      expect(lastMetric(seeded.dir)).toMatchObject({ action: "checkpoint", source: "pass" });
      expect(request.result?.summary).toContain("the blocking summary");
      expect(request.result?.summary).not.toContain("tells the undone answer");
      store.close();
    } finally {
      await seeded.cleanup();
    }
  });

  it("asks for a pass when only the last message has a summary", async () => {
    const seeded = await setup("uncovered");
    try {
      const [first, last] = storedEntries(SESSION, HISTORY).entries;
      const store = new LcmStore(sidecarPath(seeded.dir));
      store.insertSummary({
        kind: "leaf",
        text: "only the answer",
        tokens: 3,
        depth: 0,
        firstEntryId: last!.entryId,
        lastEntryId: last!.entryId,
        messageIds: [store.messageByEntryId(last!.entryId)!.id],
      });
      const request = event(transcript());
      await seeded.host.sessionHooks.compaction?.(request);
      expect(seeded.calls()).toBe(1);
      expect(store.coveringSummaryId(first!.entryId)).toBeDefined();
      expect(request.result?.summary).toContain("the blocking summary");
      expect(request.result?.summary).toContain("only the answer");
      store.close();
    } finally {
      await seeded.cleanup();
    }
  });

  it("leaves the result unset and records a failure when the pass fails", async () => {
    const seeded = await setup("failing");
    try {
      const request = event(transcript());
      await seeded.host.sessionHooks.compaction?.(request);

      expect(request.result).toBeUndefined();
      expect(committedSummaries(sidecarPath(seeded.dir))).toBe(0);
      const row = lastMetric(seeded.dir);
      expect(row).toMatchObject({
        kind: "compaction-checkpoint",
        action: "fail",
        reason: "pass-failed",
      });
      expect(row.checkpoint).toBeUndefined();
    } finally {
      await seeded.cleanup();
    }
  });

  it("leaves the compaction to the host when the plugin is reloaded in the middle of it", async () => {
    const seeded = await setup("uncovered");
    let answer = (): void => undefined;
    let isAsked = false;
    seeded.host.ctx.generate!.text = () => {
      isAsked = true;
      return new Promise((resolve) => (answer = () => resolve({ text: "too late" })));
    };
    const request = event(transcript());
    const done = Promise.resolve(seeded.host.sessionHooks.compaction?.(request));
    await vi.waitFor(() => expect(isAsked).toBe(true));
    await seeded.cleanup();
    answer();
    await expect(done).resolves.toBeUndefined();
    expect(request.result).toBeUndefined();
    expect(lastMetric(seeded.dir)).toMatchObject({ action: "skip", reason: "store-closed" });
  });

  it("passes the per-call budget into a blocking pass", async () => {
    const seeded = await setup("uncovered", undefined, 1);
    try {
      const request = event(transcript());
      await seeded.host.sessionHooks.compaction?.(request);

      expect(seeded.calls()).toBe(0);
      expect(request.result).toBeUndefined();
      expect(lastMetric(seeded.dir)).toMatchObject({
        kind: "compaction-checkpoint",
        action: "fail",
        reason: "pass-failed",
      });
      const capped = readMetricRows(seeded.dir).find(
        (row): row is Record<string, unknown> => isRecord(row) && row.kind === "summarizer-capped",
      );
      expect(capped).toMatchObject({
        stage: "blocking",
        source: "budget",
        reason: "call",
        budgetTokens: 1,
      });
    } finally {
      await seeded.cleanup();
    }
  });

  it("leaves the result unset when there is nothing to age", async () => {
    const seeded = await setup("covered", 1_000_000);
    try {
      const request = event(transcript());
      await seeded.host.sessionHooks.compaction?.(request);

      expect(seeded.calls()).toBe(0);
      expect(request.result).toBeUndefined();
      expect(lastMetric(seeded.dir)).toMatchObject({
        action: "skip",
        reason: "nothing-to-age",
      });
    } finally {
      await seeded.cleanup();
    }
  });

  it("masks a key that an older checkpoint holds", async () => {
    const seeded = await setup("covered");
    try {
      const key = `sk-ant-${"Zq7Xw2Lm9Rt4".repeat(2)}`;
      seeded.host.history.unshift({
        id: "msg_compact",
        type: "compaction",
        status: "completed",
        summary: `earlier, ${key}`,
        metadata: {
          lcm: true,
          summaryIds: [seeded.summaryId],
          cutCount: 2,
          checkpoint: "sha256:old",
        },
      });
      const request = event([
        { id: "msg_compact", role: "user", content: [{ type: "text", text: `earlier, ${key}` }] },
        ...transcript(),
      ]);
      await seeded.host.sessionHooks.compaction?.(request);
      expect(request.result?.summary).toMatch(/^earlier, \[REDACTED\]\n\n/);
      expect(request.result?.summary).toContain("the first two entries, summarized");
    } finally {
      await seeded.cleanup();
    }
  });

  it.each([
    ["puts ours behind a summary of the host", { summary: "a host summary" }],
    ["leaves a window of the provider alone", { summary: "", native: { messages: [] } }],
  ])("%s", async (_name, content) => {
    const seeded = await setup("covered");
    try {
      const text = "<conversation-checkpoint>\na host summary\n</conversation-checkpoint>";
      seeded.host.history.unshift({
        id: "msg_host_compact",
        type: "compaction",
        status: "completed",
        ...content,
      });
      const head = { id: "msg_host_compact", role: "user", content: [{ type: "text", text }] };
      const request = event([head, ...transcript()]);
      await seeded.host.sessionHooks.compaction?.(request);

      expect(seeded.calls()).toBe(0);
      if (!("native" in content)) {
        expect(request.result?.summary.startsWith(text)).toBe(true);
        expect(request.result?.summary).toContain("the first two entries, summarized");
      } else {
        expect(request.result).toBeUndefined();
        expect(lastMetric(seeded.dir)).toMatchObject({ action: "skip", reason: "host-checkpoint" });
      }
    } finally {
      await seeded.cleanup();
    }
  });
});

/** A mark in the middle of each long message, where a cut would lose it. */
describe("a summarizer that gives up in the middle of a compaction", () => {
  const marksIn = (text: string): string[] => [...new Set(text.match(/<m\d+>/g) ?? [])];
  const long = Array.from({ length: 24 }, (_, i): SessionMessageInfo => {
    const text = `${"word ".repeat(1_200)} <m${i}> ${"word ".repeat(1_200)}`;
    return i % 2 === 0
      ? { id: `msg_${i}`, type: "user", text }
      : {
          id: `msg_${i}`,
          type: "assistant",
          content: [{ type: "text", text }],
          tokens: { input: 3_000 * i, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        };
  });
  const textOf = ({ content }: SessionMessageInfo): string =>
    (content as Array<{ text: string }>)[0]!.text;
  const request = (sessionID: string): SessionCompactionEvent => ({
    ...event(
      long.map((message) => ({
        id: message.id,
        role: message.type,
        content: [{ type: "text", text: message.text ?? textOf(message) }],
      })),
    ),
    sessionID,
  });
  async function withHost(
    dir: string,
    answer: (text: string) => string,
    run: (host: FakeHost) => Promise<void>,
  ): Promise<void> {
    const host = fakeHost(
      { sidecarDir: dir, contextWindow: 200_000, keepRecentTokens: 3_500, summaryTokens: 1_500 },
      {
        history: [...long],
        generate: {
          text: (...args: unknown[]) =>
            new Promise((resolve) => resolve({ text: answer(JSON.stringify(args)) })),
        },
      },
    );
    const cleanup = await setupOpencodeLossless(host.ctx, host.options);
    try {
      await run(host);
    } finally {
      await cleanup();
    }
  }
  const good = (text: string): string => `ours: ${marksIn(text).join(" ")}`;
  const failingFrom = (nth: number): ((text: string) => string) => {
    let asked = 0;
    return (text) => {
      if ((asked += 1) >= nth) throw new Error("429 too many requests");
      return good(text);
    };
  };
  const nodesOf = (dir: string, id: string) => {
    const store = new LcmStore(join(dir, `${id}.sqlite`), { queryOnly: true });
    try {
      return store.allSummaries().map((node) => ({
        told: marksIn(node.text),
        source: marksIn(
          store
            .messagesByIds(store.coveredMessageIds(node.id))
            .map((row) => row.text)
            .join(" "),
        ),
      }));
    } finally {
      store.close();
    }
  };

  it.each([6, 1])("leaves it to the host when requests fail from the %ith on", async (nth) => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-cuts-"));
    const id = `ses_cuts${nth}`;
    await withHost(dir, failingFrom(nth), async (host) => {
      const compaction = request(id);
      await host.sessionHooks.compaction?.(compaction);
      expect(compaction.result).toBeUndefined();
    });
    const nodes = nodesOf(dir, id);
    expect(nodes.length > 0, "what is paid for is kept").toBe(nth > 1);
    for (const { told, source } of nodes) expect(told).toEqual(source);
  });

  it("hands over a summary that is a little over the budget as it is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-long-"));
    const longer = (text: string): string => `${good(text)} ${"detail ".repeat(900)}`;
    await withHost(dir, longer, async (host) => {
      const compaction = request("ses_long");
      await host.sessionHooks.compaction?.(compaction);
      expect(compaction.result?.summary).toMatch(/(detail ){800}/);
      expect(compaction.result?.summary).not.toContain("lcm:stub");
    });
  });

  it("says once in the server output that a session has cuts, and always in the status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-old-"));
    const id = "ses_old_cuts";
    const store = new LcmStore(join(dir, `${id}.sqlite`));
    // As 0.1.10 has written it, before the engine could refuse a cut.
    const answer = failingFrom(6);
    const { entries } = storedEntries(id, long);
    await runCompaction(
      store,
      { span: entries.map((entry) => ({ ...entry, role: normalizeRole(entry.role) })) },
      async (_prompt, text) => answer(text),
    );
    store.close();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await withHost(dir, good, async (host) => {
        const prompt = { sessionID: id, messageID: "msg_new", prompt: { text: "go on" } };
        for (let turn = 0; turn < 2; turn += 1) {
          host.sessionHooks.prompt?.({ ...prompt, messageID: `msg_new${turn}` });
          await host.sessionHooks.context?.(request(id) as never);
        }
        const said = warn.mock.calls.map(([text]) => String(text));
        const about = said.filter((text) => text.includes("only cut text"));
        expect(about).toHaveLength(1);
        expect(about[0]).toContain("`/lossless-heal --apply`");
        expect(about[0]).toContain(id);
      });
    } finally {
      warn.mockRestore();
    }
  });
});
