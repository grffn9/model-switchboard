import assert from "node:assert/strict";
import { test } from "node:test";
import { detectSensitive } from "../src/privacy.ts";

test("flags credentials and identifiers by label only", () => {
  assert.deepEqual(detectSensitive("key: sk-abcdefghijklmnopqrstuvwx"), ["API key"]);
  assert.ok(detectSensitive("-----BEGIN RSA PRIVATE KEY-----").includes("private key"));
  assert.ok(detectSensitive("password = hunter22").includes("password"));
  assert.ok(detectSensitive("ssn 123-45-6789").includes("SSN"));
  assert.ok(detectSensitive("card 4242 4242 4242 4242").includes("card number"));
});

test("leaves ordinary text alone", () => {
  assert.deepEqual(detectSensitive("Explain how a password manager works"), []);
  assert.deepEqual(detectSensitive("Order 1234 5678 9012 3456 shipped"), []);
  assert.deepEqual(detectSensitive("Write a function that adds two numbers"), []);
});

test("flags credentials pasted from .env files, JSON, YAML and code", () => {
  const pasted = [
    "DB_PASSWORD=fakevalue1",
    'export DB_PASSWORD="fake value 1"',
    "AWS_SECRET_ACCESS_KEY=fake/value+1",
    "OPENAI_API_KEY_PROD=fakevalue1",
    "client_secret: fakevalue1",
    '{"password": "fakevalue1"}',
    '{"user":"sam","dbPassword":"fakevalue1"}',
    String.raw`"{\"password\":\"fakevalue1\"}"`,
    'config["password"] = "fakevalue1"',
    'const password: string = "fakevalue1";',
    "Server=db;Password=fakevalue1;",
    "Password:\nfakevalue1",
    // The first is only a type; the second is a value.
    "password: string, secret: fakevalue1",
    // Punctuation and words that code uses can be part of a real password.
    "DB_PASSWORD=$fakevalue1",
    "DB_PASSWORD=string1!",
    "DB_PASSWORD=${UNSET:-fakevalue1}",
    "DB_PASSWORD==fakevalue1",
    "DB_PASSWORD=fakevalue1:",
  ];
  for (const text of pasted) assert.deepEqual(detectSensitive(text), ["password"], text);
});

test("flags Stripe-style secret keys", () => {
  // Joined here so the source never holds a whole key for a secret scanner to find.
  for (const prefix of ["sk_live", "sk_test", "rk_live"]) {
    const key = [prefix, "FAKE".repeat(6)].join("_");
    assert.deepEqual(detectSensitive(`use ${key} for this`), ["API key"], prefix);
  }
});

test("leaves text and code that only mention a password alone", () => {
  const mentions = [
    "interface Login { user: string; password: string; }",
    "type Login = { password?: string; clientSecret: string | null }",
    "def login(password: str, secret: Optional[str] = None):",
    '{"password": null, "secret": "", "api_key": {"type": "string"}}',
    '{"db":{"password":""}}',
    '{"db":{"password":"ab"}}',
    "properties:\n  password:\n    type: string",
    "DB_PASSWORD=\nDB_HOST=localhost",
    "DB_PASSWORD=${DB_PASSWORD}",
    "DB_PASSWORD=$DB_PASSWORD",
    "api_key: ${{ secrets.API_KEY }}",
    "API_KEY=<your-key>",
    "const apiKey = process.env.API_KEY;",
    "const password = await readPassword();",
    "const password = getPassword(user);",
    "this.password = password;",
    "login({ password: newPassword })",
    "if (password === 'something') return;",
    "z.object({ password: z.string().min(8) })",
    "apiKeyEnv: OPENAI_API_KEY",
    "The password: required, at least 8 characters",
    "Rename DB_PASSWORD and client_secret, and drop the sk_live_ prefix",
  ];
  for (const text of mentions) assert.deepEqual(detectSensitive(text), [], text);
});

test("labels never include the matched text", () => {
  const text = `DB_PASSWORD=fakevalue1 {"client_secret": "fakevalue2"} ${"sk_live_"}${"FAKE".repeat(6)}`;
  assert.deepEqual(detectSensitive(text), ["API key", "password"]);
});

test("checks long prompts in linear time", () => {
  const size = 200_000;
  const texts = [
    "password",
    "password ",
    "password=",
    "secret_key",
    "_",
    "sk_live_",
    "password: string ",
  ];
  for (const part of texts) {
    const text = part.repeat(Math.ceil(size / part.length));
    const start = performance.now();
    detectSensitive(text);
    // Far above what a linear scan takes, and far below a quadratic one.
    assert.ok(performance.now() - start < 2_000, part);
  }
  const start = performance.now();
  detectSensitive(`password${" ".repeat(size)}password:${"\n".repeat(size)}`);
  assert.ok(performance.now() - start < 2_000, "whitespace");
});
