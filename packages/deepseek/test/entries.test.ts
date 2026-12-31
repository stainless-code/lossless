import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import { mechanicalToolNameOf } from "lossless-core";
import { expect, test } from "vite-plus/test";

import { entryOf, entryReader } from "../src/entries.ts";

function event(type: string, message: object, surfaceOp: unknown = "append"): SessionEvent {
  const data = type === "user/message" ? message : { turn: 1, step: 1, message };
  return { type, seq: 7, time: 1234, data, surfaceOp } as unknown as SessionEvent;
}

const text = (value: string): ContentBlock => ({ type: "text", text: value });
const user = (content: ContentBlock[], kind = "user") =>
  event("user/message", { id: "u", role: "user", source: { kind }, content });
const assistant = (content: ContentBlock[]) =>
  event("assistant/message", { id: "a", role: "assistant", source: { kind: "model" }, content });
const result = (callId: string, content: ContentBlock[], isError = false) =>
  event("tool/result", {
    id: "r",
    role: "tool",
    source: { kind: "tool", callId },
    toolCallId: callId,
    content,
    isError,
  });

test("a message is stored under its own id, with its text and its time", () => {
  expect(entryOf(user([text("hello\n"), text("there")]), new Map())).toEqual({
    entryId: "u",
    role: "user",
    text: "hello\n\nthere",
    timestamp: 1234,
  });
});

test("a note of the harness in a user message is not the user speaking", () => {
  expect(entryOf(user([text("read AGENTS.md")], "agent-instructions"), new Map())?.role).toBe(
    "custom",
  );
});

test("a tool result names its tool, also for the engine, and says that it failed", () => {
  const names = new Map<string, string>();
  const call = { type: "tool-call", id: "c1", name: "bash", arguments: '{"a":1}' } as ContentBlock;
  const asked = entryOf(assistant([text("I look."), call]), names);
  expect(asked?.text).toBe('I look.\ntool-call: bash {"a":1}');
  const good = entryOf(result("c1", [text("done")]), names);
  expect(good).toMatchObject({ role: "toolResult", text: "[tool:bash]\ndone" });
  expect(mechanicalToolNameOf(good!)).toBe("bash");
  const bad = entryOf(result("c1", [text("no")], true), names);
  expect(bad?.text).toBe("[tool:bash] failed\nno");
  expect(mechanicalToolNameOf(bad!)).toBe("bash");
});

test("a tool result without text and without a known call still has a row", () => {
  expect(entryOf(result("c9", []), new Map())?.text).toBe("[tool:unknown]\n");
});

test("images and files are named beside the text, in the order of the message", () => {
  const image = {
    type: "image",
    attachment: {
      attachmentId: "att-1",
      mediaType: "image/png",
      bytes: 12,
      width: 3,
      height: 4,
      name: "plan.png",
    },
  } as unknown as ContentBlock;
  const file = {
    type: "file",
    attachment: { attachmentId: "att-2", bytes: 5, name: "notes.txt" },
  } as unknown as ContentBlock;
  expect(entryOf(user([text("see"), image, file, text("both")]), new Map())?.text).toBe(
    "see\n[image plan.png: image/png, 3x4, 12 bytes, att-1]\n[file notes.txt: 5 bytes, att-2]\nboth",
  );
});

test("reasoning stays out, and a message of nothing else has no row", () => {
  const reasoning: ContentBlock = { type: "reasoning", text: "hmm" };
  expect(entryOf(assistant([reasoning, text("yes")]), new Map())?.text).toBe("yes");
  expect(entryOf(assistant([reasoning]), new Map())).toBeUndefined();
  expect(entryOf(user([text("  \n")]), new Map())).toBeUndefined();
});

test("a kind of content that another plugin adds is named, not lost and not fatal", () => {
  const block = { type: "drawing" } as unknown as ContentBlock;
  expect(entryOf(user([block]), new Map())?.text).toBe("[drawing]");
});

test("what repeats stored messages and what is no message gives no row", () => {
  const replace = { op: "replace", startSeq: 1, endSeq: 6 };
  const checkpoint = {
    id: "s",
    role: "user",
    source: { kind: "compaction" },
    content: [text("sum")],
  };
  expect(entryOf(event("user/message", checkpoint, replace), new Map())).toBeUndefined();
  const system = {
    id: "p",
    role: "system",
    source: { kind: "system-prompt" },
    content: [text("be")],
  };
  expect(entryOf(event("system/message", system), new Map())).toBeUndefined();
  expect(entryOf(event("turn/start", {}, undefined), new Map())).toBeUndefined();
});

test("one event that cannot be read costs only itself, and each kind of trouble is told once", () => {
  const reader = entryReader();
  let seq = 0;
  const say = (id: unknown, more: object = {}): SessionEvent => {
    const message = { id, role: "user", source: { kind: "user" }, content: [text("x")], ...more };
    return Object.assign({}, event("user/message", message), { seq: (seq += 1) });
  };
  const first = say("a");
  expect(reader.read(first)?.entryId).toBe("a");
  // Again, because its page could not be stored.
  expect(reader.read(first)?.entryId).toBe("a");
  expect(reader.problems.size).toBe(0);
  expect(reader.read(say("b", { content: undefined }))).toBeUndefined();
  expect(reader.read(say(undefined))).toBeUndefined();
  expect(reader.read(say("a"))).toBeUndefined();
  expect(reader.read(say("c"))?.entryId).toBe("c");
  const told = [...reader.problems].join("\n");
  expect(told).toContain("has no id");
  expect(told).toContain("same id");
  expect(reader.problems.size).toBe(3);
});

/** An event without the field that says where a message belongs. */
const without = (one: SessionEvent): SessionEvent =>
  Object.assign({}, one, { surfaceOp: undefined });

test("a harness that names things in another way is noticed", () => {
  const message = { id: "a", role: "user", source: { kind: "user" }, content: [text("x")] };
  const renamed = entryReader();
  for (let n = 0; n < 3; n += 1) {
    expect(renamed.read(without(event("user/message", message)))).toBeUndefined();
  }
  expect([...renamed.problems]).toHaveLength(1);
  const added = entryReader();
  expect(added.read(event("whisper/message", message))).toBeUndefined();
  expect([...added.problems][0]).toContain("whisper/message");
  const usual = entryReader();
  usual.read(without(event("turn/start", {})));
  usual.read(event("system/message", message));
  usual.read(event("user/message", message, { op: "replace", startSeq: 1, endSeq: 2 }));
  expect(usual.problems.size).toBe(0);
});
