const PATTERNS: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["API key", /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{20,}\b/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{30,}\b/],
  ["AWS key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ["access token", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ["password", /\b(?:password|passwd|pwd|secret|api[_-]?key)\b\s*[:=]\s*\S{4,}/i],
  ["SSN", /\b\d{3}-\d{2}-\d{4}\b/],
];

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
  if (hasCardNumber(text)) reasons.push("card number");
  return reasons;
}
