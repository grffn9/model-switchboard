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

test("flags tokens, DB_PASS and encryption keys by name", () => {
  const pasted = [
    "SLACK_BOT_TOKEN=fakevalue1",
    "access_token: fakevalue1",
    '{"refresh_token":"fakevalue1"}',
    'const accessToken = "fakevalue";',
    "TOKEN=fakevalue",
    "token: fakevalue1",
    "deploy --token=fakevalue",
    "DB_PASS=fakevalue1",
    "DB_PASS=12345678",
    "DB_PASS=fake.value",
    "DBPASS=fakevalue1",
    'dbPass: "fakevalue1"',
    "ENCRYPTION_KEY=fakevalue1",
    "private_key: fakevalue1",
    "signingKey = 'fakevalue1'",
    // The first is only a setting; the second is a value.
    "max_token: 4096, access_token: fakevalue1",
  ];
  for (const text of pasted) assert.deepEqual(detectSensitive(text), ["password"], text);
});

test("leaves ordinary uses of token, pass and key alone", () => {
  const mentions = [
    "max_tokens: 4096",
    "max_token: 4096",
    "MAX_TOKEN=4096",
    "token: string",
    "interface Auth { accessToken: string; refresh_token?: string | null }",
    "pass: true",
    "Tests pass: 1055, fail: 0",
    "On the first pass: check the imports",
    "The next token: whatever the lexer returns",
    "primaryKey: userId",
    "public_key: fakevalue1",
    "compass: north1",
    "BYPASS=fakevalue1",
    "permissions:\n  id-token: write",
    "GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    "SLACK_BOT_TOKEN=\nDB_PASS=\nENCRYPTION_KEY=",
    "DB_PASS=$DB_PASS",
    "const token = lexer.next();",
    "const nextToken = tokens[index];",
    "const accessToken = await getAccessToken();",
    "const accessToken = session.accessToken;",
    "login({ accessToken: token, refresh_token: refresh_token })",
    "const encryptionKey = process.env.ENCRYPTION_KEY;",
  ];
  for (const text of mentions) assert.deepEqual(detectSensitive(text), [], text);
});

// Joined from parts so the source never holds a whole URL for a secret scanner to find.
const urlWith = (scheme: string, login: string, rest: string) => `${scheme}://${login}@${rest}`;

test("flags passwords inside connection URLs", () => {
  const urls = [
    urlWith("postgres", "sam:fakevalue1", "db/app"),
    urlWith("postgresql+asyncpg", "sam:fakevalue1", "db:5432/app"),
    urlWith("mysql", "sam:fakevalue1", "db:3306/app"),
    urlWith("mongodb+srv", "sam:fakevalue1", "cluster.example.com/app"),
    urlWith("redis", ":fakevalue1", "cache:6379/0"),
    urlWith("amqp", "sam:fakevalue1", "queue"),
    urlWith("https", "sam:fakevalue1", "example.com/repo.git"),
    urlWith("postgres", "sam:fake@value:1", "db/app"),
    urlWith("postgres", "sam:${UNSET:-fakevalue1}", "db/app"),
    `DATABASE_URL="${urlWith("postgres", "sam:fakevalue1", "db/app")}"`,
    `postgres://localhost/app then ${urlWith("postgres", "sam:fakevalue1", "db/app")}`,
  ];
  for (const text of urls) assert.deepEqual(detectSensitive(text), ["password"], text);
});

test("leaves URLs without a real password alone", () => {
  const urls = [
    "postgres://localhost/app",
    "postgres://localhost:5432/app",
    "postgres://sam@db:5432/app",
    "ssh://git@example.com:2222/repo.git",
    "http://localhost:3000/@sam",
    "http://localhost:3000?email=sam@example.com",
    '{"url":"http://localhost:3000","email":"sam@example.com"}',
    "http://localhost:3000 or sam@example.com",
    urlWith("postgres", "user:password", "localhost/app"),
    urlWith("postgres", "<user>:<password>", "db/app"),
    urlWith("postgres", "sam:****", "db/app"),
    urlWith("postgres", "sam:$DB_PASS", "db/app"),
    urlWith("postgres", "${user}:${encodeURIComponent(password)}", "db/app"),
    urlWith("postgres", "{user}:{password}", "db/app"),
  ];
  for (const text of urls) assert.deepEqual(detectSensitive(text), [], text);
});

// Joined from parts so the source never holds a whole token for a secret scanner to find.
const token = (...parts: string[]) => parts.join("");
const FAKE = "FAKEfake0".repeat(5);

