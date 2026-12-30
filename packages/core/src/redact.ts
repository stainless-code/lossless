const REDACTED = "[REDACTED]";

/** Where a key can begin: not in the middle of a word. The `n` of an escaped
 * line break, the end of a `%3D` or of a terminal colour is no word, and an
 * underscore does not hide a key either. */
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrtbfv]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}|\[[0-9;]{1,9}m))`;

/** Every length has an upper end. The regex engine keeps a note per repeat and
 * throws when one run of several megabytes fills its memory. */
const PROVIDER_KEYS: readonly string[] = [
  // OpenAI, Anthropic, OpenRouter
  String.raw`sk-[A-Za-z0-9_-]{16,4096}`,
  // GitHub
  String.raw`gh[pousr]_[A-Za-z0-9]{20,4096}`,
  String.raw`github_pat_[A-Za-z0-9_]{20,4096}`,
  // AWS. `ASIA` starts words too, so a temporary key has to hold a digit.
  String.raw`AKIA[0-9A-Z]{16}(?![0-9A-Z])`,
  String.raw`ASIA(?=[A-Z]{0,15}[0-9])[0-9A-Z]{16}(?![0-9A-Z])`,
  // Slack
  String.raw`xox[abprs]-[A-Za-z0-9-]{10,4096}`,
  // Google: API keys, OAuth access and refresh tokens
  String.raw`AIza[0-9A-Za-z_-]{30,4096}`,
  String.raw`ya29\.[A-Za-z0-9._-]{20,4096}\b`,
  String.raw`1\/\/0[A-Za-z0-9_-]{20,4096}`,
  // npm
  String.raw`npm_[A-Za-z0-9]{20,4096}`,
  // Stripe secret and restricted keys, webhook secrets. A `pk_` key is public.
  String.raw`[sr]k_(?:org_)?(?:live|test)_[A-Za-z0-9]{10,4096}`,
  String.raw`whsec_[A-Za-z0-9+/]{16,4096}`,
  // GitLab
  String.raw`gl(?:pat|dt|rt|cbt|ptt|ft|soat|imt|agent|oas|ffct)-[A-Za-z0-9_-]{16,4096}(?:\.[A-Za-z0-9_-]{1,64}){0,4}`,
];
/** The first letters come before the look behind them, which is the slow part. */
const PROVIDER_KEY = new RegExp(`(?=[sgrAxywn1])${START}(?:${PROVIDER_KEYS.join("|")})`, "g");

const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]{16,65536}/gi;

/** Three base64url parts, the first of them a JSON object. The match takes whole
 * parts, so that a long line of `eyJ-` is read once and not once per `eyJ`. */
const THREE_PARTS =
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{11,65536}\.[A-Za-z0-9_-]{8,65536}\.[A-Za-z0-9_-]{8,65536}/g;
const JWT_HEAD = new RegExp(`${START}eyJ[A-Za-z0-9_-]{8}`);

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

/** Looks at a few characters before the match too: they say whether an `n` in
 * front of the token is an escaped line break. */
function maskJwt(match: string, at: number, text: string): string {
  const from = Math.max(0, at - 12);
  const head = JWT_HEAD.exec(text.slice(from, at + match.indexOf(".")));
  return head ? `${match.slice(0, from + head.index - at)}${REDACTED}` : match;
}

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

/** Mask private keys, end line or not. Both markers are walked once, so a text
 * full of begin lines costs its length. */
function maskPrivateKeys(text: string): string {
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

/** Every step reads the text a fixed number of times, whatever it holds: tool
 * results of a megabyte come through here while the agent waits. */
export function redactSecrets(text: string): string {
  return maskPrivateKeys(text)
    .replace(PROVIDER_KEY, REDACTED)
    .replace(BEARER, REDACTED)
    .replace(THREE_PARTS, maskJwt)
    .replace(URL_PASSWORD, (match, prefix: string, value: string) =>
      PLACEHOLDER.test(value) ? match : `${prefix}${REDACTED}`,
    )
    .replace(BASIC, (match, prefix: string, value: string) =>
      isBasicCredential(value) ? `${prefix}${REDACTED}` : match,
    )
    .replace(QUOTED_ASSIGNMENT, maskAssignment)
    .replace(BARE_ASSIGNMENT, maskAssignment)
    .replace(ENV_ASSIGNMENT, maskAssignment);
}
