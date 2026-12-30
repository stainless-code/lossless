import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vite-plus/test";

import { exportTranscript, grepView, LcmStore, runCompaction } from "../src/index.ts";

/** `node:sqlite` of Node 22 reads a text only up to its first NUL character. */
const TEXT = `HEAD\0TAIL ${"word ".repeat(400)}ENDE`;

function storeOf(path = ":memory:"): { store: LcmStore; id: number } {
  const store = new LcmStore(path);
  const add = (entryId: string, text: string) =>
    store.insertMessage({ entryId, role: "toolResult", text, tokens: 500, timestamp: 1 });
  add("e0", "before");
  const id = add("e1", TEXT);
  add("e2", "after");
  return { store, id };
}

test("text with a NUL: every way to read a message gives all of it", () => {
  const path = join(mkdtempSync(join(tmpdir(), "lcm-nul-")), "s.db");
  const made = storeOf(path);
  const file = { fileId: "f1", path: "/f", bytes: 1, sha256: "a", kind: "text", preview: "" };
  made.store.insertFile(file as never, "e1");
  made.store.linkMessageFile(made.id, "f1");
  made.store.close();
  // Also from a store that is only read.
  for (const store of [new LcmStore(path), new LcmStore(path, { queryOnly: true })]) {
    const id = store.messageByEntryId("e1")!.id;
    const ways: Record<string, string | undefined> = {
      messageByEntryId: store.messageByEntryId("e1")?.text,
      messagesByIds: store.messagesByIds([id])[0]?.text,
      messagesInSpan: store.messagesInSpan("e0", "e2")[1]?.text,
      uncoveredMessagesInSpan: store.uncoveredMessagesInSpan("e0", "e2")[1]?.text,
      allMessages: store.allMessages()[1]?.text,
      messagePage: store.messagePage(0, 10)[1]?.text,
      grep: store.grep("HEAD")[0]?.text,
      fileBody: store.fileBody("f1"),
    };
    for (const [name, text] of Object.entries(ways)) assert.equal(text, TEXT, name);
    assert.match(grepView(store, (text) => text, { pattern: "TAIL" }).text, /^\[e1 /m);
    assert.ok(exportTranscript(store).toJSONL().includes("ENDE"));
    store.close();
  }
});

test("text with a NUL: a summary is made from all of it, and is read whole itself", async () => {
  const { store, id } = storeOf();
  let asked = "";
  const span = store.allMessages().map(({ entryId, role, text }) => ({ entryId, role, text }));
  await runCompaction(store, { span, targetTokens: 10_000 }, async (...request) => {
    asked += JSON.stringify(request);
    return "a summary";
  });
  assert.ok(asked.includes("TAIL") && asked.includes("ENDE"));

  const input = {
    kind: "leaf" as const,
    text: "short\0rest",
    thoroughText: "long\0rest",
    tokens: 1,
    depth: 0,
    firstEntryId: "e1",
    lastEntryId: "e1",
    messageIds: [id],
  };
  const read = store.getSummary(store.insertSummary(input).id)!;
  assert.deepEqual([read.text, read.thoroughText], ["short\0rest", "long\0rest"]);
  const again = store.insertSummary(input);
  assert.equal(again.created ? "" : again.existingText, "short\0rest");
  store.close();
});
