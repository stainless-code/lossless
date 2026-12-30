import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import { runCompaction } from "../src/compaction-engine.ts";
import { renderableFrontier } from "../src/context-policy.ts";
import { describeFile, maskedFile } from "../src/files.ts";
import { runHeal } from "../src/heal.ts";
import type { Reader, ReaderCall, ReaderReply } from "../src/host.ts";
import { ingestEntries } from "../src/ingest.ts";
import { makeLlm, resetSummarizerState } from "../src/llm.ts";
import { describeView, expandView, filesView, grepView } from "../src/recall-view.ts";
import { errorText, redactSecrets } from "../src/redact.ts";
import { runRetrieval } from "../src/retrieval.ts";
import { LcmStore } from "../src/store.ts";
import type { LlmComplete } from "../src/summarize.ts";
import { redactAsIn016 } from "./fixtures/redact-0.1.6.ts";
import { fakeHost } from "./support/fake-host.ts";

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
const at = (column: number) => "a ".repeat(column).slice(0, column);

/** Large files that quote the line in their description, at the places where the
 * description is cut. */
function filesWith(line: string): Array<{ path: string; text: string }> {
  return [
    { path: "/x/.env", text: `${line}\n${FILL}` },
    ...[50, 66, 110].map((column) => ({
      path: `/x/first-${column}.txt`,
      text: `${at(column)}${line}\n${FILL}`,
    })),
    { path: "/x/head.txt", text: `notes\n${at(1_180)}\n${line}\n${FILL}` },
    { path: "/x/keys.json", text: JSON.stringify({ [`${at(40)}${line}`]: {}, fill: FILL }) },
    { path: "/x/lines.json", text: JSON.stringify({ content: `# notes\n${line}`, fill: FILL }) },
    { path: "/x/rows.jsonl", text: `${JSON.stringify({ [line]: 1, fill: FILL })}\n{"a":1}` },
    { path: "/x/table.tsv", text: `${at(30)}${line}\tb\n${"1\t2\n".repeat(9_000)}` },
    { path: "/x/notes.md", text: `# ${at(38)}${line}\n${FILL}` },
    { path: `/x/${line}/in-path.txt`, text: FILL },
  ];
}

