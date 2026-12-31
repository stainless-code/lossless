/** The situations of the guides, each played in the real program in a home of its own. */
import {
  mkdirSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  grepView,
  LcmStore,
  redactSecrets,
  runCompaction,
} from "../../packages/core/dist/index.mjs";
import { question, turns } from "./session/conversation.ts";
import { textOf } from "./session/model.ts";
import { startOpenCode } from "./session/opencode.ts";
import { makeHome, startPi } from "./session/pi.ts";
import type { Home } from "./session/pi.ts";
import { makeStable } from "./session/text.ts";

type Output = (path: string, text: string) => void;

function openStore({ home }: Home): LcmStore {
  const folder = join(home, ".pi/agent/lcm");
  const name = readdirSync(folder).find((file) => file.endsWith(".db"))!;
  return new LcmStore(join(folder, name), { queryOnly: true });
}

export async function recordInPi(output: Output): Promise<void> {
  await Promise.all([
    recordCare(output),
    recordFailure(output),
    recordNoisy(output),
  ]);
}

/** Back up, take along, clean up. */
async function recordCare(output: Output): Promise<void> {
  const place = makeHome();
  const stable = makeStable(place);
  const say = async (command: string, name: string): Promise<void> => {
    output(`pi/${name}.txt`, stable(await pi.run(command)));
  };
  let pi = await startPi(place, { lossless: true });
  try {
    await say("/lcm status", "no-store");
    for (const { user } of turns.slice(0, 2)) await pi.say(user);
    await say("/lcm backup", "backup");
    await say("/lcm export tea-shop.jsonl", "export");
    await say("/lcm migrate", "migrate");
    await say("/lcm heal", "heal-nothing");
    await say("/lcm gc", "gc-nothing");
    await pi.stop();

    // On another computer: a session that hasn't said anything.
    pi = await startPi(place, { lossless: true });
    await say("/lcm import tea-shop.jsonl", "import");
    await pi.say(turns[2]!.user);
    await pi.stop();

    // One of the two session files goes, and its store is left over.
    const sessions = join(place.home, ".pi/agent/sessions");
    const [oldest] = readdirSync(sessions, {
      recursive: true,
      encoding: "utf8",
    })
      .filter((file) => file.endsWith(".jsonl"))
      .sort();
    rmSync(join(sessions, oldest!));
    // A store that was used today is kept, so these get older.
    const stores = join(place.home, ".pi/agent/lcm");
    const lastWeek = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    for (const file of readdirSync(stores)) {
      utimesSync(join(stores, file), lastWeek, lastWeek);
    }
    pi = await startPi(place, { lossless: true });
    await pi.say(turns[3]!.user);
    await say("/lcm gc --apply", "gc-no-list");
    await say("/lcm gc", "gc");
    await say("/lcm gc --apply", "gc-apply");
  } finally {
    await pi.stop();
    place.remove();
  }
}

/**
 * Up to 0.1.13, cut text took the place of a summary that no model wrote. The engine still
 * does that when nobody forbids it, so this leaves a store as those versions did.
 */
async function cutAsBefore({ home }: Home): Promise<void> {
  const folder = join(home, ".pi/agent/lcm");
  const name = readdirSync(folder).find((file) => file.endsWith(".db"))!;
  const store = new LcmStore(join(folder, name));
  const { token } = store.openRun();
  const old = store.allMessages().slice(0, 24);
  await runCompaction(store.forRun(token), { span: old }, async () => "");
  store.commitRun(token);
  store.close();
}

