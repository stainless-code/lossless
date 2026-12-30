import { MASK } from "./redact.ts";
import { FTS_PREFIX_CHARS, indexWouldFind } from "./store.ts";

/** What a search may know of a message that holds a masked secret: its text outside
 * the mask, and nothing else. The index has the whole text. So a match of the index
 * only says which messages to look at. Whether one is a result, and where it stands,
 * comes from its open text alone. Otherwise the answer changes with a right guess.
 *
 * That holds because every word of the open text is also in the whole text: what the
 * open text matches, the index has found, whatever the secret is. */

/** A letter that the query does not have, so that no word of it matches the place
 * of a secret, and no phrase reaches across. The index takes these as letters. */
export function signFor(query: string): string {
  let code = 0xe000;
  while (query.includes(String.fromCharCode(code))) code++;
  return String.fromCharCode(code).repeat(MASK.length);
}

/** The text with the sign in place of each secret. The word `REDACTED` is not in the
 * message, so a query must not find it either. A word that touches a secret grows
 * together with the sign, because the index can have the two as one word. */
export function openText(masked: string, sign: string): string {
  return masked.replaceAll(MASK, sign);
}

/** The open text of a message as far as the index has it, when the index would find a
 * query in it. */
export function matchingOpenText(
  pattern: string,
  text: string,
  masked: string,
): string | undefined {
  // A secret can hold several words, so distances differ from those in the index.
  if (/\bNEAR\b/.test(pattern.replace(/"(?:[^"]|"")*"/g, " "))) return undefined;
  const open = indexedPart(text, masked, openText(masked, signFor(pattern)));
  return indexWouldFind(pattern, open) ? open : undefined;
}

/** The index has only the beginning of a long text, up to a NUL character. Secrets
 * are mostly longer than their sign, so the open text is cut earlier by all they
 * can have lost, and at the end of a word. */
function indexedPart(text: string, masked: string, open: string): string {
  const nul = text.indexOf("\0");
  const end = nul === -1 ? FTS_PREFIX_CHARS : Math.min(nul, FTS_PREFIX_CHARS);
  if (text.length <= end) return open;
  const secrets = masked.split(MASK).length - 1;
  const lost = Math.max(0, text.length - masked.length + secrets * MASK.length);
  return open.slice(0, Math.max(0, end - lost)).replace(/\S+$/, "");
}
