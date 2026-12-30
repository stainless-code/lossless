import { resolveModels } from "lossless-core";
import { describe, expect, it } from "vite-plus/test";

import type { GenerateText, ModelInfo, ModelRef, OpencodeContext } from "../src/host.ts";
import { modelKey, opencodeModelHost } from "../src/model-host.ts";
import { fakeHost } from "./support/opencode-fake.ts";

const CURRENT: ModelRef = { providerID: "test", id: "m1", variant: "high" };
const CATALOGUE: readonly ModelInfo[] = [
  { providerID: "test", id: "m1", limit: { context: 200_000, output: 32_000 } },
];

function ctxWith(overrides: Partial<OpencodeContext>): OpencodeContext {
  return { ...fakeHost().ctx, ...overrides };
}

describe("modelKey", () => {
  it("spells the model provider/id without the variant", () => {
    expect(modelKey({ key: "ignored", reasoning: false, model: CURRENT })).toBe("test/m1");
  });
});

describe("opencodeModelHost", () => {
  it("reports the session model as the auto ref", () => {
    const host = opencodeModelHost(ctxWith({}), CURRENT);
    expect(host.session()).toEqual({ key: "test/m1", reasoning: false, model: CURRENT });
  });

  it("resolves a catalogue entry, keeping the running variant on the same model", () => {
    const host = opencodeModelHost(ctxWith({}), CURRENT, CATALOGUE);
    expect(host.find({ provider: "test", id: "m1" })).toEqual({
      key: "test/m1",
      reasoning: false,
      model: CURRENT,
    });
    expect(host.find({ provider: "test", id: "m2" })).toBeUndefined();
  });

  it("keeps two variants of one model apart in a chain", () => {
    const host = opencodeModelHost(ctxWith({}), CURRENT, [
      ...CATALOGUE,
      { providerID: "test", id: "small", limit: { context: 200_000 } },
    ]);
    const chain = (summarizer: string[]) =>
      resolveModels(host, { summarizer }).models.map(({ key, model }) => [key, model.variant]);
    expect(chain(["test/small#low", "test/small#high", "test/small#low"])).toEqual([
      ["test/small#low", "low"],
      ["test/small#high", "high"],
      ["test/m1", "high"],
    ]);
    // The running variant is the session model, which closes every chain.
    expect(chain(["test/m1#low", "test/m1#high"])).toEqual([
      ["test/m1#low", "low"],
      ["test/m1", "high"],
    ]);
  });

  it("takes an empty variant for none", () => {
    const host = opencodeModelHost(ctxWith({}), { providerID: "test", id: "other" }, CATALOGUE);
    expect(host.find({ provider: "test", id: "m1#" })).toEqual({
      key: "test/m1",
      reasoning: false,
      model: { providerID: "test", id: "m1" },
    });
  });

  it("resolves nothing without a catalogue", () => {
    const host = opencodeModelHost(ctxWith({}), CURRENT);
    expect(host.find({ provider: "test", id: "m1" })).toBeUndefined();
  });

  it("forwards the prompt and model, and reports the answer", async () => {
    const calls: unknown[] = [];
    const generate: GenerateText = {
      text: (input) => {
        calls.push(input);
        return Promise.resolve({ text: "the summary" });
      },
    };
    const host = opencodeModelHost(ctxWith({ generate }), CURRENT);
    const answer = await host.complete(host.session()!, { prompt: "summarize", maxTokens: 64 });
    expect(answer).toEqual({
      outcome: "answer",
      text: "the summary",
      stop: "unknown",
      usage: {
        input: 3,
        output: 3,
        cacheRead: 0,
        cacheWrite: 0,
        estimated: true,
        totalTokens: 6,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    expect(calls).toEqual([{ prompt: "summarize", model: CURRENT }]);
    expect(calls[0]).not.toHaveProperty("maxTokens");
  });

  it("maps a throw to a failed answer and keeps usage undefined", async () => {
    const ctx = ctxWith({
      generate: { text: () => Promise.reject(new Error("provider down")) },
    });
    const host = opencodeModelHost(ctx, CURRENT);
    const answer = await host.complete(host.session()!, { prompt: "summarize", maxTokens: 64 });
    expect(answer).toEqual({
      outcome: "failed",
      reason: "provider down",
      capped: false,
      stop: "error",
      usage: undefined,
    });
  });

  it.each([
    ["Timed out waiting for response headers", true],
    ["Timed out waiting for response data", true],
    ["Timed out waiting for the response to complete", true],
    ["Connection timed out", undefined],
    ["429 Too Many Requests", undefined],
    ["connect ECONNREFUSED 127.0.0.1:1", undefined],
  ])("tells a wait in vain from a refusal: %s", async (message, unanswered) => {
    const generate = { text: () => Promise.reject(new Error(message)) };
    const host = opencodeModelHost(ctxWith({ generate }), CURRENT);
    const answer = await host.complete(host.session()!, { prompt: "x", maxTokens: 10 });
    expect(answer).toMatchObject({ outcome: "failed", reason: message });
    expect(answer.outcome === "failed" && answer.unanswered).toBe(unanswered);
  });

  it("fails clearly when the context has no generate.text", async () => {
    const host = opencodeModelHost(ctxWith({}), CURRENT);
    const answer = await host.complete(host.session()!, { prompt: "summarize", maxTokens: 64 });
    expect(answer.outcome).toBe("failed");
    if (answer.outcome !== "failed") return;
    expect(answer.reason).toContain("generate.text");
    expect(answer.usage).toBeUndefined();
  });
});
