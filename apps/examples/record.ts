/**
 * Plays a session in the real Pi, and in the real OpenCode when `OPENCODE_BIN` names it.
 * Writes what came out: `output/` for the pages, and `recording.json` for the home page.
 *
 *     node apps/examples/record.ts            writes
 *     node apps/examples/record.ts --check    fails when something else came out
 *
 * Build the packages first (`bun run pack`). Run it with Node: Bun doesn't look at `HOME`,
 * and this must never touch the sessions of whoever starts it.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { LcmStore } from "../../packages/core/dist/index.mjs";
import type {
  Moment,
  Recording,
  Row,
  Summary,
} from "../docs/pages/_home/recording.ts";
import { recordCost } from "./cost.ts";
import { namesInOpenCode, namesInPi } from "./names.ts";
import type { Names } from "./names.ts";
import {
  largeFile,
  later,
  nextDay,
  question,
  questions,
  turns,
} from "./session/conversation.ts";
import { textOf, tokensOf } from "./session/model.ts";
import type { Message, Request } from "./session/model.ts";
import { startOpenCode } from "./session/opencode.ts";
import { makeHome, startPi } from "./session/pi.ts";
import type { Home } from "./session/pi.ts";
import { makeStable, only, withoutUnread } from "./session/text.ts";
import {
  masked,
  recordInOpenCode,
  recordInPi,
  recordSearches,
} from "./situations.ts";

if (process.versions.bun)
  throw new Error("Run this with Node, Bun ignores HOME");

const here = import.meta.dirname;
/** The context of the stand-in model, as in `session/pi.ts`. */
const WINDOW = 128_000;
const isCheck = process.argv.includes("--check");
const files = new Map<string, string>();
const versionOf = (path: string): string =>
  JSON.parse(
    readFileSync(join(here, "../../packages", path, "package.json"), "utf8"),
  ).version;

/** A part of a page. scripts/examples.ts takes what stands between the two marks. */
function output(path: string, text: string): void {
  files.set(
    join(here, "output", path),
    `// #region code\n${text.trimEnd()}\n// #endregion\n`,
  );
}

