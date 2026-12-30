import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import { runCompaction } from "../src/compaction-engine.ts";
import { renderableFrontier } from "../src/context-policy.ts";
import { runHeal } from "../src/heal.ts";
import type { Reader, ReaderCall } from "../src/host.ts";
import { ingestEntries } from "../src/ingest.ts";
import { describeView, expandView, filesView, grepView } from "../src/recall-view.ts";
import { redactSecrets } from "../src/redact.ts";
import { runRetrieval } from "../src/retrieval.ts";
import { LcmStore } from "../src/store.ts";
import type { LlmComplete } from "../src/summarize.ts";

/** Every value is made up, and put together here so that no scanner takes this
 * file for a leak. */
const BODY = "Zq7Xw2Lm9Rt4Kp8Vb3Nd6Hs1";
const SECRETS: Record<string, { line: string; secret: string }> = {
  "OpenAI or Anthropic": { line: `ANTHROPIC_API_KEY=sk-ant-${BODY}`, secret: BODY },
  GitHub: { line: `ghp_${BODY}`, secret: BODY },
  AWS: { line: "AKIAQ7XW2LM9RT4KP8VB", secret: "Q7XW2LM9RT4KP8VB" },
  Slack: { line: `xoxb-${BODY}`, secret: BODY },
  Google: { line: `AIza${BODY}${BODY}`, secret: BODY },
  Bearer: { line: `Authorization: Bearer ${BODY}`, secret: BODY },
  npm: { line: `npm_${BODY}`, secret: BODY },
  JWT: { line: `eyJ${BODY}.eyJ${BODY}.${BODY}`, secret: BODY },
  assignment: { line: `db_password = "${BODY}"`, secret: BODY },
  "database address": { line: `postgres://admin:${BODY}@db.internal:5432/app`, secret: BODY },
  "Basic authorization": {
    line: `Authorization: Basic ${btoa(`admin:${BODY}`)}`,
    secret: btoa(`admin:${BODY}`).slice(4),
  },
  Stripe: { line: ["sk", "live", BODY].join("_"), secret: BODY },
  "Stripe webhook": { line: ["whsec", BODY].join("_"), secret: BODY },
  GitLab: { line: ["glpat", BODY].join("-"), secret: BODY },
};

/** Any eight characters of the secret count as a leak: a cut key is still one. */
function leak(text: string, secret: string): string | undefined {
  for (let i = 0; i + 8 <= secret.length; i++) {
    const at = text.indexOf(secret.slice(i, i + 8));
    if (at >= 0) return text.slice(Math.max(0, at - 60), at + 40);
  }
  return undefined;
}

const FILL = "ordinary words in a long file\n".repeat(1_200);

/** Large files that quote the line in their description, at the places where the
 * description is cut. */
function filesWith(line: string): Array<{ path: string; text: string }> {
  const at = (column: number) => "a ".repeat(column).slice(0, column);
  return [
    { path: "/x/.env", text: `${line}\n${FILL}` },
    ...[50, 66, 110].map((column) => ({
      path: `/x/first-${column}.txt`,
      text: `${at(column)}${line}\n${FILL}`,
    })),
    { path: "/x/head.txt", text: `notes\n${at(1_180)}\n${line}\n${FILL}` },
    { path: "/x/keys.json", text: JSON.stringify({ [`${at(40)}${line}`]: {}, fill: FILL }) },
    { path: "/x/rows.jsonl", text: `${JSON.stringify({ [line]: 1, fill: FILL })}\n{"a":1}` },
    { path: "/x/table.tsv", text: `${at(30)}${line}\tb\n${"1\t2\n".repeat(9_000)}` },
    { path: "/x/notes.md", text: `# ${at(38)}${line}\n${FILL}` },
    { path: `/x/${line}/in-path.txt`, text: FILL },
  ];
}

