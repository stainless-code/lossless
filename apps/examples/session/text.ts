/** Makes what a program printed fit for a page: the same each time, and only what matters. */
import { createHash } from "node:crypto";

import type { Home } from "./pi.ts";

/** Ids, times and folders are others each time. These stand in for them. */
export function makeStable({ home }: Home): (text: string) => string {
  const seen = new Map<string, string>();
  const same = (length: number) => (found: string) => {
    const known = seen.get(found);
    if (known) return known;
    const next = createHash("sha256")
      .update(`id ${seen.size}`)
      .digest("hex")
      .slice(0, length);
    seen.set(found, next);
    return next;
  };
  const session = same(16);
  const entry = same(8);
  const message = same(12);
  return (text) =>
    text
      .replaceAll(`/private${home}`, "~")
      .replaceAll(home, "~")
      // Pi names a folder after the path of the project, and a file after its session.
      .replaceAll(/--[\w-]+-tea-shop--/gu, "--Users-ada-tea-shop--")
      .replaceAll(/(?<=Z_)[0-9a-f-]{36}(?=\.jsonl)/gu, message)
      .replaceAll(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gu, message)
      .replaceAll(/\b[0-9a-f]{16}\b/gu, session)
      .replaceAll(/\b(?=[0-9a-f]*\d)[0-9a-f]{8}\b/gu, entry)
      .replaceAll(/\bmsg_\w{26}/gu, (id) => `msg_${message(id)}`)
      .replaceAll(
        /\d{4}-\d\d-\d\d([ T])\d\d:\d\d(:\d\d\.\d+Z)?/gu,
        "2026-12-30$114:05$2",
      )
      .replaceAll(
        /\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z/gu,
        "2026-12-30T14-05-00-000Z",
      )
      // Also without a time, as a search over sessions names it.
      .replaceAll(/\b\d{4}-\d\d-\d\d(?!\d)/gu, "2026-12-30")
      .replaceAll(/\bnode v[\d.]+, \w+\/\w+/gu, "node …, …")
      .replaceAll(/\b\d+ ?ms\b/gu, "40 ms");
}

/** Only the lines that a page explains, with a mark where some are left out. */
export function only(text: string, wanted: readonly RegExp[]): string {
  const shown: string[] = [];
  for (const line of text.trimEnd().split("\n")) {
    if (wanted.some((pattern) => pattern.test(line))) shown.push(line);
    else if (shown.at(-1) !== "…") shown.push("…");
  }
  for (const pattern of wanted) {
    if (!shown.some((line) => pattern.test(line)))
      throw new Error(`no line for ${pattern}`);
  }
  return shown.join("\n");
}

/** One mark for the long lines that say which part of a message no model has read. */
export const withoutUnread = (text: string): string =>
  text.replaceAll(/(?:^\[lcm:not-read [^\n]*\]\n?)+/gmu, (lines) =>
    lines.endsWith("\n") ? "…\n" : "…",
  );