/** The summarizer as the adapters build it, over a model that only records. */
function recordingLlm(prompts: string[], answer: string): LlmComplete {
  resetSummarizerState();
  const { host } = fakeHost([{ key: "a/one", answer }], "a/one");
  const llm = makeLlm(
    {
      ...host,
      complete: (model, request) => {
        prompts.push(request.prompt);
        return host.complete(model, request);
      },
    },
    { summarizerTokensPerPass: 10_000_000 },
    { session: "s", span: { firstEntryId: "a", lastEntryId: "z" }, sink: () => undefined },
  );
  assert.ok(llm);
  return llm;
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
    const llm = recordingLlm(prompts, `summary, ${line}`);
    const redact = redactSecrets;
    await runCompaction(store, { span }, llm, { redact, leafChunkTokens: 400 });
    out.summarizer = prompts.join("\n");
    const nodes = store.allSummaries();
    out.stored = nodes.map((node) => node.text).join("\n");
    out.projection = JSON.stringify(renderableFrontier(nodes, 100_000, redact).applied);
    out.lcm_describe = nodes.map((node) => describeView(store, redact, node.id).text).join("\n");
    out.files = filesView(store, redact).text;
    const direct: string[] = [];
    await recordingLlm(direct, "ok")("system", `a caller that masks nothing: ${line}`, 100);
    out.completer = direct.join("\n");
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

    const unread = new LcmStore(":memory:");
    ingestEntries(
      unread,
      [1_160, 1_175, 1_190].map((column, i) => ({
        entryId: `t${i}`,
        role: "toolResult" as const,
        text: `tool read {}\n${at(column)}\n${line}\n${FILL}`,
        timestamp: 1,
        fileHint: { path: `/x/${column}.txt` },
      })),
      { externalize: { largeFileChars: 32_000 } },
    );
    const mechanical = await runCompaction(
      unread,
      { span: unread.allMessages(), mechanicalTools: ["read"] },
      recordingLlm([], "ok"),
      { redact, leafChunkTokens: 400, mechanicalTools: ["read"] },
    );
    assert.ok(mechanical.kind === "stored" && mechanical.mechanicalLeaves === 3);
    out["stored without a model"] = JSON.stringify(unread.allSummaries());
    unread.close();

    // Every node, so that the repair reads every file again.
    const leaves = nodes.filter((node) => node.kind === "leaf");
    assert.ok(leaves.length > 2, "the files are spread over several nodes");
    for (const node of leaves) {
      store.updateSummaryText(node.id, "[lcm:truncated]\nx", 5, "mechanical");
    }
    prompts.length = 0;
    const healed = await runHeal(store, { redact, session: "s" }, llm);
    assert.equal(healed.counts.attempted, nodes.length, "the repair read every node");
    out.repair = prompts.join("\n");

    const read: string[] = [];
    const calls: ReaderCall[] = [
      { id: "1", name: "lcm_grep", arguments: { query: "needle" } },
      { id: "2", name: "lcm_describe", arguments: { id } },
      { id: "3", name: "lcm_expand", arguments: { entry_id: "f0", max_chars: 100 } },
    ];
    const readerThat = (end: () => ReaderReply): Reader => ({
      begin: (request) => {
        read.push(request.systemPrompt, request.brief);
        return {
          next: async (results) => {
            read.push(...results.map((result) => result.text));
            return results.length === 0
              ? { outcome: "reads", calls, text: "", usage: undefined }
              : end();
          },
        };
      },
    });
    const request = {
      query: "needle",
      prompt: `what about ${line}`,
      budgetTokens: 9_000,
      maxSteps: 4,
      redact,
    };
    const ends: Array<() => ReaderReply> = [
      () => ({ outcome: "answered", text: `found ${line}`, usage: undefined }),
      () => ({ outcome: "failed", reason: `the provider says ${line}`, usage: undefined }),
      () => {
        // Long enough that the limit of an error text falls into the key.
        throw new Error(`${at(299 - Math.ceil(line.length / 2))} ${line}`);
      },
    ];
    for (const end of ends) {
      read.push(JSON.stringify(await runRetrieval(store, request, readerThat(end))));
    }
    assert.ok(read.length >= 15, "the reader read all three, each time");
    out.reader = read.join("\n");

    for (const [way, text] of Object.entries(out)) {
      assert.equal(leak(text, secret), undefined, `${way} leaks it`);
    }
    assert.ok(store.messageByEntryId("u0")!.text.includes(line), "the store keeps the original");
    store.close();
  });

  test(`secrets: ${name}, in summaries that an older version stored`, async () => {
    const out: Record<string, string> = {};
    const redact = redactSecrets;
    // A model that answers nothing leaves the cut text itself as the summary.
    for (const answer of [`summary, ${line}`, ""]) {
      const store = new LcmStore(":memory:");
      const span = Array.from({ length: 6 }, (_, i) => ({
        entryId: `e${i}`,
        role: "user" as const,
        text: `words ${i}`,
        timestamp: i,
      }));
      ingestEntries(store, span);
      const messages = store.allMessages();
      const add = (first: number, childSummaryIds?: number[]) =>
        store.insertSummary({
          kind: childSummaryIds ? "condensed" : "leaf",
          // The cut of a text without a summary falls into one of these lines.
          text: `${line}\n${at(1_330)}${`${line} `.repeat(4)}${at(2_000)}`,
          tokens: 900,
          depth: childSummaryIds ? 1 : 0,
          firstEntryId: `e${first}`,
          lastEntryId: `e${childSummaryIds ? first + 1 : first}`,
          ...(childSummaryIds ? { childSummaryIds } : { messageIds: [messages[first]!.id] }),
        }).id;
      const leaves = [0, 1, 2, 3, 4, 5].map((i) => add(i));
      const old = add(0, leaves.slice(0, 2));
      store.updateSummaryText(old, "[lcm:truncated]\nx", 900, "mechanical");
      const prompts: string[] = [];
      const llm = recordingLlm(prompts, answer);
      const outcome = await runCompaction(
        store,
        { span, previousSummary: `earlier, ${line}`, targetTokens: 500 },
        llm,
        { redact },
      );
      assert.equal(outcome.kind, "stored");
      const healed = await runHeal(store, { redact, session: "s" }, llm);
      assert.equal(healed.counts.attempted, 1, "the repair read the old children");
      out[`summarizer, answer "${answer.slice(0, 7)}"`] = prompts.join("\n");
      out[`returned, answer "${answer.slice(0, 7)}"`] = JSON.stringify(outcome);
      const added = store.allSummaries().filter((node) => node.id > old);
      out[`projection, answer "${answer.slice(0, 7)}"`] = JSON.stringify(
        renderableFrontier(added, 100_000, redact).applied,
      );
      store.close();
    }
    for (const [way, text] of Object.entries(out)) {
      assert.equal(leak(text, secret), undefined, `${way} leaks it`);
    }
  });
}

