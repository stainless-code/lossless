// A model that never answers: the host waits minutes for each call, so how often it is
// asked decides how long a turn stands still.
import assert from "node:assert/strict";

import { beforeEach, test } from "vite-plus/test";

import type { ModelAnswer, ModelHost } from "../src/host.ts";
import { makeLlm, resetSummarizerState, SummarizerFailure } from "../src/llm.ts";

const NOTHING: ModelAnswer = {
  outcome: "failed",
  reason: "Timed out waiting for response headers",
  capped: false,
  unanswered: true,
  stop: "error",
  usage: undefined,
};
const refused = (reason: string): ModelAnswer => ({ ...NOTHING, reason, unanswered: false });
const summary: ModelAnswer = { outcome: "answer", text: "summary", stop: "stop", usage: undefined };
const soon = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

const PARTS = ["a", "b", "c", "d"].map((part) => `a/one part-${part}`);

type Reply = (part: string, nth: number) => ModelAnswer | Promise<ModelAnswer>;

/** The models by name, in the order of the list, and what each one replies to a part. */
function pass(models: Record<string, Reply>) {
  const asked: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const refOf = (key: string) => ({ key, reasoning: false, model: key });
  const keys = Object.keys(models);
  const host: ModelHost<string> = {
    notices: { kind: "none" },
    session: () => refOf(keys[0]!),
    find: ({ provider, id }) => refOf(`${provider}/${id}`),
    complete: async (model, request) => {
      const part = /part-\w+/.exec(request.prompt)![0];
      const call = `${model.key} ${part}`;
      asked.push(call);
      const nth = asked.filter((one) => one === call).length;
      await soon();
      return models[model.key]!(part, nth);
    },
  };
  const llm = makeLlm(
    host,
    { summarizer: keys },
    {
      session: "s",
      span: { firstEntryId: "e0", lastEntryId: "e9" },
      sink: (row) => void rows.push({ ...row }),
    },
  )!;
  const ask = (...parts: string[]) =>
    Promise.all(
      parts.map((part) =>
        llm("sys", `part-${part}`, 100).catch((error: unknown) => {
          assert.ok(error instanceof SummarizerFailure, String(error));
          return error.category;
        }),
      ),
    );
  const capped = () => rows.filter((row) => row.kind === "summarizer-capped");
  return { asked, ask, capped };
}

beforeEach(() => resetSummarizerState());

test("no answer: a model that answered nothing is asked once, and the pass is over", async () => {
  const { asked, ask, capped } = pass({ "a/one": () => NOTHING });
  assert.deepEqual(await ask("a"), ["no-answer"]);
  assert.deepEqual(await ask("a", "b", "c"), ["capped", "capped", "capped"]);
  assert.deepEqual(asked, ["a/one part-a"]);
  assert.deepEqual(
    capped().map((row) => row.category),
    ["no-answer"],
  );
});

test("no answer: calls side by side are followed by a lone one, and by nothing more", async () => {
  const { asked, ask, capped } = pass({ "a/one": () => NOTHING });
  await ask("a", "b", "c", "d");
  await ask("a", "e");
  assert.deepEqual(asked.slice(0, 4), PARTS.slice(0, 4));
  assert.deepEqual(asked.slice(4), ["a/one part-a"], "the second wait is the last one");
  assert.deepEqual(
    capped().map((row) => row.category),
    ["no-answer"],
  );
});

test("no answer: a model that is still loading loses nothing", async () => {
  // Nothing is answered while it loads, so all calls side by side wait in vain.
  let isLoaded = false;
  const { asked, ask, capped } = pass({
    "a/one": async () => {
      if (isLoaded) return summary;
      await soon(20);
      isLoaded = true;
      return NOTHING;
    },
    "b/two": () => summary,
  });
  assert.deepEqual(await ask("a", "b", "c", "d"), ["summary", "summary", "summary", "summary"]);
  assert.deepEqual(asked, [...PARTS.slice(0, 4), ...PARTS.slice(0, 4)], "and by the same model");
  assert.equal(capped().length, 0);
});

test("no answer: when others were answered, the missing one is asked once more", async () => {
  const { asked, ask, capped } = pass({
    "a/one": (part) => (part === "part-b" ? NOTHING : summary),
  });
  assert.deepEqual(await ask("a", "b", "c"), ["summary", "no-answer", "summary"]);
  // The next step of the ladder brings the same part again.
  assert.deepEqual(await ask("b", "d"), ["capped", "summary"]);
  assert.equal(asked.filter((call) => call.endsWith("part-b")).length, 2);
  assert.equal(capped().length, 0);
});

