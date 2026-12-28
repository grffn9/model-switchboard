/** Slack, GitLab and npm forms skip stand-ins of one case, such as glpat-your-token-goes-here. */
const PATTERNS: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/],
  ["API key", /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{20,}\b/],
  ["API key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{30,}\b/],
  ["AWS key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ["Slack token", /\b(?:xox[a-z]|xapp)-(?!(?:[a-z-]{16}|[A-Z-]{16}))[A-Za-z0-9%-]{16}/],
  [
    "GitLab token",
    /\bgl(?:pat|oas|dt|rt|rtr|cbt|ptt|ft|imt|agent|wt|soat|ffct)-(?!(?:[a-z_-]{20}|[A-Z_-]{20}))[A-Za-z0-9_-]{20}/,
  ],
  ["npm token", /\bnpm_(?!(?:[a-z]{36}|[A-Z]{36}))[A-Za-z0-9]{36}/],
  ["access token", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ["SSN", /\b\d{3}-\d{2}-\d{4}\b/],
];

/**
 * A name that ends in a credential word, then `:` or `=`: DB_PASSWORD=, "client_secret": and
 * password: string =. Comparisons and arrows aren't assignments. A value may start on the next
 * line after a colon only, since `NAME=` with nothing after it is an empty .env entry. The value is
 * a bounded lookahead, so a long line of these stays linear and none hides the next. The first group
 * holds the words that also have everyday meanings, such as "token"; "compass" isn't a "pass".
 */
const ASSIGNMENT = new RegExp(
  [
    /(?:password|passwd|pwd|secret|api[_-]?key|(token|(?:(?<![a-z])|(?<=db))pass|(?<=[a-z])(?-i:Pass)|(?:encryption|signing|private|access|master|auth)[_-]?key))/,
    /(?:[_-]?(?:access|key|base|value|prod|staging|dev|test|live)){0,3}(?:[_-]?\d{1,3})?/,
    /\\?["'`]?\]?/,
    /(?:\s*:\s*str(?:ing)?(?=\s*=))?/,
    /\s*(?::=?|=)(?!(?:==?|>)[\s"'`])(?:(?<=:)\s*|[^\S\r\n]*)/,
    /(?=(?:\\?(["'`]))?([^\r\n]{1,200}))/,
  ]
    .map((part) => part.source)
    .join(""),
  "gi",
);

/** Unquoted values that are a type, a keyword or a description rather than a credential. */
const PLAIN_WORD =
  /^(?:string|str|number|boolean|bool|bytes|text|varchar|object|any|unknown|never|null|none|nil|undefined|true|false|optional|required|await|SecretStr)(?:$|[|?[<&(;,)}\]])/i;

/** Unquoted values that are code: a property, a call, a nested object, or another variable. */
const CODE = [
  /^(?:process|import|os|req|request|res|response|this|self|config|options|opts|props|settings|env|ctx|args|params|body|form|event|secrets|vars|z|joi|yup)\??[.[]/i,
  /^(?:get|read|load|fetch|create|generate|hash|encrypt|decrypt|find|require|prompt|input)\w*\(/i,
  /^(?:\{["'{}]|\[["'{\]])/,
  /^(?:[a-z]+(?:Password|Secret|ApiKey)|password|passwd|pwd|secret|apiKey|api_key)$/,
];

/** Unquoted values that are code or a setting when the name is an everyday word. */
const EVERYDAY_VALUE = [
  /^(?:read|write)$/i,
  /^\{?[a-z_$]+(?:\??\.[a-z_$]+)+(?:[([}]|$)/i,
  /^[a-z_$]+[([]/i,
  /^(?:[a-z]+(?:Token|Pass|Key)|(?:[a-z]+_)*(?:token|pass|key))$/,
];

/** Whole values that stand in for a credential: ${NAME}, $NAME, <your-key> and ****. */
const PLACEHOLDER = /^(?:\$\{\{?\s*[\w.]+\s*\}?\}|\$[A-Z_][A-Z0-9_]*|<[^<>]*>|\*+)$/;

/**
 * The password in scheme://user:password@host. It can't contain a slash, so no two matches scan the
 * same text and the search stays linear.
 */
const URL_PASSWORD = /:\/\/[^\s/?#@:"'`]*:([^\s/?#"'`]+)@/g;

/** URL passwords that stand in for one: the word itself, {password} and ${encode(password)}. */
const URL_PLACEHOLDER = /^(?:password|passwd|pass|pwd|secret|token|\$?\{[\w.()]+\})$/i;

function isCredential(quote: string | undefined, rest: string): boolean {
  if (quote) {
    const value = rest.split(quote, 1)[0]!.replace(/\\$/, "");
    return value.length >= 4 && !PLACEHOLDER.test(value);
  }
  const value = rest.split(/\s/, 1)[0]!;
  // A plain word ending in a colon is the next key, as in YAML.
  if (value.length < 4 || /^[a-z_]+:$/i.test(value) || PLACEHOLDER.test(value)) return false;
  const bare = value.replace(/[;,)\]}]{1,200}$/, "");
  if (PLACEHOLDER.test(bare)) return false;
  return !PLAIN_WORD.test(value) && !CODE.some((pattern) => pattern.test(bare));
}

/** Whether an everyday word, such as "token" or "pass", is being used for something else. */
function isEverydayUse(text: string, match: RegExpExecArray): boolean {
  const [assignment, word, quote, rest] = match;
  if (!word || quote) return false;
  const value = rest!.split(/\s/, 1)[0]!.replace(/[;,)\]}]{1,200}$/, "");
  // A count, as in max_token: 4096.
  if (/^token$/i.test(word) && /^\d+$/.test(value)) return true;
  // A .env entry, such as TOKEN=, holds a value rather than code or prose.
  if (/^[A-Z_\d]+=/.test(assignment)) return false;
  if (EVERYDAY_VALUE.some((pattern) => pattern.test(value))) return true;
  // On its own the word may be prose, as in "first pass: check it".
  const named = /[\w-]/.test(text[match.index - 1] ?? "");
  return !named && !(/\d/.test(value) && /\D/.test(value));
}

/** In doubt this says yes: a flagged prompt only narrows the choice of models. */
function hasPassword(text: string): boolean {
  for (const match of text.matchAll(ASSIGNMENT)) {
    if (isCredential(match[2], match[3]!) && !isEverydayUse(text, match)) return true;
  }
  for (const [, value] of text.matchAll(URL_PASSWORD)) {
    if (value!.length >= 4 && !PLACEHOLDER.test(value!) && !URL_PLACEHOLDER.test(value!)) {
      return true;
    }
  }
  return false;
}

/**
 * "Bearer" and the value after it. The first group is set when an Authorization header name comes
 * just before, quoted or not. The value and the character after it are a bounded lookahead, so a
 * long line of these stays linear and none hides the next.
 */
const BEARER =
  /(?:(authorization)[\s"'`\\\]:=,>]{1,10}|(?<![a-z]))bearer:?[^\S\r\n]+(?=([\w.~+/-]{1,200}={0,2})(.?))/gi;

/** Words in a stand-in such as YourAccessTokenHere, checked only when a value is all letters. */
const STAND_IN = /token|key|secret|auth|credential|your|^(.)\1*$/i;

/** After an Authorization header a short value counts; elsewhere "bearer" may be prose. */
function hasBearerToken(text: string): boolean {
  for (const [, header, raw, next] of text.matchAll(BEARER)) {
    // Shortened, as in "Bearer abc123...", or code, as in "Bearer oauth2.token()".
    if (/\.\.$/.test(raw!) || /[…([{$]/.test(next!)) continue;
    const value = raw!.replace(/\.$/, "");
    if (CODE.some((pattern) => pattern.test(value))) continue;
    if (/\d/.test(value) && value.length >= (header ? 8 : 16)) return true;
    if (header && /^[a-z]{16,}$/i.test(value) && !STAND_IN.test(value)) return true;
  }
  return false;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

function hasCardNumber(text: string): boolean {
  for (const match of text.matchAll(/\b\d(?:[ -]?\d){12,18}\b/g)) {
    if (passesLuhn(match[0].replace(/[ -]/g, ""))) return true;
  }
  return false;
}

/** Returns labels only, so matched secrets are never logged or shown back. */
export function detectSensitive(text: string): string[] {
  const reasons = PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
  if (hasBearerToken(text)) reasons.push("access token");
  if (hasPassword(text)) reasons.push("password");
  if (hasCardNumber(text)) reasons.push("card number");
  return [...new Set(reasons)];
}