test("flags Slack, GitLab and npm tokens on their own", () => {
  const tokens: [string, string][] = [
    ["Slack token", token("xo", "xb-", "0000000000-0000000000-", FAKE)],
    ["Slack token", token("xo", "xp-", "0000000000-0000000000-", FAKE)],
    ["Slack token", token("xo", "xe.xo", "xp-", "1-", FAKE)],
    ["Slack token", token("xo", "xd-", "FAKE%2Bfake%2F", FAKE)],
    ["Slack token", token("xa", "pp-", "1-A0000000000-0000000000-", FAKE)],
    ["GitLab token", token("gl", "pat-", FAKE.slice(0, 20))],
    ["GitLab token", token("gl", "pat-", FAKE.slice(0, 27), ".01.", FAKE.slice(0, 9))],
    ["GitLab token", token("gl", "rt-", "t1_", FAKE.slice(0, 20))],
    ["GitLab token", token("gl", "dt-", "-", FAKE.slice(0, 19))],
    ["npm token", token("np", "m_", FAKE.slice(0, 36))],
  ];
  for (const [label, value] of tokens) {
    for (const text of [value, `why does ${value} fail?`, `"${value}"`, `a\n${value}\nb`]) {
      assert.deepEqual(detectSensitive(text), [label], text);
    }
  }
});

test("flags bearer tokens", () => {
  const pasted = [
    "Authorization: Bearer fakevalue1",
    "authorization: bearer fakevalue1",
    "Authorization: Bearer fakeFAKEfakeFAKEfake",
    'curl -H "Authorization: Bearer fakevalue1" https://example.com',
    '{"Authorization": "Bearer fakevalue1"}',
    String.raw`"{\"Authorization\":\"Bearer fakevalue1\"}"`,
    'headers.set("Authorization", "Bearer fakevalue1")',
    'headers["Authorization"] = "Bearer fakevalue1"',
    `Bearer ${FAKE}`,
    `Bearer: ${FAKE}`,
    `Use Bearer ${FAKE}.`,
    `Bearer ${FAKE.repeat(20)}`,
    "Bearer 00000000-fake-0000-fake-000000000000",
    // The first is only a mention; the second is a value.
    "Bearer authorization: Bearer fakevalue1",
    `Bearer Bearer ${FAKE}`,
  ];
  for (const text of pasted) assert.deepEqual(detectSensitive(text), ["access token"], text);
});

test("flags PGP private keys but not public ones or messages", () => {
  const block = (kind: string) => `-----BEGIN PGP ${kind}-----\n\nfake\n-----END PGP ${kind}-----`;
  assert.deepEqual(detectSensitive(block("PRIVATE KEY BLOCK")), ["private key"]);
  for (const kind of ["PUBLIC KEY BLOCK", "MESSAGE", "SIGNATURE"]) {
    assert.deepEqual(detectSensitive(block(kind)), [], kind);
  }
});

test("leaves text and code that only mention these tokens alone", () => {
  const mentions = [
    "The bearer of news arrived",
    "Pay the bearer 5000 on demand",
    "Is bearer authentication safe with OAuth2?",
    "Bearer bonds, 1982-2010",
    "a forbearer 0000000000000000fake",
    "Authorization: Bearer <token>",
    "Authorization: Bearer $TOKEN1",
    "Authorization: Bearer ${accessToken1}",
    "Authorization: Bearer {{access_token1}}",
    "Authorization: Bearer YOUR_ACCESS_TOKEN",
    "Authorization: Bearer YourAccessTokenHere",
    "Authorization: Bearer xxxxxxxxxxxxxxxxxxxx",
    "Authorization: Bearer abcd1234...",
    "Authorization: Bearer authentication is required",
    "Authorization: Bearer\n12345678 rows",
    'headers: { Authorization: "Bearer " + token1 }',
    'WWW-Authenticate: Bearer realm="example", error="invalid_token"',
    "Slack tokens start with xoxb- or xapp-, GitLab's with glpat- and npm's with npm_",
    "xoxb-your-slack-bot-token",
    "glpat-your-token-goes-here-please",
    `glpat-${"x".repeat(20)}`,
    `npm_${"x".repeat(36)}`,
    "npm_config_registry and npm_package_version1",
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
    "token",
    "token=",
    "pass: true ",
    "encryption_key",
    "access_token: 4096 ",
    "://",
    "://a:",
    "://a:b",
    ":",
    "a@",
    "-----BEGIN PGP ",
    "xoxb-",
    "xoxb-xxxx",
    "glpat-",
    "npm_",
    "npm_xxxx",
    "bearer ",
    "bearer a",
    "authorization",
    "authorization: ",
    "authorization: bearer ",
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
  for (const gap of [" ", "a", "="]) {
    const bearerStart = performance.now();
    detectSensitive(`authorization: bearer ${gap.repeat(size)}`);
    assert.ok(performance.now() - bearerStart < 2_000, `one long bearer value of "${gap}"`);
  }
  for (const part of ["a", ":", "@", "a@"]) {
    const urlStart = performance.now();
    detectSensitive(`://a:${part.repeat(size)}`);
    detectSensitive(`://${part.repeat(size)}`);
    assert.ok(performance.now() - urlStart < 2_000, `one long URL of ${part}`);
  }
});
