import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ingestEntries, LcmStore, metricsPath, type AlignedEntry } from "lossless-core";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import type { GenerateText, ModelDomain, OpencodeContext } from "../src/host.ts";
import { runLosslessPass } from "../src/pass.ts";
import { fakeHost } from "./support/opencode-fake.ts";

const SESSION = "ses_pass";
const MODEL = { providerID: "test", id: "model" } as const;

const LONG_USER = "the northern passage needs a chart. ".repeat(80);
const LONG_ASSISTANT = "the chart shows shoals between the islands. ".repeat(80);

function sidecarPath(): string {
  return join(mkdtempSync(join(tmpdir(), "opencode-lossless-pass-")), "sidecar.sqlite");
}

function seeded(session: string = SESSION): {
  store: LcmStore;
  path: string;
  entries: AlignedEntry[];
} {
  const path = sidecarPath();
  const store = new LcmStore(path);
  ingestEntries(store, [
    {
      entryId: `${session}:prompt:msg_1`,
      role: "user",
      text: LONG_USER,
      timestamp: 1,
    },
    {
      entryId: `${session}:text:msg_2:0`,
      role: "assistant",
      text: LONG_ASSISTANT,
      timestamp: 2,
    },
  ]);
  return {
    store,
    path,
    entries: [
      { entryId: `${session}:prompt:msg_1`, role: "user", text: LONG_USER },
      { entryId: `${session}:text:msg_2:0`, role: "assistant", text: LONG_ASSISTANT },
    ],
  };
}

function ctxWith(generate: GenerateText, model?: ModelDomain): OpencodeContext {
  const fake = fakeHost({ sidecarDir: tempDir() });
  return { ...fake.ctx, generate, ...(model === undefined ? {} : { model }) };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "opencode-lossless-pass-ctx-"));
}