test("no answer: the second time can bring it, also for a call that ran alone", async () => {
  const { asked, ask } = pass({
    "a/one": (part, nth) => (part === "part-b" && nth === 1 ? NOTHING : summary),
  });
  assert.deepEqual(await ask("a"), ["summary"]);
  assert.deepEqual(await ask("b"), ["summary"]);
  assert.deepEqual(asked, ["a/one part-a", "a/one part-b", "a/one part-b"]);
});

test("no answer: a slow model that takes one call at a time loses nothing", async () => {
  // The others wait behind the first call until the host gives up, and then it answers.
  let isBusy = false;
  const { ask, capped } = pass({
    "a/one": async () => {
      if (isBusy) return NOTHING;
      isBusy = true;
      await soon(30);
      isBusy = false;
      return summary;
    },
  });
  assert.deepEqual(await ask("a", "b", "c", "d"), ["summary", "summary", "summary", "summary"]);
  assert.equal(capped().length, 0);
});

test("no answer: a refusal beside a call that is still running does not end the pass", async () => {
  // `a` waits in vain, then `b` is refused, and only then `c` is answered.
  const open = new Map<string, (answer: ModelAnswer) => void>();
  const { asked, ask, capped } = pass({
    "a/one": (part, nth) =>
      nth > 1
        ? summary
        : new Promise<ModelAnswer>((resolve) => {
            open.set(part, resolve);
          }),
  });
  const all = ask("a", "b", "c");
  while (open.size < 3) await soon();
  for (const [part, answer] of [
    ["part-a", NOTHING],
    ["part-b", refused("401 unauthorized")],
    ["part-c", summary],
  ] as const) {
    open.get(part)!(answer);
    await soon(20);
  }
  assert.deepEqual(await all, ["summary", "auth", "summary"]);
  assert.equal(asked.filter((call) => call.endsWith("part-a")).length, 2);
  assert.equal(capped().length, 0);
});

test("no answer: a silent model stays out when the next one fails beside other calls", async () => {
  const { asked, ask } = pass({
    "a/one": () => NOTHING,
    "b/two": (part) => (part === "part-c" ? refused("401 unauthorized") : summary),
  });
  assert.deepEqual(await ask("a"), ["summary"]);
  assert.deepEqual(await ask("b", "c", "d"), ["summary", "auth", "summary"]);
  assert.deepEqual(
    asked.filter((call) => call.startsWith("a/one")),
    ["a/one part-a"],
  );
});

test("no answer: the next summarizer of the list gets its turn, and keeps it", async () => {
  const { asked, ask, capped } = pass({ "a/one": () => NOTHING, "b/two": () => summary });
  assert.deepEqual(await ask("a", "b"), ["summary", "summary"]);
  assert.deepEqual(await ask("c", "d"), ["summary", "summary"]);
  assert.deepEqual(
    asked.filter((call) => call.startsWith("a/one")),
    ["a/one part-a", "a/one part-b", "a/one part-a"],
    "side by side, and once alone",
  );
  assert.equal(capped().length, 0);
});

test("no answer: a silent list, asked side by side, waits once more for each model", async () => {
  const { asked, ask } = pass({ "a/one": () => NOTHING, "b/two": () => NOTHING });
  await ask("a", "b");
  await ask("c");
  assert.deepEqual(asked, ["a/one part-a", "a/one part-b", "a/one part-a", "b/two part-a"]);
});

test("no answer: a list of silent models ends the pass after one wait for each", async () => {
  const { asked, ask, capped } = pass({ "a/one": () => NOTHING, "b/two": () => NOTHING });
  await ask("a");
  await ask("a", "b");
  assert.deepEqual(asked, ["a/one part-a", "b/two part-a"]);
  assert.equal(capped().length, 1);
});

for (const [reason, walks, calls] of [
  ["429 too many requests", 3, 3],
  ["401 unauthorized", 3, 3],
  ["connect ECONNREFUSED 127.0.0.1:1", 3, 6],
  ["503 service unavailable", 3, 6],
  ["connection timed out", 3, 6],
] as const) {
  test(`no answer: a quick refusal keeps its tries: ${reason}`, async () => {
    const { asked, ask } = pass({ "a/one": () => refused(reason) });
    for (let i = 0; i < walks + 2; i++) await ask("a");
    assert.equal(asked.length, calls);
  });
}