/** What the guide says about the checks, in both agents. */
const CHECKS = [
  /integrity:/u,
  /coverage \(/u,
  /summarizer:/u,
  /assembly:/u,
  /effective for this model/u,
];
/** The list of summaries at the top of a dump, and the first one that a file went into. */
function summariesIn(dump: string): string {
  const [head = ""] = dump.split(/^summaries: /mu);
  const second = /^Summary #2 [\s\S]*?\n\n[^\n]*/mu.exec(dump)?.[0];
  if (!second) throw new Error("the dump has no second summary");
  return `${head.trimEnd()}\n…\n${second}\n…`;
}

const inSession = (requests: readonly Request[]): Request[] =>
  requests.filter(({ kind }) => kind === "session");

/** The messages of a request as rows: a tool and what it gave back are one. */
function rowsOf(messages: readonly Message[]): Omit<Row, "id">[] {
  const rows: Omit<Row, "id">[] = [];
  for (const message of messages) {
    const text = textOf(message);
    const last = rows.at(-1);
    if (message.role === "tool" && last) last.tokens += tokensOf(text);
    else if (message.role === "user")
      rows.push({ role: "user", text, tokens: tokensOf(text) });
    else if (message.role === "assistant") {
      const [call] = message.tool_calls ?? [];
      rows.push(
        call
          ? {
              role: "read",
              text:
                (JSON.parse(call.function.arguments) as { path?: string })
                  .path ?? "",
              tokens: tokensOf(call.function.arguments),
            }
          : { role: "agent", text, tokens: tokensOf(text) },
      );
    }
  }
  return rows;
}

const isMemory = (message: Message): boolean =>
  message.role === "user" && textOf(message).startsWith("[LCM session memory");
const summaryIdsIn = (text: string): number[] =>
  [...text.matchAll(/\[lcm:summary #(\d+)/gu)].map(([, id]) => Number(id));

function openStoreOf({ home }: Home): LcmStore {
  const folder = join(home, ".pi/agent/lcm");
  const name = readdirSync(folder).find((file) => file.endsWith(".db"))!;
  return new LcmStore(join(folder, name), { queryOnly: true });
}

async function recordPi(): Promise<
  Omit<Recording, "largeFile" | "twice" | "versions" | "window">
> {
  const place = makeHome();
  const stable = makeStable(place);
  let pi = await startPi(place, { lossless: true });
  try {
    await pi.say(turns[0]!.user);
    output("pi/first-status.txt", stable(await pi.run("/lcm status")));
    for (const { user } of turns.slice(1)) await pi.say(user);
    await pi.say(question.user);
    const { requests } = pi.model;

    output("pi/status.txt", stable(await pi.run("/lcm status")));
    output(
      "pi/doctor.txt",
      stable(only(await pi.run("/lcm doctor"), [/^LCM doctor/u, ...CHECKS])),
    );
    const report = await pi.run("/lcm report");
    output(
      "pi/report.txt",
      stable(
        only(report, [
          /^## Swap cadence/u,
          /^## Summarizer spend/u,
          /^\| total \| \|/u,
          /^## Recall/u,
        ]),
      ),
    );
    output("pi/dump.txt", stable(summariesIn(await pi.run("/lcm dump"))));

    const asked = requests.filter(({ kind }) => kind === "summary");
    const calls = {
      count: asked.length,
      tokens: asked.reduce((sum, { tokens }) => sum + tokens, 0),
    };
    const session = inSession(requests);
    const at = session.findIndex(({ messages }) => messages.some(isMemory));
    const last = session.at(-1)!;
    if (at < 1) throw new Error("Pi: the old part was never replaced");
    const memory = textOf(last.messages.find(isMemory)!);
    const found = textOf(last.messages.at(-1)!);
    const size = ({ tokens }: Request): string =>
      `${tokens.toLocaleString("en-US")} tokens, ${Math.round((tokens / WINDOW) * 100)}% of the context`;
    output(
      "pi/size.txt",
      `before: ${size(session[at - 1]!)}\nafter:  ${size(session[at]!)}`,
    );
    output("pi/memory.txt", stable(withoutUnread(memory)));
    const [unread] = /^\[lcm:not-read .*$/mu.exec(memory) ?? [];
    if (!unread) throw new Error("Pi: no summary says what wasn't read");
    output("pi/not-read.txt", stable(unread));
    output("pi/search.txt", stable(found));

    const firstEver = rowsOf(session[at - 1]!.messages);
    const rest = rowsOf(last.messages.filter((message) => !isMemory(message)));
    const added = rest.slice(
      rest.findIndex(({ text }) => text === firstEver.at(-1)!.text) + 1,
    );
    const all = [...firstEver, ...added.slice(0, -2)].map((row, n) => ({
      ...row,
      id: `m${n + 1}`,
    }));
    const ids = (messages: readonly Message[]): string[] =>
      rowsOf(messages.filter((message) => !isMemory(message))).flatMap(
        ({ text }) => all.find((row) => row.text === text)?.id ?? [],
      );
    const moment = ({ messages, tokens }: Request): Moment => ({
      tokens,
      summaries: summaryIdsIn(messages.filter(isMemory).map(textOf).join("\n")),
      rows: ids(messages),
    });

    const store = openStoreOf(place);
    const rowOf = new Map<string, string>();
    let row = -1;
    for (const { entryId, role } of store.allMessages()) {
      if (role !== "toolResult") row += 1;
      const at = all[row];
      if (at) rowOf.set(entryId, at.id);
    }
    const summaries = store
      .allSummaries()
      .map(({ id, text, tokens }): Summary => ({
        id,
        text: text
          .split("\n")
          .filter((line) => !/^(?:Functions: |\[lcm:not-read )/u.test(line))
          .join("\n")
          .trim(),
        tokens,
        covers: [
          ...new Set(
            store
              .messagesByIds(store.coveredMessageIds(id))
              .flatMap(({ entryId }) => rowOf.get(entryId) ?? []),
          ),
        ],
        parts: store.childSummaryIds(id),
      }));
    store.close();
    const answered = moment(last);

    const asks: Recording["asks"][number][] = [];
    for (const { answer, search, user, words } of questions) {
      if (user !== question.user) await pi.say(user);
      const back = textOf(inSession(requests).at(-1)!.messages.at(-1)!);
      const row = all.find(
        ({ role, text }) => role === "user" && text.includes(words),
      )!;
      if (!back.includes(row.text))
        throw new Error(`Pi: "${search}" didn't find ${row.id}: ${back}`);
      if (memory.includes(words))
        throw new Error(`Pi: a summary has "${words}" already`);
      asks.push({
        question: user,
        search,
        found: stable(back),
        row: row.id,
        words,
        answer,
      });
    }

    await pi.stop();
    pi = await startPi(place, { lossless: true });
    await pi.say(nextDay.user);
    const other = inSession(pi.model.requests)
      .at(-1)!
      .messages.filter(({ role }) => role === "tool");
    const [pointer = "", reading = ""] = other.map((message) =>
      stable(textOf(message)),
    );
    output("pi/earlier-search.txt", pointer);
    output("pi/earlier-reading.txt", reading);

    return {
      rows: all,
      summaries,
      moments: {
        full: moment(session[at - 1]!),
        replaced: moment(session[at]!),
        answered,
      },
      calls,
      asks,
      nextDay: {
        question: nextDay.user,
        pointer,
        found: reading,
        answer: nextDay.answer,
      },
    };
  } finally {
    await pi.stop();
    place.remove();
  }
}

/** The same session goes on until Pi alone makes room, too: what is left of the old part? */
async function recordOldPart(lossless: boolean): Promise<string> {
  const place = makeHome();
  const pi = await startPi(place, { lossless });
  try {
    for (const { user } of [...turns, ...later]) await pi.say(user);
    await pi.say(question.user);
    const last = inSession(pi.model.requests).at(-1)!;
    const first = textOf(last.messages.find(({ role }) => role === "user")!);
    if (first.includes(question.words))
      throw new Error("a summary has the answer already");
    if (!lossless && !first.includes("<summary>"))
      throw new Error("Pi alone didn't make room");
    return makeStable(place)(withoutUnread(first));
  } finally {
    await pi.stop();
    place.remove();
  }
}

async function recordLargeFile(): Promise<Recording["largeFile"]> {
  const place = makeHome();
  const pi = await startPi(place, { lossless: true });
  try {
    for (const { user } of [largeFile, ...turns]) await pi.say(user);
    const asked = pi.model.requests.find(
      ({ kind, messages }) =>
        kind === "summary" &&
        messages.some((message) => textOf(message).includes("[lcm:file")),
    );
    if (!asked)
      throw new Error("Pi: no summary was asked about the large file");
    const text = asked.messages.map(textOf).join("\n");
    const description = makeStable(place)(
      text
        .slice(text.indexOf("[lcm:file"), text.indexOf("</conversation_chunk>"))
        .trim(),
    );
    output("pi/large-file.txt", description);
    const store = openStoreOf(place);
    const log = store
      .allMessages()
      .find(({ text }) => text.startsWith("02:00:00"))!.text;
    store.close();
    const lines = log.split("\n");
    return {
      question: largeFile.user,
      path: largeFile.path,
      characters: log.length,
      lines: lines.length,
      start: lines.slice(0, 20),
      description,
    };
  } finally {
    await pi.stop();
    place.remove();
  }
}

async function recordOpenCode(program: string): Promise<void> {
  const place = makeHome();
  const stable = makeStable(place);
  const opencode = await startOpenCode(place, program);
  try {
    for (const { user } of turns) await opencode.say(user);
    await opencode.say(question.user);
    output(
      "opencode/status.txt",
      stable(await opencode.run("lossless-status")),
    );
    const report = await opencode.run("lossless-report");
    output(
      "opencode/report.txt",
      stable(
        only(report, [
          /^projections/u,
          /^checkpoints/u,
          /^summary nodes/u,
          /^recall/u,
          /^last/u,
        ]),
      ),
    );
    output(
      "opencode/dump.txt",
      stable(summariesIn(await opencode.run("lossless-dump"))),
    );
    output(
      "opencode/diagnose.txt",
      stable(only(await opencode.run("lossless-diagnose"), CHECKS)),
    );
  } finally {
    await opencode.stop();
    place.remove();
  }
}

const hook = join(here, "session/this-checkout.mjs");
/** In a folder of its own, because some of them write a store. */
function run(path: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "lossless-engine-"));
  try {
    return execFileSync(
      process.execPath,
      ["--import", hook, join(here, path)],
      {
        cwd,
        encoding: "utf8",
      },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
for (const name of ["small-loop", "first-loop", "turns", "ask", "facts"]) {
  output(`engine/${name}.txt`, run(`engine/${name}.ts`));
}
run("engine/check.ts");
output("masked.txt", masked());
output("settings/lines.txt", run("settings/check.ts"));
/** The pages show each one under the name of the file that a reader has to change. */
for (const [agent, name] of [
  ["pi", "lcm.json"],
  ["opencode", "opencode.json"],
] as const) {
  for (const file of readdirSync(join(here, "settings", agent))) {
    const text = readFileSync(join(here, "settings", agent, file), "utf8");
    files.set(
      join(here, "output/settings", agent, basename(file, ".json"), name),
      text,
    );
  }
}

const versions = {
  pi: versionOf("pi/node_modules/@earendil-works/pi-coding-agent"),
  lossless: versionOf("pi"),
};
const program = process.env.OPENCODE_BIN;
const [session, alone, lossless, file] = await Promise.all([
  recordPi(),
  recordOldPart(false),
  recordOldPart(true),
  recordLargeFile(),
  program ? recordOpenCode(program) : undefined,
]);
// Not all at once: each of these is a real agent, and the computer has other work.
await Promise.all([
  recordInPi(output),
  recordSearches(output),
  program ? recordInOpenCode(program, output) : undefined,
]);
await recordCost(output);
const namesFile = join(here, "output/names.json");
const known = JSON.parse(
  existsSync(namesFile) ? readFileSync(namesFile, "utf8") : "{}",
) as Record<string, Names>;
const names = {
  pi: await namesInPi(),
  opencode: program ? await namesInOpenCode(program) : known.opencode,
};
files.set(namesFile, `${JSON.stringify(names, null, 2)}\n`);
const recording: Recording = {
  versions,
  window: WINDOW,
  ...session,
  twice: { alone, lossless },
  largeFile: file,
};
files.set(
  join(here, "../docs/pages/_home/recording.json"),
  `${JSON.stringify(recording, null, 2)}\n`,
);

/** The formatter of this repo lays JSON out in its own way, so only what it says counts. */
const isSame = (path: string, before: string, text: string): boolean =>
  before === text ||
  (path.endsWith(".json") &&
    before !== "" &&
    JSON.stringify(JSON.parse(before)) === JSON.stringify(JSON.parse(text)));

const others: string[] = [];
for (const [path, text] of files) {
  if (text.includes(homedir()))
    throw new Error(`${path} has a folder of this computer in it`);
  let before = "";
  try {
    before = readFileSync(path, "utf8");
  } catch {}
  if (isSame(path, before, text)) continue;
  others.push(path.slice(join(here, "..").length + 1));
  if (isCheck) continue;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const what = `Pi ${versions.pi}${program ? " and OpenCode" : ", without OpenCode"}`;
console.log(
  `record: ${files.size} files from ${what}, ${others.length} different`,
);
if (isCheck && others.length > 0) {
  console.error(
    others.map((path) => `record: another output for ${path}`).join("\n"),
  );
  process.exit(1);
}