test("redaction: the shapes keys come in", () => {
  const quoted = (text: string) => JSON.stringify(JSON.stringify({ text }));
  for (const [text, masked] of [
    ["mysql://root:p4ss@localhost/db", "mysql://root:[REDACTED]@localhost/db"],
    ["redis://:p4ss@cache:6379/0", "redis://:[REDACTED]@cache:6379/0"],
    ["mongodb+srv://u:p@ss:w0rd@h.net/?x=1", "mongodb+srv://u:[REDACTED]@h.net/?x=1"],
    ["mongodb://u:p,4@h1:27017,h2:27017/db", "mongodb://u:[REDACTED]@h1:27017,h2:27017/db"],
    ["postgres://u:p#4?s@h/db", "postgres://u:[REDACTED]@h/db"],
    ["https://u:p4ss@h.net?mail=a@b.com", "https://u:[REDACTED]@h.net?mail=a@b.com"],
    ["url = 'amqps://a:b%2Fc@mq/v'", "url = 'amqps://a:[REDACTED]@mq/v'"],
    ["-H 'authorization: basic dTpwNHNz'", "-H 'authorization: basic [REDACTED]'"],
    [`Basic ${btoa(":p4ss")}/repo`, "Basic [REDACTED]/repo"],
    ['{"Authorization":"Basic dTpwNHNzdzByZA=="}', '{"Authorization":"Basic [REDACTED]"}'],
    [["rk", "test", BODY].join("_"), "[REDACTED]"],
    [quoted(`password = "${BODY}"`), quoted('password = "[REDACTED]"')],
    [quoted(`h\nsk-ant-${BODY}\r\n`), quoted("h\n[REDACTED]\r\n")],
    [`"\\u000aghp_${BODY}" %3Dghp_${BODY}`, '"\\u000a[REDACTED]" %3D[REDACTED]'],
    [`\u001b[32mghp_${BODY}\u001b[0m`, "\u001b[32m[REDACTED]\u001b[0m"],
    [`old_sk-ant-${BODY} ghp_${BODY}_old`, "old_[REDACTED] [REDACTED]_old"],
    ["ASIAQ7XW2LM9RT4KP8VB", "[REDACTED]"],
    [`token ${["glrt", BODY].join("-")}.01.ab12cd34e.`, "token [REDACTED]."],
    [`DB_PASSWORD=a,${BODY}\nX=1`, "DB_PASSWORD=[REDACTED]\nX=1"],
    [`-e API_KEY=ab12cd34ef,MODE=fast`, "-e API_KEY=[REDACTED],MODE=fast"],
    [`export:MY_API_KEY=${BODY}`, "export:MY_API_KEY=[REDACTED]"],
  ] as const) {
    assert.equal(redactSecrets(text), masked);
    assert.equal(redactSecrets(masked), masked, "a second mask changes nothing");
  }
});

/** What can stand right in front of a key and right behind it, one per space. */
const QUOTES = String.raw`" ' \" { } ( ) [ ] < > , ; é … \n \t`.concat(" `").split(" ");
const AROUND = {
  before: [
    ..."token. refresh_token. authorization. /verification. password-reset. a.b.c.".split(" "),
    ...'v1.2.3- x_ x- x= x: / // @ $ %3D key= key: KEY= {"key":" user:name@ https://h/?t='.split(
      " ",
    ),
    ..."eyJ. eyJabcdefgh. abcdefgh.abcdefgh. sk-".split(" "),
    ...QUOTES,
    "",
    " ",
    "\t",
    "\n",
    "key = ",
    "Bearer ",
    "Basic ",
    "a1".repeat(40),
    "a.".repeat(20),
    "-".repeat(20),
  ],
  after: [
    ...". .. , ; : / // - -- _ _x -x .x /x @ @h = == ?a=b #a .abcdefghijkl".split(" "),
    ...QUOTES,
    "",
    " ",
    "\n",
    " key=",
    "\u0000",
  ],
};