function countRows(path: string, where: string): number {
  const db = new DatabaseSync(path);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM summaries WHERE ${where}`).get() as {
      c: number;
    };
    return Number(row.c);
  } finally {
    db.close();
  }
}

function coreLogMark(): number {
  try {
    return readFileSync(metricsPath(), "utf8").length;
  } catch {
    return 0;
  }
}

function coreRowsForSince(mark: number, session: string): Array<Record<string, unknown>> {
  let raw = "";
  try {
    raw = readFileSync(metricsPath(), "utf8").slice(mark).trim();
  } catch {
    return [];
  }
  if (raw.length === 0) return [];
  return raw
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.session === session);
}

describe("runLosslessPass", () => {
  it("stores a leaf summary and reports the model answer", async () => {
    const { store, path, entries } = seeded();
    try {
      const ctx = ctxWith({ text: () => Promise.resolve({ text: "a terse summary" }) });
      const outcome = await runLosslessPass(
        { store: () => store, ctx, model: MODEL },
        SESSION,
        entries,
        { targetTokens: 200, summarizer: { summarizer: "auto" } },
      );
      expect(outcome.kind).toBe("stored");
      if (outcome.kind !== "stored") return;
      expect(outcome.leafSummaryIds).toHaveLength(1);
      expect(outcome.condensedSummaryIds).toHaveLength(0);
      expect(outcome.summaryText).toContain("a terse summary");
      expect(store.stats().summaries).toBe(1);
      expect(countRows(path, "status = 'committed'")).toBe(1);
      expect(countRows(path, "status = 'pending'")).toBe(0);
    } finally {
      store.close();
    }
  });

  it("routes every pass row through deps.record and never the core log", async () => {
    const session = "ses_pass_sink";
    const { store, entries } = seeded(session);
    try {
      const rows: Array<Record<string, unknown>> = [];
      const mark = coreLogMark();
      const outcome = await runLosslessPass(
        {
          store: () => store,
          ctx: ctxWith({ text: () => Promise.resolve({ text: "a terse summary" }) }),
          model: MODEL,
          record: (row) => rows.push(row),
        },
        session,
        entries,
        { targetTokens: 200, stage: "direct" },
      );
      expect(outcome.kind).toBe("stored");
      for (const kind of ["summary-stored", "summarizer-usage", "compaction-complete", "pass"]) {
        expect(rows.some((row) => row.kind === kind)).toBe(true);
      }
      expect(rows.every((row) => row.session === session)).toBe(true);
      expect(coreRowsForSince(mark, session)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("labels completer and engine rows with the direct stage", async () => {
    const session = "ses_pass_direct";
    const { store, entries } = seeded(session);
    try {
      const rows: Array<Record<string, unknown>> = [];
      const outcome = await runLosslessPass(
        {
          store: () => store,
          ctx: ctxWith({ text: () => Promise.resolve({ text: "x".repeat(2000) }) }),
          model: MODEL,
          record: (row) => rows.push(row),
        },
        session,
        entries,
        { targetTokens: 10, stage: "direct" },
      );
      expect(outcome.kind).toBe("stored");
      const usage = rows.filter((row) => row.kind === "summarizer-usage");
      expect(usage.length).toBeGreaterThan(0);
      expect(usage.map((row) => row.stage)).toEqual(usage.map(() => "direct"));
      expect(usage.every((row) => row.estimated === true)).toBe(true);
      const truncated = rows.filter((row) => row.kind === "summary-final-truncated");
      expect(truncated).toHaveLength(1);
      expect(truncated[0]?.stage).toBe("direct");
      expect(rows.filter((row) => row.stage === "blocking")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("passes the per-call budget into the completer and records the cap", async () => {
    const session = "ses_pass_budget";
    const { store, entries } = seeded(session);
    try {
      const rows: Array<Record<string, unknown>> = [];
      await expect(
        runLosslessPass(
          {
            store: () => store,
            ctx: ctxWith({ text: () => Promise.resolve({ text: "unused" }) }),
            model: MODEL,
            record: (row) => rows.push(row),
          },
          session,
          entries,
          {
            targetTokens: 200,
            stage: "direct",
            summarizer: { summarizerTokensPerCall: 1 },
          },
        ),
      ).rejects.toThrow(/summarizer did not answer/);
      expect(rows.find((row) => row.kind === "summarizer-capped")).toMatchObject({
        session,
        stage: "direct",
        source: "budget",
        reason: "call",
        budgetTokens: 1,
      });
      expect(rows.filter((row) => row.kind === "summarizer-usage")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("abandons the run when the model fails and stores nothing", async () => {
    const { store, path, entries } = seeded();
    try {
      const rows: Array<Record<string, unknown>> = [];
      const ctx = ctxWith({
        text: () => Promise.reject(new Error("provider down")),
      });
      await expect(
        runLosslessPass(
          { store: () => store, ctx, model: MODEL, record: (row) => rows.push(row) },
          SESSION,
          entries,
          { targetTokens: 200 },
        ),
      ).rejects.toThrow(/summarizer did not answer/);
      expect(countRows(path, "status = 'pending'")).toBe(0);
      expect(countRows(path, "status = 'committed'")).toBe(0);
      expect(store.stats().summaries).toBe(0);
      expect(rows.find((row) => row.kind === "compaction-abandoned")).toMatchObject({
        session: SESSION,
        stage: "blocking",
        dropped: 1,
      });
    } finally {
      store.close();
    }
  });

  it("has nothing to do when the store holds the whole span, and says so", async () => {
    const session = "ses_pass_again";
    const { store, entries } = seeded(session);
    try {
      const text = vi.fn(() => Promise.resolve({ text: "a terse summary" }));
      const deps = { store: () => store, ctx: ctxWith({ text }), model: MODEL };
      const pass = () =>
        runLosslessPass(deps, session, entries, { summarizer: { summarizer: "auto" } });
      const first = await pass();
      expect(await pass()).toMatchObject({ ...first, leafSummaryIds: [], ingested: 0 });
      expect(text).toHaveBeenCalledTimes(1);

      const before = store.allSummaries();
      text.mockRejectedValue(new Error("provider down"));
      const smaller = { targetTokens: 1, summarizer: { summarizer: "auto" } };
      await expect(runLosslessPass(deps, session, entries, smaller)).rejects.toThrow(
        /did not answer/,
      );
      expect(store.allSummaries()).toEqual(before);
    } finally {
      store.close();
    }
  });

  it("forwards mechanicalTools so a listed tool skips the model", async () => {
    const session = "ses_pass_mechanical";
    const path = sidecarPath();
    const store = new LcmStore(path);
    try {
      const prose = `decide the plan ${"x".repeat(400)}`;
      const entries: AlignedEntry[] = [
        { entryId: `${session}:prompt:msg_1`, role: "user", text: prose },
        {
          entryId: `${session}:tool:msg_2:call_1`,
          role: "toolResult",
          text: `tool noisy-read {"path":"/a"}\n${"z".repeat(3000)}`,
        },
      ];
      const prompts: string[] = [];
      const ctx = ctxWith({
        text: async (input: { prompt: string }) => {
          prompts.push(input.prompt);
          return { text: "prose summary" };
        },
      });
      const outcome = await runLosslessPass(
        { store: () => store, ctx, model: MODEL },
        session,
        entries,
        { targetTokens: 1500, summarizer: { mechanicalTools: ["noisy-read"] } },
      );
      expect(outcome.kind).toBe("stored");
      if (outcome.kind !== "stored") return;
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("decide the plan");
      expect(prompts[0]).not.toContain("noisy-read");
      const leaves = outcome.leafSummaryIds.map((id) => store.getSummary(id)!);
      expect(leaves).toHaveLength(2);
      expect(leaves.map((leaf) => leaf.quality).sort()).toEqual(["clean", "mechanical"]);
    } finally {
      store.close();
    }
  });

  it("commits a mechanical-only span without a model answer", async () => {
    const session = "ses_pass_mechanical_only";
    const path = sidecarPath();
    const store = new LcmStore(path);
    try {
      const entries: AlignedEntry[] = [
        {
          entryId: `${session}:tool:msg_1:call_1`,
          role: "toolResult",
          text: `tool noisy-read {"path":"/a"}\n${"z".repeat(2000)}`,
        },
        {
          entryId: `${session}:tool:msg_2:call_2`,
          role: "toolResult",
          text: `tool noisy-read {"path":"/b"}\n${"z".repeat(2000)}`,
        },
      ];
      const ctx = ctxWith({
        text: () => Promise.reject(new Error("model must not be called")),
      });
      const outcome = await runLosslessPass(
        { store: () => store, ctx, model: MODEL },
        session,
        entries,
        { targetTokens: 1500, summarizer: { mechanicalTools: ["noisy-read"] } },
      );
      expect(outcome.kind).toBe("stored");
      if (outcome.kind !== "stored") return;
      expect(outcome.leafSummaryIds.length).toBeGreaterThan(0);
      expect(outcome.mechanicalLeaves).toBe(outcome.leafSummaryIds.length);
      expect(outcome.mechanicalCondensed ?? 0).toBe(outcome.condensedSummaryIds.length);
      for (const id of outcome.leafSummaryIds) {
        expect(store.getSummary(id)?.quality).toBe("mechanical");
      }
      expect(countRows(path, "status = 'committed'")).toBeGreaterThan(0);
      expect(countRows(path, "status = 'pending'")).toBe(0);
    } finally {
      store.close();
    }
  });

  it("still throws when a prose span fails with mechanicalTools configured", async () => {
    const session = "ses_pass_mechanical_prose_fail";
    const { store, path, entries } = seeded(session);
    try {
      const ctx = ctxWith({ text: () => Promise.reject(new Error("provider down")) });
      await expect(
        runLosslessPass({ store: () => store, ctx, model: MODEL }, session, entries, {
          targetTokens: 200,
          summarizer: { mechanicalTools: ["noisy-read"] },
        }),
      ).rejects.toThrow(/summarizer did not answer/);
      expect(countRows(path, "status = 'committed'")).toBe(0);
      expect(countRows(path, "status = 'pending'")).toBe(0);
    } finally {
      store.close();
    }
  });

  it("returns a no-entries outcome without opening a run", async () => {
    const { store } = seeded();
    try {
      const outcome = await runLosslessPass(
        {
          store: () => store,
          ctx: ctxWith({ text: () => Promise.resolve({ text: "unused" }) }),
          model: MODEL,
        },
        SESSION,
        [],
        {},
      );
      expect(outcome).toEqual({ kind: "nothing", reason: "no-entries", ingested: 0 });
    } finally {
      store.close();
    }
  });
});

describe("a pass while another one of the session is running", () => {
  /** A model that answers when it is told to. */
  function heldModel() {
    const waiting: Array<() => void> = [];
    const prompts: string[] = [];
    const text = async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      await new Promise<void>((resolve) => waiting.push(resolve));
      return { text: "a summary" };
    };
    return { ctx: ctxWith({ text }), prompts, answer: () => waiting.shift()?.() };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const started = (model: { prompts: readonly string[] }) =>
    vi.waitFor(() => expect(model.prompts.length).toBeGreaterThan(0), 5_000);
  /** Let the model answer until these passes are done. */
  async function finish<T>(model: { answer: () => void }, ...passes: Array<Promise<T>>) {
    let isDone = false;
    const all = Promise.all(passes).finally(() => (isDone = true));
    const until = Date.now() + 8_000;
    while (!isDone && Date.now() < until) {
      model.answer();
      await settle();
    }
    expect(isDone).toBe(true);
    return all;
  }

  let sessions = 0;
  function twoPasses() {
    // What the summarizer has gone through in another test counts for its session.
    const session = `ses_two_${++sessions}`;
    const { store, path, entries } = seeded(session);
    const model = heldModel();
    const rows: Array<Record<string, unknown>> = [];
    const deps = {
      store: () => store,
      ctx: model.ctx,
      model: MODEL,
      record: (row: Record<string, unknown>) => void rows.push(row),
    };
    const pass = (stage: "async" | "blocking" | "direct") =>
      runLosslessPass(deps, session, entries, {
        stage,
      });
    return { store, path, model, rows, pass, entries };
  }

  it.each(["blocking", "direct"] as const)(
    "waits for it, and asks the model nothing twice: %s",
    async (stage) => {
      const { store, path, model, rows, pass } = twoPasses();
      const first = pass("async");
      await started(model);
      const second = pass(stage);
      await settle();
      const asked = model.prompts.length;
      expect(new Set(model.prompts).size).toBe(asked);
      const [one, two] = await finish(model, first, second);
      expect(one).toMatchObject({ kind: "stored" });
      expect(two).toMatchObject({ leafSummaryIds: [], condensedSummaryIds: [] });
      expect(new Set(model.prompts).size).toBe(model.prompts.length);
      expect(rows).toContainEqual(
        expect.objectContaining({ kind: "compaction-awaited", timedOut: false }),
      );
      expect(countRows(path, "status = 'pending'")).toBe(0);
      store.close();
    },
  );

  it("waits also when both begin at once", async () => {
    const { store, model, pass } = twoPasses();
    const both = [pass("blocking"), pass("direct")];
    await finish(model, ...both);
    expect(new Set(model.prompts).size).toBe(model.prompts.length);
    store.close();
  });

  it("does not start in the background", async () => {
    const { store, model, pass } = twoPasses();
    const first = pass("blocking");
    await started(model);
    const asked = model.prompts.length;
    expect(await pass("async")).toMatchObject({ kind: "nothing", reason: "pass-running" });
    expect(model.prompts).toHaveLength(asked);
    await finish(model, first);
    store.close();
  });

  /** A clock that only this moves. Timers run on, so a slow machine changes nothing. */
  function clock() {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    return { pass: (ms: number) => vi.setSystemTime(Date.now() + ms) };
  }
  async function until(check: () => boolean) {
    for (let i = 0; !check() && i < 2_000; i++) await new Promise((r) => setTimeout(r, 5));
    expect(check()).toBe(true);
  }

  it("waits longer than that for one that stores something from time to time", async () => {
    const time = clock();
    const { store, path, model, rows, pass, entries } = twoPasses();
    const more = Array.from({ length: 6 }, (_, i) => ({
      entryId: `${entries[0]!.entryId}_${i}`,
      role: "user" as const,
      text: `part ${i} ${"of a long message. ".repeat(700)}`,
      timestamp: 3 + i,
    }));
    ingestEntries(store, more);
    entries.push(...more);
    const first = pass("async");
    await until(() => model.prompts.length > 0);
    const second = pass("blocking");
    let isDone = false;
    const both = Promise.all([first, second]).finally(() => (isDone = true));
    while (!isDone) {
      const stored = countRows(path, "1 = 1");
      time.pass(20_000);
      // The second one looks, and finds that the first one got on 20 s ago.
      await settle();
      model.answer();
      await until(() => isDone || countRows(path, "1 = 1") > stored);
    }
    await both;
    const awaited = rows.find((row) => row.kind === "compaction-awaited");
    expect(awaited).toMatchObject({ timedOut: false });
    expect(Number(awaited?.elapsedMs)).toBeGreaterThan(30_000);
    expect(new Set(model.prompts).size).toBe(model.prompts.length);
    store.close();
  });

  it("starts in the background again when the running one gets nowhere", async () => {
    const time = clock();
    const { store, model, pass } = twoPasses();
    const first = pass("blocking");
    await until(() => model.prompts.length > 0);
    const asked = model.prompts.length;
    // Nobody has looked at the first one meanwhile. Its own beginning counts.
    time.pass(31_000);
    const second = pass("async");
    await until(() => model.prompts.length > asked);
    vi.useRealTimers();
    await finish(model, first, second);
    store.close();
  });

  it("ends quietly when the plugin is reloaded and closes the store, waiting or not", async () => {
    const { store, model, rows, pass } = twoPasses();
    const first = pass("async");
    await started(model);
    const second = pass("blocking");
    await settle();
    store.close();
    const closed = { kind: "nothing", reason: "store-closed" };
    // The first one still waits for its answer, which nobody has given yet.
    expect(await second).toMatchObject(closed);
    expect(await finish(model, first)).toMatchObject([closed]);
    expect(rows.filter((row) => row.kind === "pass").map((row) => row.outcome)).toEqual([
      "nothing",
      "nothing",
    ]);
  });

  it("still tells an error of a store that is open", async () => {
    const { store, model, rows, pass } = twoPasses();
    const first = pass("async");
    const told = expect(first).rejects.toThrow("no such table");
    await started(model);
    vi.spyOn(store, "uncoveredMessagesInSpan").mockImplementation(() => {
      throw new Error("no such table: messages");
    });
    for (let i = 0; i < model.prompts.length; i++) model.answer();
    await told;
    expect(rows.at(-1)).toMatchObject({ outcome: "failed" });
    store.close();
  });

  it("does not wait for an hour when the clock was set back by one", async () => {
    const { store, path, model, pass } = twoPasses();
    store.openRun({ session: "s" });
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE runs SET started_at = ?").run(Date.now() + 3_600_000);
    raw.close();
    await finish(model, pass("blocking"));
    expect(model.prompts.length).toBeGreaterThan(0);
    store.close();
  });

  it("sees the one that gets on beside another from before the clock was set back", async () => {
    const { store, path, model, pass } = twoPasses();
    const { token } = store.openRun({ session: "s" });
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE runs SET started_at = ?").run(Date.now() + 3_600_000);
    raw.close();
    const first = pass("blocking");
    await started(model);
    expect(await pass("async")).toMatchObject({ reason: "pass-running" });
    await finish(model, first);
    store.abandonRun(token);
    store.close();
  });

  it("goes on by itself when the other one gets nowhere", async () => {
    const time = clock();
    const { store, model, rows, pass } = twoPasses();
    const first = pass("async");
    await until(() => model.prompts.length > 0);
    const asked = model.prompts.length;
    const looks = vi.spyOn(store, "runsGotOnAt");
    const second = pass("blocking");
    // It has looked twice, so it waits.
    await until(() => looks.mock.calls.length > 1);
    expect(model.prompts).toHaveLength(asked);
    time.pass(31_000);
    await until(() => model.prompts.length > asked);
    expect(rows).toContainEqual(
      expect.objectContaining({ kind: "compaction-awaited", timedOut: true }),
    );
    vi.useRealTimers();
    await finish(model, first, second);
    store.close();
  });
});
