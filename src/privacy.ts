const PATTERNS: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["API key", /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{20,}\b/],
  ["API key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{30,}\b/],
  ["AWS key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ["access token", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ["SSN", /\b\d{3}-\d{2}-\d{4}\b/],
];

/**
 * A name that ends in a credential word, then `:` or `=`: DB_PASSWORD=, "client_secret": and
 * password: string =. Comparisons and arrows aren't assignments. A value may start on the next
 * line after a colon only, since `NAME=` with nothing after it is an empty .env entry. The value is
 * a bounded lookahead, so a long line of these stays linear and none hides the next.
 */
const ASSIGNMENT = new RegExp(
  [
    /(?:password|passwd|pwd|secret|api[_-]?key)/,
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

/** Whole values that stand in for a credential: ${NAME}, $NAME, <your-key> and ****. */
const PLACEHOLDER = /^(?:\$\{\{?\s*[\w.]+\s*\}?\}|\$[A-Z_][A-Z0-9_]*|<[^<>]*>|\*+)$/;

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

/** In doubt this says yes: a flagged prompt only narrows the choice of models. */
function hasPassword(text: string): boolean {
  for (const [, quote, rest] of text.matchAll(ASSIGNMENT)) {
    if (isCredential(quote, rest!)) return true;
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
  if (hasPassword(text)) reasons.push("password");
  if (hasCardNumber(text)) reasons.push("card number");
  return [...new Set(reasons)];
}