test("redaction: what 0.1.6 masked is still masked, whatever stands around it", () => {
  const word = `${BODY}${BODY}`;
  const kinds: Record<string, string> = {
    ...Object.fromEntries(Object.values(SECRETS).map(({ line }) => [line, line])),
    openrouter: `sk-or-v1-${word}`,
    openai: `sk-proj-${BODY}_${BODY}-x`,
    githubApp: `ghs_${word}`,
    githubPat: `github_pat_${BODY}_${BODY}`,
    googleAccess: `ya29.${BODY}-_.${BODY}`,
    googleRefresh: `1//0${BODY}-_${BODY}`,
    bearer: `bearer ${BODY}/+${BODY}==`,
    jwt: `eyJhbGciOi.${`eyJ${BODY}`}.${BODY}-_x`,
    pem: `-----BEGIN RSA PRIVATE KEY-----\n${word}\n${word}\n-----END RSA PRIVATE KEY-----`,
    quoted: `secret: '${BODY}!?.,'`,
    quotedJson: `"client_secret": "${BODY}"`,
    bare: `password: ${BODY}@#$%`,
    env: `export MY_TOKEN=${BODY}+/`,
    envLetters: "CREDENTIALS=onlylettershere",
  };
  const pieces = (text: string) => {
    const found = new Set<string>();
    for (let i = 0; i + 8 <= text.length; i++) found.add(text.slice(i, i + 8));
    return found;
  };
  let masked = 0;
  const worse: string[] = [];
  const compare = (text: string, secret: string) => {
    const before = redactAsIn016(text);
    if (before === text) return;
    masked++;
    const [old, now] = [pieces(before), pieces(redactSecrets(text))];
    for (const piece of pieces(secret)) {
      if (now.has(piece) && !old.has(piece)) return void worse.push(JSON.stringify(text));
    }
  };
  for (const kind of Object.values(kinds)) {
    for (const before of AROUND.before) {
      for (const after of AROUND.after) compare(`${before}${kind}${after}`, kind);
    }
    // Two keys next to each other, and one inside a longer word.
    for (const other of Object.values(kinds)) {
      for (const between of ["", ".", " ", "/", "-", "_", ",", "\\n", "=", ":"]) {
        compare(`${kind}${between}${other}`, `${kind}\n${other}`);
      }
    }
  }
  assert.ok(masked > 20_000, `0.1.6 masked ${masked} of these texts`);
  assert.deepEqual(worse.slice(0, 20), [], `${worse.length} texts`);
});

test("redaction: an error text is masked before it is cut", () => {
  for (let fill = 270; fill < 300; fill++) {
    const text = errorText(new Error(`${"x ".repeat(fill / 2)}ghp_${BODY}`));
    assert.equal(leak(text, BODY), undefined, text.slice(250));
  }
});

/** The body of a private key, as a file holds it. */
const PEM = Array.from({ length: 4 }, () => `MIIE${BODY}${BODY}`).join("\n");
const [BEGIN, END] = ["BEGIN", "END"].map((word) => `-----${word} PRIVATE KEY-----`);

test("redaction: a private key, whole, cut off, and in the ways a tool prints it", () => {
  const numbered = PEM.split("\n")
    .map((line, i) => `${String(i + 2).padStart(6)}→${line}`)
    .join("\n");
  for (const [text, masked] of [
    [`a\n${BEGIN}\n${PEM}\n${END}\nb`, "a\n[REDACTED]\nb"],
    [`a\n${BEGIN}\n${PEM}\n\nthe text goes on`, "a\n[REDACTED]\n\nthe text goes on"],
    [`${BEGIN} ${PEM}\nZq7`, "[REDACTED]"],
    [`     1→${BEGIN}\n${numbered}\n`, "     1→[REDACTED]\n"],
    [
      JSON.stringify({ key: `${BEGIN}\r\n${PEM.replaceAll("\n", "\r\n")}` }),
      '{"key":"[REDACTED]"}',
    ],
    [
      `${BEGIN?.replace("PRIVATE", "RSA PRIVATE")}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B\n\n${PEM}`,
      "[REDACTED]",
    ],
  ] as const) {
    assert.equal(redactSecrets(text), masked);
  }
});

