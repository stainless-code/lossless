import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";

import { LcmStore, ingestEntries, resetSummarizerState } from "lossless-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ModelRef } from "../src/host.ts";
import { setupOpencodeLossless } from "../src/plugin.ts";
import { fakeHost, tick } from "./support/opencode-fake.ts";

const SESSION = "ses_options";
const SESSION_MODEL: ModelRef = { providerID: "test", id: "large" };
const BASE = { keepRecentTokens: 200, summaryTokens: 200 };

/** Plays a chat in a 10,000-token window, about 500 tokens per turn. */
async function chat(options: Record<string, unknown>, turns = 20) {
  const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-options-"));
  const asked: Array<ModelRef | undefined> = [];
  const catalogue = ["large", "small"].map((id) => ({
    providerID: "test",
    id,
    limit: { context: 10_000 },
    variants: [{ id: "low" }],
  }));
  let ready = false;
  const host = fakeHost(
    { ...BASE, sidecarDir: dir, ...options },
    {
      generate: {
        text: ({ model }) => {
          asked.push(model);
          return Promise.resolve({ text: "a summary" });
        },
      },
      // The real host lists a configured provider only once a session runs.
      model: { list: () => Promise.resolve({ data: ready ? catalogue : [] }) },
    },
  );
  const cleanup = await setupOpencodeLossless(host.ctx, host.options);
  ready = true;
  const sent: unknown[][] = [];
  try {
    for (let turn = 0; turn < turns; turn++) {
      const prompt = { text: `question ${turn} ${"x".repeat(1_900)}` };
      host.sessionHooks.prompt?.({ sessionID: SESSION, messageID: `u${turn}`, prompt });
      host.history.push({ id: `u${turn}`, type: "user", text: prompt.text });
      // Twice: the summaries a request starts are there for the next one.
      for (let step = 0; step < 2; step++) {
        const event = {
          sessionID: SESSION,
          model: SESSION_MODEL,
          system: [],
          messages: host.history.map((message) => ({
            id: message.id,
            role: message.type,
            content: [{ type: "text", text: message.text ?? "ok" }],
          })) as unknown[],
          options: {},
          agent: "build",
          tools: {},
        };
        await host.sessionHooks.context?.(event);
        for (let i = 0; i < 3; i++) await tick();
        sent.push(event.messages);
      }
      host.history.push({
        id: `a${turn}`,
        type: "assistant",
        content: [{ type: "text", text: "ok" }],
      });
      // The host announces each answer when it is done.
      host.events.push({
        type: "session.text.ended",
        data: { sessionID: SESSION, assistantMessageID: `a${turn}`, ordinal: 0, text: "ok" },
      });
      await tick();
    }
  } finally {
    await cleanup();
  }
  const rows = readFileSync(join(dir, "metrics.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { action?: string; occupancy?: number });
  const swaps = rows.filter((row) => row.action === "swap").map((row) => row.occupancy ?? 0);
  return { asked, swaps, sent };
}

let warnings: string[];
beforeEach(() => {
  resetSummarizerState();
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((text: string) => void warnings.push(text));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("summarizer option", () => {
  it("asks the model it names", async () => {
    const { asked } = await chat({ summarizer: "test/small" });
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked.map((model) => model?.id))).toEqual(new Set(["small"]));
    expect(warnings).toEqual([]);
  });

  it("passes on the variant after #", async () => {
    const { asked } = await chat({ summarizer: ["test/small#low"] });
    expect(asked[0]).toEqual({ providerID: "test", id: "small", variant: "low" });
  });

  it("says once that a variant does not exist, and uses the session model", async () => {
    const { asked } = await chat({ summarizer: "test/small#nope" });
    expect(new Set(asked.map((model) => model?.id))).toEqual(new Set(["large"]));
    expect(warnings).toEqual([
      "LCM: summarizer model not found: test/small#nope; using test/large",
    ]);
  });

  it("takes the default variant, which no model lists", async () => {
    const { asked } = await chat({ summarizer: "test/small#default" });
    expect(asked[0]).toEqual({ providerID: "test", id: "small", variant: "default" });
    expect(warnings).toEqual([]);
  });

  it("asks the session model by default", async () => {
    const { asked } = await chat({});
    expect(new Set(asked.map((model) => model?.id))).toEqual(new Set(["large"]));
  });

  it("says once that a model does not exist, and uses the session model", async () => {
    const { asked } = await chat({ summarizer: "test/none" });
    expect(new Set(asked.map((model) => model?.id))).toEqual(new Set(["large"]));
    expect(warnings).toEqual(["LCM: summarizer model not found: test/none; using test/large"]);
  });
});

describe("summarizer option in a repair", () => {
  it("asks the model it names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lossless-options-"));
    const store = new LcmStore(join(dir, `${SESSION}.sqlite`));
    ingestEntries(store, [
      { entryId: "u0", role: "user", text: "words to repair ".repeat(200), timestamp: 1 },
    ]);
    store.insertSummary({
      kind: "leaf",
      text: "[lcm:truncated]\nwords",
      tokens: 5,
      depth: 0,
      quality: "mechanical",
      firstEntryId: "u0",
      lastEntryId: "u0",
      messageIds: store.allMessages().map((message) => message.id),
    });
    store.close();
    const asked: Array<ModelRef | undefined> = [];
    const host = fakeHost(
      { sidecarDir: dir, summarizer: "test/small" },
      {
        history: [{ id: "a0", type: "assistant", model: SESSION_MODEL }],
        generate: {
          text: ({ model }) => {
            asked.push(model);
            return Promise.resolve({ text: "a repaired summary" });
          },
        },
        model: {
          list: () =>
            Promise.resolve({
              data: [{ providerID: "test", id: "small", limit: { context: 10_000 } }],
            }),
        },
      },
    );
    const cleanup = await setupOpencodeLossless(host.ctx, host.options);
    const heal = host.commands.find((command) => command.name === "lossless-heal");
    await heal?.execute({ sessionID: SESSION, prompt: { text: "--apply" } } as never);
    await cleanup();
    expect(asked).toEqual([{ providerID: "test", id: "small" }]);
    expect(warnings).toEqual([]);
  });
});