/** The model writes no summaries for a while, and then it does. */
async function recordFailure(output: Output): Promise<void> {
  const place = makeHome();
  const stable = makeStable(place);
  let pi = await startPi(place, { lossless: true });
  const memories = (): string[] =>
    pi.model.requests
      .filter(({ kind }) => kind === "session")
      .flatMap(({ messages }) => messages.map(textOf))
      .filter((text) => text.startsWith("[LCM session memory"));
  try {
    pi.model.mood.failsAtSummaries = true;
    for (const { user } of turns) await pi.say(user);
    if (memories().length > 0)
      throw new Error("Pi: something was replaced without a summary");
    await pi.stop();
    await cutAsBefore(place);

    pi = await startPi(place, { lossless: true, isContinued: true });
    const status = await pi.run("/lcm status");
    // Pi says it when the session is opened, and the status says it again.
    const told = status
      .split("\n")
      .filter((line) => /only cut text/u.test(line));
    if (told.length !== 2) throw new Error("Pi: the cuts aren't told twice");
    output("pi/cut-status.txt", stable(told[1]!));
    await pi.say(question.user);
    const [, cut] =
      /(\[lcm:summary #\d+[^\n]*\n\[lcm:truncated\][\s\S]{0,260})/u.exec(
        memories().at(-1) ?? "",
      ) ?? [];
    if (!cut) throw new Error("Pi: no summary was cut");
    output("pi/cut-off.txt", `${stable(cut)}…`);
    output("pi/heal.txt", stable(await pi.run("/lcm heal")));
    output("pi/heal-apply.txt", stable(await pi.run("/lcm heal --apply")));
  } finally {
    await pi.stop();
    place.remove();
  }
}

/** What a summary has in the place of a tool that no model has to read. */
async function recordNoisy(output: Output): Promise<void> {
  const place = makeHome();
  const stable = makeStable(place);
  mkdirSync(join(place.home, ".pi/agent"), { recursive: true });
  writeFileSync(
    join(place.home, ".pi/agent/lcm.json"),
    '{ "mechanicalTools": ["read"] }',
  );
  const pi = await startPi(place, { lossless: true });
  try {
    for (const { user } of turns) await pi.say(user);
  } finally {
    await pi.stop();
  }
  const store = openStore(place);
  const skipped = store
    .allSummaries()
    .find(({ text }) =>
      /^\[lcm:truncated\]\n[\s\S]*\[toolResult\]/u.test(text),
    );
  store.close();
  place.remove();
  if (!skipped) throw new Error("Pi: every summary was written by a model");
  output("pi/noisy.txt", `${stable(skipped.text.slice(0, 330))}…`);
}

/** What finds something and what doesn't. The search is the one behind `lcm_grep`. */
export async function recordSearches(output: Output): Promise<void> {
  const place = makeHome();
  const pi = await startPi(place, { lossless: true });
  try {
    for (const { user } of turns.slice(0, 3)) await pi.say(user);
  } finally {
    await pi.stop();
  }
  const store = openStore(place);
  const stable = makeStable(place);
  const lines = [
    "staging port",
    "which port did we choose for staging",
    '"old shop"',
    "staging OR refund",
    "refund*",
  ].map((query) => {
    const { text } = grepView(store, redactSecrets, { query, role: "user" });
    const [found = "", ...hits] = stable(text).split("\n");
    return [`${query}`, ...(hits.length > 0 ? hits : [found])].join("\n  ");
  });
  output("pi/searches.txt", lines.join("\n"));
  store.close();
  place.remove();
}

/** One invented key of each kind, put together from pieces: none was ever valid. */
export const secrets: readonly (readonly [kind: string, text: string])[] = [
  ["OpenAI, Anthropic, OpenRouter", `sk-ant-${"a1b2c3d4".repeat(3)}`],
  ["GitHub", `ghp_${"A1b2C3d4".repeat(4)}`],
  ["GitLab", `glpat-${"Abc12".repeat(4)}`],
  ["AWS access key", `AKIA${"ABC1".repeat(4)}`],
  ["Slack", `xoxb-${"1234".repeat(3)}-${"abc".repeat(4)}`],
  ["Google", `AIza${"Ab1-".repeat(9)}`],
  ["Stripe", `sk_live_${"Abc12".repeat(5)}`],
  ["npm", `npm_${"a1B2c3D4".repeat(4)}`],
  ["Bearer token", `Authorization: Bearer ${"abc123DEF".repeat(3)}`],
  ["Basic login", "Authorization: Basic YWRtaW46U3VwM3JTZWNyZXQ5OQ=="],
  [
    "JSON web token",
    `eyJhbGciOiJI.${"eyJzdWIiOi".repeat(2)}.${"SflKxwRJSM".repeat(2)}`,
  ],
  ["Password in an address", "postgres://shop:Sup3rSecret99@db.example/tea"],
  ["Variable in an .env file", "DATABASE_PASSWORD=correcthorsebattery"],
  ["Variable with fewer than 8 characters", "DATABASE_PASSWORD=Sup3rPw"],
  ["Variable with spaces in quotes", 'DATABASE_PASSWORD="correct horse 99"'],
  [
    "Variable with a dot near its beginning",
    "DATABASE_PASSWORD=Sup3r.Secret99",
  ],
  ["Variable with another name", "DB_PASS=Sup3rSecret99"],
  ["YAML with a digit", "POSTGRES_PASSWORD: Sup3rSecret99"],
  ["YAML without a digit", "POSTGRES_PASSWORD: correcthorsebattery"],
  ["Password in a sentence", "the password is Tr0ub4dor3"],
  ["Password in a setting, without a digit", "password: correcthorsebattery"],
  ["Card number", "4242 4242 4242 4242"],
];

export async function recordInOpenCode(
  program: string,
  output: Output,
): Promise<void> {
  const place = makeHome();
  const stable = makeStable(place);
  const opencode = await startOpenCode(place, program);
  try {
    for (const { user } of turns.slice(0, 2)) await opencode.say(user);
    for (const [command, text, name] of [
      ["lossless-backup", "", "backup"],
      ["lossless-export", "tea-shop.jsonl", "export"],
      ["lossless-gc", "", "gc-nothing"],
      ["lossless-heal", "", "heal-nothing"],
      ["lossless-migrate", "", "migrate"],
      ["lossless-pass", "", "pass"],
    ] as const) {
      output(`opencode/${name}.txt`, stable(await opencode.run(command, text)));
    }
  } finally {
    await opencode.stop();
    place.remove();
  }
}

/** Which kinds are masked, as a page can show them. */
export const masked = (): string =>
  secrets
    .map(
      ([kind, text]) =>
        `${redactSecrets(text) === text ? "not masked" : "masked    "}  ${kind}`,
    )
    .join("\n");

if (import.meta.main) writeFileSync(1, `${masked()}\n`);