test("redaction: a key file without its line break does not show its first line", () => {
  const body = `${BEGIN} ${PEM.slice(0, 60)}\n${PEM}\n${END}\n${FILL}`;
  const { preview } = maskedFile(describeFile("/x/id_rsa", body), body, redactSecrets);
  assert.equal(leak(preview, `MIIE${BODY}`), undefined);
  assert.match(preview, /^1208 lines, 1 paragraph\(s\); first line: \[REDACTED\]\n/);
});

/** A tool result comes through here while the agent waits, so no text may cost
 * more than a few reads of its length. What was slow took seconds for a tenth of
 * this size. */
test("redaction: a megabyte takes no longer for being hostile", () => {
  const megabyte = (text: string) => text.repeat(Math.ceil(1_000_000 / text.length));
  const texts = [
    ...'key_ key- key= key="\\ KEY=a, eyJ- eyJabcdefgh. a. a://b:c ://: ://a:? glpat-a.'.split(" "),
    ..."ya29.- sk- \\n %3D ASIA9".split(" "),
    "basic ",
    "key= ",
    `${BEGIN}\n`,
  ].map(megabyte);
  texts.push(
    `${BEGIN}\n${megabyte(`${PEM}\n`)}`,
    `${BEGIN}\n${megabyte("Version: ")}`,
    `key="${megabyte("\\")}`,
    `://a:${megabyte("#x")}`,
    `key${megabyte(" ")}`,
  );
  // The time of the processor, not of the clock: a busy machine can stop any run.
  const limit = 500;
  const took = (text: string) => {
    const started = process.cpuUsage();
    redactSecrets(text);
    const { user, system } = process.cpuUsage(started);
    return (user + system) / 1_000;
  };
  const slow = texts.filter((text) => took(text) > limit && took(text) > limit);
  assert.deepEqual(
    slow.map((text) => text.slice(0, 40)),
    [],
  );
});

test("redaction: one unbroken run of many megabytes does not throw", () => {
  const run = "a1".repeat(6_000_000);
  for (const start of ["", 'key="', "basic ", "sk-", "://a:"]) redactSecrets(start + run);
});

test("redaction: ordinary text that looks a little like them stays", () => {
  for (const text of [
    "see http://localhost:3000/@scope/package and http://localhost:4873/a@b",
    "http://localhost:3000?email=alice@example.com",
    "https://docs.example.com:8443#v2@latest",
    "http://[::1]:3000?email=alice@example.com",
    JSON.stringify("http://localhost:3000\nalice@example.com"),
    "docker://node:20-alpine@sha256:4f1c2a",
    "git clone ssh://git@gitlab.com:2222/group/project.git",
    "git@github.com:stainless-code/lossless.git",
    "postgres://localhost:5432/app, or postgres://admin@db:5432/app",
    "mongodb://h1:27017,h2:27017/db?replicaSet=rs0",
    "DATABASE_URL=postgres://$DB_USER:$DB_PASSWORD@db/app",
    "postgres://<user>:<password>@<host>/app and postgres://{user}:{password}@{host}/app",
    "`https://${user}:${token}@github.com/${repo}`",
    "postgres://user:password@localhost:5432/app",
    "redis[s]://[[username][:password]@][host][:port]",
    "mail bob@example.com at 10:30, or see https://example.com/a:b",
    "Basic authentication sends the name and the password with each request.",
    "Authorization: Basic authentication is required here",
    "Authorization: Basic <credentials>",
    "/* Basic Options */ and Visual Basic Programming",
    "headers: { Authorization: `Basic ${btoa(pair)}` }",
    "sk_live_ keys start like this, and sk_test_ ones like that",
    "const task_live_updates = risk_test_results_by_quarter;",
    "the glpat- prefix marks a GitLab token",
    ["pk", "live", BODY].join("_"),
    "ASIAPACIFICREGIONTEA ASIAN_MARKETS_2024_REPORT_FINAL",
    "MAX_TOKENS=4096,TEMPERATURE=1,TOP_K=20",
    "sort_keys=True, max_tokens=1024",
    "commit 3f786850e387550fdab836ed7e6dc881de23001b",
    "id 123e4567-e89b-12d3-a456-426614174000, sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    'function a(b,c){return b.key===c?b.token:d}var e=f.keys,g=h.tokenize(i),j={key:k,token:l};m("\\nsk-x")',
    `if (text.startsWith("${BEGIN}")) return "pem";`,
    `The file starts with ${BEGIN} and then holds the key in lines of 64 characters.`,
  ]) {
    assert.equal(redactSecrets(text), text);
  }
});