for (const [name, { line, secret }] of Object.entries(SECRETS)) {
  test(`secrets: ${name}, on every way to a model`, async () => {
    const store = new LcmStore(":memory:");
    const files = filesWith(line);
    ingestEntries(
      store,
      [
        { entryId: "u0", role: "user" as const, text: `needle ${line}`, timestamp: 1 },
        ...files.map(({ path, text }, i) => ({
          entryId: `f${i}`,
          role: "toolResult" as const,
          text,
          timestamp: 1,
          fileHint: { path },
        })),
      ],
      { externalize: { largeFileChars: 32_000 } },
    );
    assert.equal(store.stats().files, files.length);
    const out: Record<string, string> = {};
    const span = store.allMessages().map(({ entryId, role, text }) => ({ entryId, role, text }));
    const prompts: string[] = [];
    const llm: LlmComplete = Object.assign(
      async (_system: string, text: string) => {
        prompts.push(text);
        return `summary, ${line}`;
      },
      { metrics: () => undefined },
    );
    const redact = redactSecrets;
    await runCompaction(store, { span }, llm, { redact });
    out.summarizer = prompts.join("\n");
    const nodes = store.allSummaries();
    out.stored = nodes.map((node) => node.text).join("\n");
    out.projection = JSON.stringify(renderableFrontier(nodes, 100_000, redact).applied);
    out.lcm_describe = nodes.map((node) => describeView(store, redact, node.id).text).join("\n");
    out.files = filesView(store, redact).text;
    const id = nodes[0]!.id;
    const page = { offset: 0, limit: 25, maxChars: 40 };
    out.list = expandView(store, redact, { mode: "list", id, ...page }).text;
    out.message = span
      .map(({ entryId }) =>
        expandView(store, redact, { mode: "message", entryId, charOffset: 0, maxChars: 90 }),
      )
      .map((view) => view.text)
      .join("\n");
    out.search = grepView(store, redact, { query: "needle OR ordinary OR notes" }).text;
    out.pattern = grepView(store, redact, { pattern: "needle|ordinary|a a a" }).text;

    store.updateSummaryText(id, "[lcm:truncated]\nx", 5, "mechanical");
    prompts.length = 0;
    await runHeal(store, { redact, session: "s" } as Parameters<typeof runHeal>[1], llm);
    assert.ok(prompts.length > 0, "the repair asked the model");
    out.repair = prompts.join("\n");

    const read: string[] = [];
    const calls: ReaderCall[] = [
      { id: "1", name: "lcm_grep", arguments: { query: "needle" } },
      { id: "2", name: "lcm_describe", arguments: { id } },
      { id: "3", name: "lcm_expand", arguments: { entry_id: "f0", max_chars: 100 } },
    ];
    const reader: Reader = {
      begin: (request) => {
        read.push(request.systemPrompt, request.brief);
        return {
          next: async (results) => {
            read.push(...results.map((result) => result.text));
            return results.length === 0
              ? { outcome: "reads", calls, text: "", usage: undefined }
              : { outcome: "answered", text: `found ${line}`, usage: undefined };
          },
        };
      },
    };
    const run = await runRetrieval(
      store,
      { query: "needle", prompt: "what", budgetTokens: 9_000, maxSteps: 4, redact },
      reader,
    );
    assert.ok(read.length >= 5, "the reader read all three");
    out.reader = [...read, JSON.stringify(run)].join("\n");

    for (const [way, text] of Object.entries(out)) {
      assert.equal(leak(text, secret), undefined, `${way} leaks it`);
    }
    assert.ok(store.messageByEntryId("u0")!.text.includes(line), "the store keeps the original");
    store.close();
  });
}

test("redaction: the four kinds, in the shapes they come in", () => {
  for (const [text, masked] of [
    ["mysql://root:p4ss@localhost/db", "mysql://root:[REDACTED]@localhost/db"],
    ["redis://:p4ss@cache:6379/0", "redis://:[REDACTED]@cache:6379/0"],
    ["mongodb+srv://u:p@ss:w0rd@h.net/?x=1", "mongodb+srv://u:[REDACTED]@h.net/?x=1"],
    ["url = 'amqps://a:b%2Fc@mq/v'", "url = 'amqps://a:[REDACTED]@mq/v'"],
    ["-H 'authorization: basic dTpwNHNz'", "-H 'authorization: basic [REDACTED]'"],
    ['{"Authorization":"Basic dTpwNHNzdzByZA=="}', '{"Authorization":"Basic [REDACTED]"}'],
    [["rk", "test", BODY].join("_"), "[REDACTED]"],
    [
      JSON.stringify({ text: `password = "${BODY}"` }),
      JSON.stringify({ text: 'password = "[REDACTED]"' }),
    ],
    [`token ${["glrt", BODY].join("-")}.01.ab12cd34e.`, "token [REDACTED]."],
  ] as const) {
    assert.equal(redactSecrets(text), masked);
  }
});

test("redaction: a long line without a secret takes no longer than its length", () => {
  const started = performance.now();
  for (const text of ["a.", "a://b:c", "basic ", "://:", 'key="\\', "glpat-a."]) {
    redactSecrets(text.repeat(50_000));
    redactSecrets(text + text.slice(-1).repeat(100_000));
  }
  assert.ok(performance.now() - started < 2_000);
});

test("redaction: ordinary text that looks a little like them stays", () => {
  for (const text of [
    "see http://localhost:3000/@scope/package and http://localhost:4873/a@b",
    "git clone ssh://git@gitlab.com:2222/group/project.git",
    "git@github.com:stainless-code/lossless.git",
    "postgres://localhost:5432/app, or postgres://admin@db:5432/app",
    "DATABASE_URL=postgres://$DB_USER:$DB_PASSWORD@db/app",
    "postgres://<user>:<password>@<host>/app and postgres://{user}:{password}@{host}/app",
    "`https://${user}:${token}@github.com/${repo}`",
    "postgres://user:password@localhost:5432/app",
    "redis[s]://[[username][:password]@][host][:port]",
    "mail bob@example.com at 10:30, or see https://example.com/a:b",
    "Basic authentication sends the name and the password with each request.",
    "Authorization: Basic authentication is required here",
    "Authorization: Basic <credentials>",
    "headers: { Authorization: `Basic ${btoa(pair)}` }",
    "sk_live_ keys start like this, and sk_test_ ones like that",
    "const task_live_updates = risk_test_results_by_quarter;",
    "the glpat- prefix marks a GitLab token",
    ["pk", "live", BODY].join("_"),
  ]) {
    assert.equal(redactSecrets(text), text);
  }
});
