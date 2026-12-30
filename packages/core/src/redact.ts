/** What stands in place of a secret. */
export const MASK = "[REDACTED]";
const REDACTED = MASK;

/** Where a key can begin: not in the middle of a word. The `n` of an escaped
 * line break, the end of a `%3D` or of a terminal colour is no word, and an
 * underscore does not hide a key either. */
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrtbfv]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}|\[[0-9;]{1,9}m))`;

/** The rest of a key: up to the end of a word where there is one, so that a dash
 * does not take the beginning of the next key along. Every length has an upper
 * end: the engine keeps a note per repeat and throws when one run of several
 * megabytes fills its memory. */
function run(characters: string, atLeast: number): string {
  const all = `${characters}{${atLeast},4096}`;
  return `(?:${all}\\b|${all})`;
}

/** A key with a fixed beginning, as beginning and rest, or a pattern of its own. */
type KeyShape = readonly [beginning: string, rest: string] | RegExp;

/** What version 0.1.6 knew, in its order. */
const KNOWN: readonly KeyShape[] = [
  // OpenAI, Anthropic, OpenRouter
  ["sk-", run("[A-Za-z0-9_-]", 16)],
  // GitHub
  ["gh[pousr]_", run("[A-Za-z0-9]", 20)],
  ["github_pat_", run("[A-Za-z0-9_]", 20)],
  // AWS
  ["AKIA", "[0-9A-Z]{16}(?![0-9A-Z])"],
  // Slack
  ["xox[abprs]-", run("[A-Za-z0-9-]", 10)],
  // Google API keys
  ["AIza", run("[0-9A-Za-z_-]", 30)],
  /Bearer\s+[A-Za-z0-9._~+/=-]{16,65536}/gi,
  // npm
  ["npm_", run("[A-Za-z0-9]", 20)],
  // Google OAuth access and refresh tokens
  [String.raw`ya29\.`, String.raw`[A-Za-z0-9._-]{20,4096}\b`],
  ["1//0", run("[A-Za-z0-9_-]", 20)],
];

const ADDED: readonly KeyShape[] = [
  // `ASIA` starts words too, so a temporary key of AWS has to hold a digit.
  ["ASIA", "(?=[A-Z]{0,15}[0-9])[0-9A-Z]{16}(?![0-9A-Z])"],
  // Stripe secret and restricted keys, webhook secrets. A `pk_` key is public.
  ["[sr]k_(?:org_)?(?:live|test)_", run("[A-Za-z0-9]", 10)],
  ["whsec_", run("[A-Za-z0-9+/]", 16)],
  // GitLab
  [
    "gl(?:pat|dt|rt|cbt|ptt|ft|soat|imt|agent|oas|ffct)-",
    String.raw`[A-Za-z0-9_-]{16,4096}(?:\.[A-Za-z0-9_-]{1,64}){0,4}`,
  ],
];

/** Three base64url parts, the first of them a JSON object. Without the last two,
 * the first is matched all the same and stays: so a long line of `eyJ-` is read
 * once and not once per `eyJ`. */
const JWT: KeyShape = [
  "eyJ",
  String.raw`[A-Za-z0-9_-]{8,65536}(\.[A-Za-z0-9_-]{8,65536}\.[A-Za-z0-9_-]{8,65536})?`,
];

/** First at the word boundary that 0.1.6 used, then at every place where a key can
 * begin. The beginning stands before the look behind it, because the engine finds
 * plain letters fast. */
function atWord(shape: KeyShape): RegExp {
  if (shape instanceof RegExp) return shape;
  const [beginning, rest] = shape;
  return new RegExp(String.raw`\b${beginning}${rest}`, "g");
}

function anywhere(shape: KeyShape): RegExp {
  if (shape instanceof RegExp) return shape;
  const [beginning, rest] = shape;
  return new RegExp(`${beginning}(?<=${START}${beginning})${rest}`, "g");
}

const KNOWN_AT_WORD = KNOWN.map(atWord);
const JWT_AT_WORD = atWord(JWT);
const KEYS_ANYWHERE = [...KNOWN, ...ADDED].map(anywhere);
const JWT_ANYWHERE = anywhere(JWT);

function maskJwt(match: string, rest: string | undefined): string {
  return rest === undefined ? match : REDACTED;
}

/** The name of an assignment that holds a secret, as one whole word. A pattern
 * that looks for `key` anywhere reads a long word once per `key` in it. */
const NAME = String.raw`(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*?(?:key|token|secret|password|passwd|credential))[A-Za-z0-9_-]+`;

/** A quoted value is a literal, so either separator is safe. The quotes can be
 * escaped, the way a stored payload holds them. */
const QUOTED_ASSIGNMENT = new RegExp(
  String.raw`(${NAME}(?:\\{0,3}["'])?\s*[:=]\s*\\{0,3}["'])((?:\\(?!\\{0,3}["'])|[^\s"'\\]){8,65536})`,
  "gi",
);

/** A bare value must be one unbroken run of credential characters, so code
 * punctuation stops the match before an expression like `items.reduce(` does. */
const BARE_ASSIGNMENT = new RegExp(
  String.raw`(${NAME}["']?\s*[:=]\s*)([A-Za-z0-9_+/\-@#$%^&*!~]{8,65536})`,
  "gi",
);

/** `DB_PASSWORD=a,b`: only an env file writes a value like this, so a comma
 * belongs to it, unless the next assignment of a list follows. */
const ENV_ASSIGNMENT =
  /(?<![A-Za-z0-9_-])((?=[A-Z0-9_]*?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL))[A-Z0-9_]+=)((?:[A-Za-z0-9_+/\-@#$%^&*!~]|,(?![A-Za-z0-9_.-]*=)){8,65536})/g;

/** `scheme://name:password@host`. The name can be empty, as in Redis addresses.
 * The password goes up to the last `@` before the path, the query or the
 * fragment. One that holds a `?` or a `#` itself goes on to the next `@`, unless
 * it starts like a port. An image digest (`node:20@sha256:…`) is no host. */
const URL_PASSWORD =
  /(:\/\/(?!\[)[^\s:@/?#"'`]*:)(?!\d{1,5}[?#&;|)<>\]}\\])((?:[^\s/?#"'`]{0,256}[?#]){0,16}?[^\s/?#"'`]{1,1024})(?=@(?!sha\d+:))/g;

/** A variable or a word that stands for the password, not the password. */
const PLACEHOLDER = /^(?:[$<{%*]|(?:password|passwd|pass|pwd)\]?$)/i;

const BASIC = /(Basic\s+)([A-Za-z0-9+/]{4,65536}={0,2})/gi;

/** Basic credentials are `name:password` in base64, and the name can be empty. A
 * word decodes to bytes that are no text. */
function isBasicCredential(value: string): boolean {
  const decoded = Buffer.from(value, "base64").toString("utf8");
  return /^[^\p{Cc}\uFFFD]*:(?:[^\p{Cc}\uFFFD]{3}|[^\p{Cc}\uFFFD]{0,2}$)/u.test(decoded);
}

/** `ENV_KEY=value`, the way an env file or shell export writes it: code assigns
 * as `key = value`, so the missing space separates the two. */
function isEnvAssignment(prefix: string): boolean {
  return /[^\s]=["']?\s*$/.test(prefix);
}

/** A generated key carries a digit; a config string, a model id, a file path
 * and a bare identifier do not, which keeps the pattern off them. */
function hasDigit(value: string): boolean {
  return /[0-9]/.test(value);
}

function maskAssignment(match: string, prefix: string, value: string): string {
  return isEnvAssignment(prefix) || hasDigit(value) ? `${prefix}${REDACTED}` : match;
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

/** What follows a begin line whose end line is missing: long runs of base64,
 * with line breaks, line numbers or quotes between them, and a last short run
 * where the text was cut. */
const PEM_REST =
  /(?:\s|\\[nr])*(?:(?:Proc-Type|DEK-Info|Version|Comment): [^\n\\]{0,200}(?:\\r)?(?:\n|\\n))*(?:(?:\\[nr]|[^A-Za-z0-9+/=]|\d{1,6}(?![A-Za-z0-9+/=])){0,24}[A-Za-z0-9+/=]{24,65536}){1,2000}(?:(?:\\[nr]|[^A-Za-z0-9+/=]){1,8}[A-Za-z0-9+/=]{1,23}(?=\s*(?:$|…)))?/y;

/** Mask private keys that have an end line, or those that have none. Both markers
 * are walked once, so a text full of begin lines costs its length. */
function maskPrivateKeys(text: string, which: "whole" | "cut off"): string {
  if (!text.includes("-----BEGIN ")) return text;
  let out = "";
  let from = 0;
  let end: RegExpExecArray | null | undefined;
  for (const begin of text.matchAll(PEM_BEGIN)) {
    if (begin.index < from) continue;
    const body = begin.index + begin[0].length;
    if (end === undefined || (end !== null && end.index < body)) {
      PEM_END.lastIndex = body;
      end = PEM_END.exec(text);
    }
    PEM_REST.lastIndex = body;
    if ((which === "whole") !== Boolean(end)) continue;
    const to = end ? end.index + end[0].length : body + (PEM_REST.exec(text)?.[0].length ?? 0);
    if (to === body) continue;
    out += text.slice(from, begin.index) + REDACTED;
    from = to;
  }
  return out + text.slice(from);
}

/** Redactor that re-reads the flag on every call, so a cockpit toggle takes
 * effect immediately: a getter, because patchConfig replaces the config object
 * and closing over it would pin the session-start value. */
export function makeRedact(getConfig: () => { redactSecrets?: boolean }): (text: string) => string {
  return (text: string): string =>
    getConfig().redactSecrets === false ? text : redactSecrets(text);
}

/** What 0.1.6 masked comes first and in its order, so that no newer rule takes the
 * beginning of a key away from an older one. Every step reads the text a fixed
 * number of times, whatever it holds: tool results of a megabyte come through here
 * while the agent waits. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of KNOWN_AT_WORD) out = out.replace(pattern, REDACTED);
  out = maskPrivateKeys(out, "whole")
    .replace(JWT_AT_WORD, maskJwt)
    .replace(QUOTED_ASSIGNMENT, maskAssignment)
    .replace(BARE_ASSIGNMENT, maskAssignment);
  for (const pattern of KEYS_ANYWHERE) out = out.replace(pattern, REDACTED);
  return maskPrivateKeys(out, "cut off")
    .replace(JWT_ANYWHERE, maskJwt)
    .replace(URL_PASSWORD, (match, prefix: string, value: string) =>
      PLACEHOLDER.test(value) ? match : `${prefix}${REDACTED}`,
    )
    .replace(BASIC, (match, prefix: string, value: string) =>
      isBasicCredential(value) ? `${prefix}${REDACTED}` : match,
    )
    .replace(ENV_ASSIGNMENT, maskAssignment);
}

/** The text of an error, short enough for a log or an answer. Providers quote
 * what they were sent, and a key that is cut before the mask is one no pattern
 * knows. */
export function errorText(error: unknown, limit = 300, redact = redactSecrets): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(0, limit);
}