describe("threshold options", () => {
  for (const [options, from, to] of [
    [{}, 0.7, 0.8],
    [{ swapAtRatio: 0.4 }, 0.4, 0.5],
    [{ smartZone: 3_000 }, 0.3, 0.4],
    [{ zones: { "test/large": { swapAtTokens: 2_000 } } }, 0.2, 0.3],
    [{ zones: { "test/small": { swapAtTokens: 2_000 } } }, 0.7, 0.8],
  ] as const) {
    it(`${JSON.stringify(options)} replaces at ${from}`, async () => {
      const { swaps } = await chat(options);
      expect(swaps[0]).toBeGreaterThanOrEqual(from);
      expect(swaps[0]).toBeLessThan(to);
      expect(warnings).toEqual([]);
    });
  }

  it("recutAtRatio moves the second replacement", async () => {
    const { swaps } = await chat({ swapAtRatio: 0.3, recutAtRatio: 0.5 });
    expect(swaps[1]).toBeGreaterThanOrEqual(0.5);
    expect(swaps[1]).toBeLessThan(0.6);
  });

  it("keepRecentTokens decides how much stays", async () => {
    const kept = async (keepRecentTokens: number) => {
      const { sent } = await chat({ keepRecentTokens, swapAtRatio: 0.5 });
      return sent.find((messages) => JSON.stringify(messages[0]).includes("[LCM"))?.length ?? 0;
    };
    expect(await kept(3_000)).toBeGreaterThan(await kept(500));
  });
});

describe("options without an effect", () => {
  it("are named once at the start and in /lossless-status", async () => {
    const host = fakeHost({
      sidecarDir: mkdtempSync(join(tmpdir(), "opencode-lossless-options-")),
      swapAtTokens: 90_000,
      swapAtRatio: 70,
      assembly: "yes",
      summarizer: ["test/small", 7],
      zones: { "test/large": { swapAtRatio: 3, smartzone: 5, smartZone: 9_000 } },
      keepRecentTokens: 1_000,
    });
    const cleanup = await setupOpencodeLossless(host.ctx, host.options);
    const status = host.commands.find((command) => command.name === "lossless-status");
    await status?.execute({ sessionID: SESSION, prompt: { text: "" } } as never);
    await cleanup();
    expect(JSON.stringify(host.prompts)).toContain("swapAtTokens is not an option");
    expect(warnings).toEqual([
      "LCM options: swapAtTokens is not an option of this plugin and has no effect",
      "LCM options: swapAtRatio has an unusable value (70) and has no effect",
      'LCM options: assembly has an unusable value ("yes") and has no effect',
      "LCM options: summarizer has an unusable value (7) and has no effect",
      'LCM options: zones["test/large"].swapAtRatio has an unusable value (3) and has no effect',
      'LCM options: zones["test/large"].smartzone is not an option of this plugin and has no effect',
    ]);
  });

  const cases: Array<[Record<string, unknown>, string[]]> = [
    [{ swapAtRatio: [] }, ["swapAtRatio has an unusable value ([])"]],
    [{ enabled: ["yes"] }, ['enabled has an unusable value (["yes"])']],
    [{ zones: ["foo"] }, ['zones has an unusable value (["foo"])']],
    [{ zones: { "test/large": ["foo"] } }, ['zones["test/large"] has an unusable value (["foo"])']],
    [{ summarizer: [] }, ["summarizer has an unusable value ([])"]],
    [{ summarizer: "" }, ['summarizer has an unusable value ("")']],
    [{ summarizer: [""] }, ['summarizer has an unusable value ("")']],
    [{ summarizer: ["   "] }, ['summarizer has an unusable value ("   ")']],
    [{ summarizer: { id: "x" } }, ['summarizer has an unusable value ({"id":"x"})']],
    [{ mechanicalTools: ["bash", ""] }, ['mechanicalTools has an unusable value ("")']],
    [{ mechanicalTools: 7 }, ["mechanicalTools has an unusable value (7)"]],
    [{ sidecarDir: " " }, ['sidecarDir has an unusable value (" ")']],
    [{ smartZone: null }, ["smartZone has an unusable value (null)"]],
    [{ swapAtRatio: undefined, summarizer: undefined, zones: undefined }, []],
    [{ zones: { "test/large": { smartZone: undefined, swapAtTokens: 9 } } }, []],
    [{ mechanicalTools: [], summarizer: "auto" }, []],
    [{ mechanicalTools: "bash", summarizer: ["test/small", "auto"] }, []],
  ];
  for (const [options, expected] of cases) {
    it(`${inspect(options)} names ${expected.length}`, async () => {
      vi.stubEnv("XDG_DATA_HOME", mkdtempSync(join(tmpdir(), "opencode-lossless-options-")));
      const sidecarDir = mkdtempSync(join(tmpdir(), "opencode-lossless-options-"));
      const host = fakeHost({ sidecarDir, ...options });
      await (
        await setupOpencodeLossless(host.ctx, host.options)
      )();
      expect(warnings).toEqual(expected.map((text) => `LCM options: ${text} and has no effect`));
    });
  }
});
