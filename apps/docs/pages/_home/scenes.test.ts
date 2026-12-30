import assert from "node:assert/strict";
import { test } from "node:test";

import { founds, recording } from "./scenes";

const { answered, full } = recording.moments;

test("the old part was replaced at the default line, and the request got smaller", () => {
  assert.ok(full.tokens > recording.window * 0.7);
  assert.ok(answered.tokens < full.tokens / 2);
  assert.ok(answered.summaries.length > 0);
});

test("no summary has the words that somebody asks for, and the found message has", () => {
  for (const { line, summary, text, words } of founds) {
    assert.ok(text.includes(words));
    assert.ok(
      !recording.summaries.some((each) => each.text.includes(words)),
      words,
    );
    assert.ok(!answered.rows.includes(line), `${line} is still in the request`);
    const id = Number(summary?.slice(1));
    assert.ok(
      recording.summaries.find((each) => each.id === id)?.covers.includes(line),
    );
  }
});

test("both old parts of the comparison leave the port out", () => {
  for (const old of Object.values(recording.twice))
    assert.ok(!old.includes(founds[0]!.words));
});

test("each message is in the request or behind one summary", () => {
  const behind = recording.summaries
    .filter(({ id }) => answered.summaries.includes(id))
    .flatMap(({ covers }) => covers);
  const all = [...behind, ...answered.rows];
  assert.deepEqual(new Set(all).size, all.length);
  assert.deepEqual(all.length, recording.rows.length);
});
