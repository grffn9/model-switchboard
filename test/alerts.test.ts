import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs, {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  ALERT_FORMAT,
  ALERT_URL,
  alertChannel,
  alertRequest,
  Alerts,
  AlertWatch,
  isSignInError,
  lockFile,
  main,
  redact,
  sender,
  signInAlert,
  takeAlertChannel,
  UNIT_PREFIX,
  unitFailedAlert,
} from "../src/alerts.ts";
import type { Alert, AlertChannel, Send } from "../src/alerts.ts";

const temp: string[] = [];
after(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});

function stateFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-alerts-"));
  temp.push(dir);
  return path.join(dir, "data", "alerts.json");
}

function channel(url: string, format?: string): AlertChannel {
  const parsed = alertChannel({ [ALERT_URL]: url, [ALERT_FORMAT]: format });
  assert.ok(parsed);
  return parsed;
}

const NTFY = channel("https://ntfy.sh/switchboard-a1b2c3");
const ALERT: Alert = { title: "Something broke", message: "Look at it." };

/** A send that records what it was given, failing while `down` is true. */
function recorder() {
  const sent: Alert[] = [];
  const state = { down: false };
  const send: Send = async (alert) => {
    if (state.down) throw new Error("ntfy.sh answered HTTP 503");
    sent.push(alert);
  };
  return { sent, send, state };
}

function makeAlerts(options: { file?: string | null; now?: () => number; send?: Send } = {}) {
  const record = recorder();
  const logs: string[] = [];
  const alerts = new Alerts({
    channel: NTFY,
    file: options.file === undefined ? null : options.file,
    send: options.send ?? record.send,
    env: {},
    now: options.now,
    log: (line) => logs.push(line),
  });
  return { alerts, logs, ...record };
}

test("the alert URL's service is told from its host, unless a format is named", () => {
  assert.equal(channel("https://ntfy.sh/topic").format, "ntfy");
  assert.equal(channel("https://hooks.slack.com/services/T0/B0/xyz").format, "slack");
  assert.equal(channel("https://discord.com/api/webhooks/1/abc").format, "discord");
  assert.equal(channel("https://discordapp.com/api/webhooks/1/abc").format, "discord");
  assert.equal(channel("https://example.com/hook").format, "json");
  assert.equal(channel("https://push.example.com/topic", "ntfy").format, "ntfy");
  assert.equal(channel("https://ntfy.sh/topic", "JSON").format, "json");
  assert.equal(alertChannel({}), null);
  assert.equal(alertChannel({ [ALERT_URL]: "  " }), null);
});

test("an alert URL that can't be used says why without repeating it", () => {
  const secret = "hunter2-topic";
  const cases: [Record<string, string>, RegExp][] = [
    [{ [ALERT_URL]: `not a url ${secret}` }, /isn't a URL/],
    [{ [ALERT_URL]: `ftp://ntfy.sh/${secret}` }, /must start with https:\/\/ or http:\/\//],
    [{ [ALERT_URL]: `https://ntfy.sh/${secret}`, [ALERT_FORMAT]: "email" }, /must be one of/],
    [{ [ALERT_URL]: "https://ntfy.sh/" }, /must name an ntfy topic/],
  ];
  for (const [env, pattern] of cases) {
    assert.throws(
      () => alertChannel(env),
      (error: Error) => pattern.test(error.message) && !error.message.includes(secret),
    );
  }
});

test("taking the alert channel removes it from the environment children inherit", () => {
  const env: Record<string, string | undefined> = {
    [ALERT_URL]: "https://ntfy.sh/topic-123",
    [ALERT_FORMAT]: "ntfy",
    PATH: "/bin",
  };
  assert.equal(takeAlertChannel(env)?.format, "ntfy");
  assert.deepEqual(env, { PATH: "/bin" });

  const logs: string[] = [];
  const bad: Record<string, string | undefined> = { [ALERT_URL]: "ftp://x/secret-topic" };
  assert.equal(
    takeAlertChannel(bad, (line) => logs.push(line)),
    null,
  );
  assert.deepEqual(bad, {});
  assert.match(logs[0] ?? "", /Alerts are off/);
  assert.doesNotMatch(logs[0] ?? "", /secret-topic/);
});

test("ntfy gets JSON at its root with the topic, priority and link", () => {
  const request = alertRequest(
    channel("https://ntfy.example.com/sub/my-topic?auth=tk_abc", "ntfy"),
    {
      title: "Autopilot needs you on me/app#12",
      message: "The build was stopped.",
      link: "https://github.com/me/app/issues/12",
      priority: "high",
    },
  );
  assert.equal(request.url, "https://ntfy.example.com/sub/?auth=tk_abc");
  assert.deepEqual(JSON.parse(request.body), {
    topic: "my-topic",
    title: "Autopilot needs you on me/app#12",
    message: "The build was stopped.",
    priority: 4,
    tags: ["rotating_light"],
    click: "https://github.com/me/app/issues/12",
  });
  assert.equal(request.headers["content-type"], "application/json");
});

test("a user name and password in the URL become a Basic header, since fetch refuses them", () => {
  const request = alertRequest(channel("https://me:p%40ss@ntfy.example.com/topic", "ntfy"), ALERT);
  assert.equal(request.url, "https://ntfy.example.com/");
  assert.equal(request.headers.authorization, `Basic ${Buffer.from("me:p@ss").toString("base64")}`);
});

test("Slack, Discord and plain JSON each get the shape they read", () => {
  const alert: Alert = { title: "A <b> & c", message: "Line", link: "https://x/1" };
  const slack = alertRequest(channel("https://hooks.slack.com/services/T/B/x"), alert);
  assert.deepEqual(JSON.parse(slack.body), { text: "*A &lt;b&gt; &amp; c*\nLine\nhttps://x/1" });

  const discord = alertRequest(channel("https://discord.com/api/webhooks/1/abc"), {
    ...alert,
    message: `@everyone ${"x".repeat(3_000)}`,
  });
  const body = JSON.parse(discord.body) as { content: string; allowed_mentions: unknown };
  assert.equal(body.content.length, 2_000);
  assert.ok(body.content.startsWith("**A <b> & c**\n@everyone"));
  // The text can't ping anyone.
  assert.deepEqual(body.allowed_mentions, { parse: [] });

  const json = alertRequest(channel("https://example.com/hook"), alert);
  assert.equal(json.url, "https://example.com/hook");
  assert.deepEqual(JSON.parse(json.body), {
    title: "A <b> & c",
    message: "Line",
    link: "https://x/1",
    priority: "default",
    text: "A <b> & c\nLine\nhttps://x/1",
  });
});

test("a failed send names the host, never the URL", async () => {
  const secret = channel("https://hooks.slack.com/services/T0/B0/very-secret-path");
  const refused = sender(secret, async () => new Response("no", { status: 404 }));
  await assert.rejects(refused(ALERT), (error: Error) => {
    assert.equal(error.message, "hooks.slack.com answered HTTP 404");
    return true;
  });
  const offline = sender(secret, async () => {
    throw new TypeError("fetch failed https://hooks.slack.com/services/T0/B0/very-secret-path");
  });
  await assert.rejects(offline(ALERT), { message: "couldn't reach hooks.slack.com" });

  const seen: { url: string; method?: string }[] = [];
  const ok = sender(NTFY, async (url, init) => {
    seen.push({ url: String(url), method: init?.method });
    return new Response("{}");
  });
  await ok(ALERT);
  assert.deepEqual(seen, [{ url: "https://ntfy.sh/", method: "POST" }]);
});

test("an alert is sent once per key until it is resolved", async () => {
  const { alerts, sent } = makeAlerts();
  assert.equal(await alerts.raise("sign-in:max", ALERT), true);
  assert.equal(await alerts.raise("sign-in:max", ALERT), false);
  assert.equal(await alerts.raise("sign-in:pro", ALERT), true);
  assert.equal(sent.length, 2);

  await alerts.resolve("sign-in:max");
  assert.equal(await alerts.raise("sign-in:max", ALERT), true);
  assert.equal(await alerts.raise("sign-in:pro", ALERT), false);
  assert.equal(sent.length, 3);
});

test("resolving one key leaves keys that only start the same", async () => {
  const { alerts, sent } = makeAlerts();
  await alerts.raise("sign-in:max", ALERT);
  await alerts.raise("sign-in:max-2", ALERT);
  await alerts.resolve("sign-in:max");
  await alerts.raise("sign-in:max-2", ALERT);
  assert.equal(sent.length, 2);
  await alerts.resolveAll("sign-in:");
  await alerts.raise("sign-in:max-2", ALERT);
  assert.equal(sent.length, 3);
});

test("what was sent is kept in a file, so a restart or another process doesn't repeat it", async () => {
  const file = stateFile();
  const first = makeAlerts({ file });
  await first.alerts.raise("unit:model-switchboard.service", ALERT);
  const second = makeAlerts({ file });
  assert.equal(await second.alerts.raise("unit:model-switchboard.service", ALERT), false);
  assert.equal(first.sent.length + second.sent.length, 1);

  // Another process resolves it, as the dashboard does once it has stayed up.
  await second.alerts.resolveAll(UNIT_PREFIX);
  assert.equal(await first.alerts.raise("unit:model-switchboard.service", ALERT), true);
});

test("an alert that can't be sent is kept and goes on a later flush, once", async () => {
  const file = stateFile();
  const { alerts, sent, state, logs } = makeAlerts({ file });
  state.down = true;
  assert.equal(await alerts.raise("autopilot:me/app#12:1", ALERT), true);
  assert.equal(await alerts.raise("autopilot:me/app#13:1", { ...ALERT, title: "Second" }), true);
  assert.equal(sent.length, 0);
  assert.match(logs.join("\n"), /Couldn't send the alert "Something broke" \(ntfy\.sh answered/);
  // Raised already, so raising it again doesn't queue it twice.
  assert.equal(await alerts.raise("autopilot:me/app#12:1", ALERT), false);

  state.down = false;
  await alerts.flush();
  assert.deepEqual(
    sent.map((alert) => alert.title),
    ["Something broke", "Second"],
  );
  await alerts.flush();
  assert.equal(sent.length, 2);
  const saved = JSON.parse(readFileSync(file, "utf8")) as { outbox: unknown[] };
  assert.deepEqual(saved.outbox, []);
});

test("an alert that can't be sent for a day is dropped", async () => {
  const clock = { now: 1_000 };
  const { alerts, sent, state, logs } = makeAlerts({ now: () => clock.now });
  state.down = true;
  await alerts.raise("deploy:abc", ALERT);
  clock.now += 25 * 60 * 60_000;
  state.down = false;
  await alerts.flush();
  assert.equal(sent.length, 0);
  assert.match(logs.at(-1) ?? "", /Dropped the alert "Something broke"/);
});

test("a problem still raised after 30 days alerts again, as a reminder", async () => {
  const clock = { now: 1_000 };
  const { alerts, sent } = makeAlerts({ now: () => clock.now });
  await alerts.raise("sign-in:max", ALERT);
  clock.now += 29 * 24 * 60 * 60_000;
  assert.equal(await alerts.raise("sign-in:max", ALERT), false);
  clock.now += 2 * 24 * 60 * 60_000;
  assert.equal(await alerts.raise("sign-in:max", ALERT), true);
  assert.equal(sent.length, 2);
});

test("with no channel nothing is sent or kept", async () => {
  const file = stateFile();
  let calls = 0;
  const alerts = new Alerts({
    channel: null,
    file,
    send: async () => {
      calls += 1;
    },
  });
  assert.equal(alerts.enabled, false);
  assert.equal(await alerts.raise("sign-in:max", ALERT), false);
  await alerts.flush();
  assert.equal(calls, 0);
  assert.throws(() => readFileSync(file));
});

test("secrets are taken out of alerts: keys, tokens, URL passwords and the alert URL", async () => {
  const env = {
    ANTHROPIC_API_KEY: "sk-ant-api03-secretsecret",
    GH_TOKEN: "ghp_abcdefghijklmnop",
    MY_PASSWORD: "correct-horse",
    SHORT_TOKEN: "abc",
    HOME: "/home/me",
  };
  const text =
    "failed with sk-ant-api03-secretsecret and ghp_abcdefghijklmnop at https://me:pw@example.com/x, abc, /home/me, correct-horse";
  assert.equal(
    redact(text, env),
    "failed with [redacted] and [redacted] at https://[redacted]@example.com/x, abc, /home/me, [redacted]",
  );

  const sent: Alert[] = [];
  const secret = channel("https://ntfy.sh/private-topic-9f8e7d");
  const alerts = new Alerts({
    channel: secret,
    file: null,
    env,
    send: async (alert) => {
      sent.push(alert);
    },
    log: () => {},
  });
  await alerts.raise("deploy:1", {
    title: `Leaked ${env.GH_TOKEN}`,
    message: `npm ci failed: GET https://ntfy.sh/private-topic-9f8e7d with ${env.ANTHROPIC_API_KEY}`,
    link: "https://user:pw@example.com/",
  });
  assert.deepEqual(sent, [
    {
      title: "Leaked [redacted]",
      message: "npm ci failed: GET [redacted] with [redacted]",
      link: "https://[redacted]@example.com/",
    },
  ]);
});

test("a long alert is cut to fit", async () => {
  const { alerts, sent } = makeAlerts();
  await alerts.raise("k", { title: "t".repeat(500), message: "m".repeat(5_000) });
  assert.equal(sent[0]?.title.length, 150);
  assert.equal(sent[0]?.message.length, 1_500);
  assert.ok(sent[0]?.message.endsWith("…"));
});

test("sign-in errors are told apart from outages, rate limits and bad replies", () => {
  // As model-backends words them.
  const signIn = [
    "Claude sign-in expired. Run claude once to refresh it",
    "Codex sign-in expired. Run codex once to refresh it",
    "No Claude Code sign-in in /home/me/.claude. Run claude to log in",
    "No Codex sign-in in /home/me/.codex. Run codex login",
    "Codex is signed in with an API key, which has no ChatGPT usage or credits. Run codex login",
    "Run gh auth login, or set GH_TOKEN, to read Copilot usage",
    "GitHub rejected the token in GH_TOKEN",
    "GitHub rejected the gh sign-in. Run gh auth login",
  ];
  const other = [
    "Could not reach Claude",
    "Claude returned HTTP 500",
    "OpenAI returned HTTP 502",
    "Claude is limiting how often usage can be checked",
    "The provider did not answer in time",
    "Claude's reply had no usage windows",
    "GitHub's reply had no Copilot credit quota",
    "Could not read usage",
  ];
  for (const error of signIn) assert.ok(isSignInError(error), error);
  for (const error of other) assert.ok(!isSignInError(error), error);
});

test("the sign-in alert names the account and what to run, and says what stops", () => {
  const alert = signInAlert({
    id: "claude-max",
    label: "Claude",
    liveError: "Claude sign-in expired. Run claude once to refresh it",
  });
  assert.equal(alert.title, "Claude needs you to sign in again");
  assert.match(alert.message, /^Claude sign-in expired\. Run claude once to refresh it\. Do that/);
  assert.match(alert.message, /runs on it are likely to fail/);
  assert.equal(alert.priority, "high");
});

test("a failed unit says what failed, when you'll hear again and where to look", () => {
  const dashboard = unitFailedAlert("model-switchboard.service");
  assert.equal(dashboard.title, "The dashboard stopped unexpectedly");
  assert.match(dashboard.message, /stayed up for 10 minutes/);
  assert.match(dashboard.message, /journalctl --user -u model-switchboard\.service$/);
  assert.equal(unitFailedAlert("other.service").title, "other.service failed");
});

interface FakeAccount {
  id: string;
  label: string;
  liveSource: "claude" | "codex" | "copilot" | null;
  liveError: string | null;
  checkedAt: number | null;
}

type WatchEngine = ConstructorParameters<typeof AlertWatch>[0]["engine"];

/** An engine whose accounts read as the test sets them, counting usage refreshes. */
function watchEngine(accounts: FakeAccount[]) {
  const counts = { refreshes: 0 };
  const engine = {
    refreshUsage: async () => {
      counts.refreshes += 1;
    },
    status: () => ({ accounts }),
  } as unknown as WatchEngine;
  return { engine, counts };
}

test("the watch alerts once per expired sign-in and again only after it worked in between", async () => {
  const max: FakeAccount = {
    id: "max",
    label: "Claude",
    liveSource: "claude",
    liveError: "Claude sign-in expired. Run claude once to refresh it",
    checkedAt: 1,
  };
  const api: FakeAccount = {
    id: "api",
    label: "API",
    liveSource: null,
    liveError: "Claude sign-in expired",
    checkedAt: null,
  };
  const { engine, counts } = watchEngine([max, api]);
  const { alerts, sent } = makeAlerts();
  const watch = new AlertWatch({ alerts, engine });

  await watch.check();
  await watch.check();
  // Usage is read each time, since on a server no one has open nothing else would read it.
  assert.equal(counts.refreshes, 2);
  // Once, and only for the account whose usage is read from its provider.
  assert.deepEqual(
    sent.map((alert) => alert.title),
    ["Claude needs you to sign in again"],
  );

  // An outage says nothing about the sign-in, so it neither alerts nor clears it.
  max.liveError = "Could not reach Claude";
  await watch.check();
  max.liveError = "Claude sign-in expired. Run claude once to refresh it";
  await watch.check();
  assert.equal(sent.length, 1);

  // A good reading clears it, so the next expiry alerts again.
  max.liveError = null;
  max.checkedAt = 2;
  await watch.check();
  max.liveError = "Claude sign-in expired. Run claude once to refresh it";
  await watch.check();
  assert.equal(sent.length, 2);
});

test("the watch clears unit failures once the dashboard has stayed up, and retries unsent alerts", async () => {
  const clock = { now: 0 };
  const file = stateFile();
  const { alerts, sent, state } = makeAlerts({ file, now: () => clock.now });
  state.down = true;
  await alerts.raise(
    "unit:model-switchboard.service",
    unitFailedAlert("model-switchboard.service"),
  );
  const watch = new AlertWatch({ alerts, engine: watchEngine([]).engine, now: () => clock.now });

  state.down = false;
  clock.now = 5 * 60_000;
  await watch.check();
  assert.equal(sent.length, 1);
  assert.equal(await alerts.raise("unit:model-switchboard.service", ALERT), false);

  clock.now = 10 * 60_000;
  await watch.check();
  assert.equal(await alerts.raise("unit:model-switchboard.service", ALERT), true);
});

test("the alert command sends a test alert, and a unit failure once", async () => {
  const file = stateFile();
  const logs: string[] = [];
  const { sent, send } = recorder();
  const env = () => ({ [ALERT_URL]: "https://ntfy.sh/topic-123" });
  const options = { file, send, log: (line: string) => logs.push(line) };

  assert.equal(await main(["test"], env(), options), 0);
  assert.equal(await main(["test"], env(), options), 0);
  assert.equal(sent.length, 2);
  assert.match(logs.join("\n"), /Sent a test alert \(ntfy\)/);

  assert.equal(await main(["failed", "model-switchboard.service"], env(), options), 0);
  assert.equal(await main(["failed", "model-switchboard.service"], env(), options), 0);
  assert.match(logs.at(-1) ?? "", /^Already sent an alert that model-switchboard\.service failed/);
  assert.deepEqual(
    sent.slice(2).map((alert) => alert.title),
    ["The dashboard stopped unexpectedly"],
  );
});

test("the alert command checks its arguments and says when there is nowhere to send", async () => {
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  assert.equal(await main([], {}, { log }), 2);
  assert.equal(await main(["failed"], {}, { log }), 2);
  assert.equal(await main(["failed", "bad unit; rm -rf"], {}, { log }), 2);
  assert.equal(await main(["test"], {}, { log }), 1);
  assert.equal(await main(["failed", "model-switchboard.service"], {}, { log }), 0);
  assert.match(logs.at(-1) ?? "", /SWITCHBOARD_ALERT_URL isn't set/);
  assert.equal(await main(["test"], { [ALERT_URL]: "nope" }, { log }), 1);
  assert.match(logs.at(-1) ?? "", /isn't a URL/);
});

interface Saved {
  raised: Record<string, number>;
  outbox: { id: string; key: string; claim?: { by: string; until: number } | null }[];
}

function saved(file: string): Saved {
  return JSON.parse(readFileSync(file, "utf8")) as Saved;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a repeat of a raised key retries what couldn't be sent, as when the dashboard is down", async () => {
  const file = stateFile();
  const { sent, send, state } = recorder();
  const env = () => ({ [ALERT_URL]: "https://ntfy.sh/topic-123" });
  const options = { file, send, log: () => {} };
  state.down = true;
  assert.equal(await main(["failed", "model-switchboard.service"], env(), options), 0);
  assert.equal(sent.length, 0);

  // systemd reports the next crash. Its key is raised already, but the queued alert goes now.
  state.down = false;
  assert.equal(await main(["failed", "model-switchboard.service"], env(), options), 0);
  assert.deepEqual(
    sent.map((alert) => alert.title),
    ["The dashboard stopped unexpectedly"],
  );
  assert.deepEqual(saved(file).outbox, []);
});

test("processes changing the alert state at once never lose each other's alerts", async () => {
  const file = stateFile();
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-alerts-child-"));
  temp.push(dir);
  const child = path.join(dir, "raise.mjs");
  const source = pathToFileURL(path.resolve(import.meta.dirname, "../src/alerts.ts")).href;
  writeFileSync(
    child,
    `import { Alerts } from ${JSON.stringify(source)};
const [file, who] = process.argv.slice(2);
const alerts = new Alerts({
  channel: { url: new URL("https://ntfy.sh/topic-123"), format: "ntfy" },
  file,
  env: {},
  log: () => {},
  send: async () => {
    throw new Error("down");
  },
});
for (let index = 0; index < 15; index += 1) {
  await alerts.raise(\`\${who}:\${index}\`, { title: \`\${who} \${index}\`, message: "m" });
}
`,
  );
  const run = (who: string) =>
    new Promise<void>((resolve, reject) =>
      execFile(process.execPath, [child, file, who], (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  // Each raise also tries to send, and fails, so the processes claim and release alerts too.
  await Promise.all(["a", "b", "c", "d"].map(run));

  const state = saved(file);
  assert.equal(Object.keys(state.raised).length, 60);
  assert.equal(state.outbox.length, 60);
  assert.equal(new Set(state.outbox.map((pending) => pending.key)).size, 60);
  assert.ok(state.outbox.every((pending) => !pending.claim));
  assert.equal(existsSync(`${file}.lock`), false);
});

test("a lock left by a crashed process is broken, and a live one is waited for", async () => {
  const file = stateFile();
  const lock = `${file}.lock`;
  const { pid: exited } = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(exited);
  await lockFile(file).then((release) => release());

  // Its owner has exited.
  writeFileSync(lock, JSON.stringify({ pid: exited, token: "crashed" }));
  (await lockFile(file))();
  assert.equal(existsSync(lock), false);

  // Its owner runs, but no change takes this long.
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "stuck" }));
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  (await lockFile(file))();
  assert.equal(existsSync(lock), false);

  // A live lock is waited for until it is released.
  const held = await lockFile(file);
  let taken = false;
  const waiting = lockFile(file).then((release) => {
    taken = true;
    return release;
  });
  await pause(100);
  assert.equal(taken, false);
  held();
  (await waiting)();
  assert.equal(existsSync(lock), false);

  // Releasing a lock that was broken and taken by another leaves the new one alone.
  const broken = await lockFile(file);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "newer" }));
  broken();
  assert.equal(existsSync(lock), true);
});

test(
  "a lock its holder is deleting is waited for, though Windows refuses to create it",
  { skip: process.platform !== "win32" && "only Windows refuses to create a file being deleted" },
  async () => {
    const file = stateFile();
    const lock = `${file}.lock`;
    mkdirSync(path.dirname(lock), { recursive: true });
    // Opened to be deleted on close, with a second handle that keeps it half-deleted after that, as
    // the lock is for an instant while its holder lets go. Until then Windows answers EPERM.
    const temporary = (constants as Record<string, number | undefined>).UV_FS_O_TEMPORARY;
    assert.ok(typeof temporary === "number");
    const deleting = openSync(
      lock,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | temporary,
    );
    const reader = openSync(lock, "r");
    type Outcome = "waiting" | "taken" | Error;
    let outcome: Outcome = "waiting";
    let meanwhile: Outcome;
    let taking: Promise<() => void>;
    try {
      closeSync(deleting);
      assert.throws(() => openSync(lock, "wx"), { code: "EPERM" });
      taking = lockFile(file).then(
        (release) => {
          outcome = "taken";
          return release;
        },
        (error: Error) => {
          outcome = error;
          return () => {};
        },
      );
      await pause(100);
      meanwhile = outcome;
    } finally {
      // Let go even when it fails, so the folder can be removed after the tests.
      closeSync(reader);
    }
    (await taking)();
    assert.equal(meanwhile, "waiting");
    assert.equal(outcome, "taken");
    assert.equal(existsSync(lock), false);
  },
);

test("a lock that changes hands as its holder exits is never taken from the next holder", async (t) => {
  const file = stateFile();
  const lock = `${file}.lock`;
  const { pid: exited } = spawnSync(process.execPath, ["-e", ""]);
  mkdirSync(path.dirname(lock), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: exited, token: "first" }));

  // After the first holder's lock was read, but before that process is looked up, it lets go and
  // exits, and another process takes the lock.
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid === exited) {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "next" }));
    }
    return kill(pid, signal);
  });
  // Moving the next holder's lock aside, even to put it back, lets a third process in.
  const touched: string[] = [];
  for (const name of ["renameSync", "unlinkSync"] as const) {
    const real = fs[name] as (...args: unknown[]) => void;
    t.mock.method(fs, name, (...args: unknown[]) => {
      if (args[0] === lock) touched.push(name);
      real(...args);
    });
  }
  syncBuiltinESMExports();
  let taken = false;
  const taking = lockFile(file).then((release) => {
    taken = true;
    return release;
  });
  await pause(100);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.deepEqual(touched, []);
  assert.equal(taken, false);

  rmSync(lock);
  (await taking)();
  assert.equal(existsSync(lock), false);
});

for (const { when, holder } of [
  { when: "just before this process may remove it", holder: "crashed" },
  { when: "as its slow holder lets go and exits", holder: "slow" },
]) {
  test(`a stale lock that changes hands ${when} is left to the next holder`, async (t) => {
    const file = stateFile();
    const lock = `${file}.lock`;
    const next = JSON.stringify({ pid: process.pid, token: "next" });
    const { pid: exited } = spawnSync(process.execPath, ["-e", ""]);
    mkdirSync(path.dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: exited, token: holder }));
    if (holder === "crashed") {
      const open = fs.openSync as (...args: unknown[]) => number;
      t.mock.method(fs, "openSync", (...args: unknown[]) => {
        if (args[0] === `${lock}.breaking`) writeFileSync(lock, next);
        return open(...args);
      });
    } else {
      // Too old to wait for at the first look, and gone at the second.
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      const kill = process.kill.bind(process);
      let looks = 0;
      t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
        if (pid !== exited) return kill(pid, signal);
        looks += 1;
        if (looks === 1) return true;
        writeFileSync(lock, next);
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      });
    }
    syncBuiltinESMExports();
    const taking = lockFile(file);
    await pause(100);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const meanwhile = readFileSync(lock, "utf8");
    rmSync(lock);
    (await taking)();
    assert.equal(meanwhile, next);
  });
}

test("a crashed process's lock in a folder that can't be written is given up on, not waited for", async (t) => {
  const file = stateFile();
  const lock = `${file}.lock`;
  const { pid: exited } = spawnSync(process.execPath, ["-e", ""]);
  mkdirSync(path.dirname(lock), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: exited, token: "crashed" }));

  const open = fs.openSync as (...args: unknown[]) => number;
  let refusals = 0;
  t.mock.method(fs, "openSync", (...args: unknown[]) => {
    if (args[0] !== `${lock}.breaking`) return open(...args);
    refusals += 1;
    throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  });
  const now = Date.now.bind(Date);
  let later = 0;
  t.mock.method(Date, "now", () => now() + later);
  syncBuiltinESMExports();
  let outcome = "waiting";
  const taking = lockFile(file).then(
    (release) => {
      outcome = "taken";
      release();
    },
    (error: NodeJS.ErrnoException) => {
      outcome = error.code ?? error.message;
    },
  );
  await pause(100);
  const early = outcome;
  later = 11_000;
  await pause(200);
  const late = outcome;
  t.mock.restoreAll();
  syncBuiltinESMExports();
  await taking; // With the file allowed again, a wait that went on ends here.

  // Windows also refuses for an instant while another process deletes that file, so it waits first.
  assert.equal(early, process.platform === "win32" ? "waiting" : "EPERM");
  assert.equal(late, "EPERM");
  assert.ok(refusals > 0);
});

test(
  "a lock refused now and then for longer than a change takes is still waited for",
  { skip: process.platform !== "win32" && "only Windows refuses to create a file being deleted" },
  async (t) => {
    const file = stateFile();
    const lock = `${file}.lock`;
    const held = await lockFile(file);
    const open = fs.openSync as (...args: unknown[]) => number;
    let refuse = true;
    t.mock.method(fs, "openSync", (...args: unknown[]) => {
      if (args[0] !== lock || args[1] !== "wx" || !refuse) return open(...args);
      refuse = false;
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    });
    const now = Date.now.bind(Date);
    let later = 0;
    t.mock.method(Date, "now", () => now() + later);
    syncBuiltinESMExports();
    let outcome = "waiting";
    const taking = lockFile(file).then(
      (release) => {
        outcome = "taken";
        release();
      },
      (error: Error) => {
        outcome = error.message;
      },
    );
    await pause(100);
    const first = { refuse, outcome };
    // Kept fresh, so it doesn't count as left behind either.
    later = 11_000;
    utimesSync(lock, new Date(Date.now()), new Date(Date.now()));
    refuse = true;
    await pause(100);
    const second = { refuse, outcome };
    t.mock.restoreAll();
    syncBuiltinESMExports();
    held();
    await taking;
    assert.deepEqual(first, { refuse: false, outcome: "waiting" });
    assert.deepEqual(second, { refuse: false, outcome: "waiting" });
    assert.equal(outcome, "taken");
  },
);

test(
  "a lock refused again right after a crashed one was broken is still waited for",
  { skip: process.platform !== "win32" && "only Windows refuses to create a file being deleted" },
  async (t) => {
    const file = stateFile();
    const lock = `${file}.lock`;
    const { pid: exited } = spawnSync(process.execPath, ["-e", ""]);
    const now = Date.now.bind(Date);
    let later = 0;
    t.mock.method(Date, "now", () => now() + later);
    const open = fs.openSync as (...args: unknown[]) => number;
    let tries = 0;
    t.mock.method(fs, "openSync", (...args: unknown[]) => {
      if (args[0] !== lock || args[1] !== "wx") return open(...args);
      tries += 1;
      if (tries === 1) {
        // The PC sleeps before the next try, which finds a lock whose holder crashed meanwhile.
        setImmediate(() => {
          later = 11_000;
          writeFileSync(lock, JSON.stringify({ pid: exited, token: "crashed" }));
        });
      }
      if (tries === 1 || tries === 3) {
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      }
      return open(...args);
    });
    syncBuiltinESMExports();
    const outcome = await lockFile(file).then(
      (release) => {
        release();
        return "taken";
      },
      (error: Error) => error.message,
    );
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(outcome, "taken");
    assert.equal(tries, 4);
  },
);

test("a crashed process's lock is removed by one process at a time", async () => {
  const file = stateFile();
  const lock = `${file}.lock`;
  const breaking = `${lock}.breaking`;
  const { pid: exited } = spawnSync(process.execPath, ["-e", ""]);
  const crashed = JSON.stringify({ pid: exited, token: "crashed" });
  mkdirSync(path.dirname(lock), { recursive: true });
  writeFileSync(lock, crashed);

  // Another process is removing it, so this one leaves it alone.
  writeFileSync(breaking, "");
  let taken = false;
  const taking = lockFile(file).then((release) => {
    taken = true;
    return release;
  });
  await pause(100);
  assert.equal(taken, false);
  assert.equal(readFileSync(lock, "utf8"), crashed);

  // That process crashed as well, so this one gets its turn.
  const old = new Date(Date.now() - 60_000);
  utimesSync(breaking, old, old);
  (await taking)();
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(breaking), false);
});

for (const { how, flags } of [
  // Enough for Windows to refuse to replace the file.
  { how: "open", flags: constants.O_RDONLY },
  // libuv's UV_FS_O_EXLOCK, which Node doesn't name: no one else may even read the file.
  { how: "open for itself alone", flags: constants.O_RDONLY | 0x10000000 },
]) {
  test(
    `an alert raised while another program has the state file ${how} is kept, with those before it`,
    { skip: process.platform !== "win32" && "only Windows refuses to replace an open file" },
    async () => {
      const file = stateFile();
      const { alerts, state } = makeAlerts({ file });
      state.down = true;
      await alerts.raise("first", ALERT);
      const scanner = openSync(file, flags);
      let raising: Promise<boolean>;
      try {
        raising = alerts.raise("second", ALERT);
        await pause(100);
      } finally {
        closeSync(scanner);
      }
      assert.equal(await raising, true);
      assert.deepEqual(Object.keys(saved(file).raised), ["first", "second"]);
      assert.deepEqual(
        saved(file).outbox.map((pending) => pending.key),
        ["first", "second"],
      );
    },
  );
}

test("when the alert state can't be saved, raising says so and a queued alert isn't sent over and over", async () => {
  const file = stateFile();
  const sent: string[] = [];
  let down = true;
  const { alerts } = makeAlerts({
    file,
    send: async (alert) => {
      if (down || sent.length > 2) throw new Error("ntfy.sh answered HTTP 503");
      sent.push(alert.title);
    },
  });
  await alerts.raise("first", ALERT);
  down = false;

  // A folder where the new state is written before it replaces the old one.
  const temporary = `${file}.${process.pid}.tmp`;
  mkdirSync(temporary);
  await assert.rejects(alerts.flush(), /Could not save the alert state/);
  await assert.rejects(alerts.raise("second", ALERT), /Could not save the alert state/);
  assert.deepEqual(sent, []);
  assert.equal(existsSync(`${file}.lock`), false);

  rmSync(temporary, { recursive: true });
  await alerts.flush();
  assert.deepEqual(sent, [ALERT.title, ALERT.title]);
  assert.equal(await alerts.raise("third", ALERT), true);
  assert.deepEqual(saved(file).outbox, []);
});

test("an alert raised while the state can't be saved goes with the next change that is, once", async () => {
  const file = stateFile();
  const clock = { now: Date.now() };
  const now = () => clock.now;
  const { alerts, sent } = makeAlerts({ file, now });
  const raise = (key: string) => alerts.raise(key, { title: key, message: "m" });
  await raise("first");

  const temporary = `${file}.${process.pid}.tmp`;
  mkdirSync(temporary);
  for (const key of ["second", "second", "third", "first"]) {
    await assert.rejects(raise(key), /Could not save the alert state/);
  }
  rmSync(temporary, { recursive: true });
  // Longer than an alert that can't be sent is kept for, but these were never tried.
  clock.now += 30 * 60 * 60_000;

  // Another process hears of the third problem meanwhile, so that one isn't sent twice.
  const other = makeAlerts({ file, now });
  await other.alerts.raise("third", { title: "third", message: "m" });

  assert.equal(await raise("fourth"), true);
  await alerts.flush();
  assert.deepEqual(
    sent.map((alert) => alert.title),
    ["first", "second", "fourth"],
  );
  assert.deepEqual(Object.keys(saved(file).raised).sort(), ["first", "fourth", "second", "third"]);
  assert.deepEqual(saved(file).outbox, []);
});

test(
  "an alert kept while another change is saved isn't forgotten with the ones that change queued",
  { skip: process.platform !== "win32" && "only Windows makes a change wait for a file in use" },
  async (t) => {
    const file = stateFile();
    const { alerts, sent } = makeAlerts({ file });
    const raise = (title: string) => alerts.raise("key", { title, message: "m" });
    await raise("first");
    const temporary = `${file}.${process.pid}.tmp`;
    mkdirSync(temporary);
    await assert.rejects(raise("repeat"));
    rmSync(temporary, { recursive: true });

    const fail = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    // The change waits to replace the state, and meanwhile the lock can't even be looked at.
    const renaming = t.mock.method(fs, "renameSync", fail("EBUSY"));
    syncBuiltinESMExports();
    const resolving = alerts.resolve("key");
    await pause(50);
    const opening = t.mock.method(fs, "openSync", fail("EMFILE"));
    syncBuiltinESMExports();
    const raised = await raise("second").catch((error: NodeJS.ErrnoException) => error.code);
    opening.mock.restore();
    renaming.mock.restore();
    syncBuiltinESMExports();
    await resolving;
    assert.equal(raised, "EMFILE");

    await alerts.flush();
    assert.deepEqual(
      sent.map((alert) => alert.title),
      ["first", "second"],
    );
  },
);

test("a state that can't be read is left as it is, and only a missing or damaged one counts as empty", async (t) => {
  const file = stateFile();
  const { alerts, sent, state } = makeAlerts({ file });
  state.down = true;
  await alerts.raise("first", { title: "first", message: "m" });
  const before = readFileSync(file, "utf8");

  const read = fs.readFileSync as (...args: unknown[]) => unknown;
  t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
    if (args[0] === file) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    return read(...args);
  });
  syncBuiltinESMExports();
  const second = { title: "second", message: "m" };
  const raised = await alerts.raise("second", second).catch((error: Error) => error.message);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(raised, "Could not read the alert state: EIO: i/o error");
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(existsSync(`${file}.lock`), false);

  state.down = false;
  await alerts.flush();
  assert.deepEqual(
    sent.map((alert) => alert.title),
    ["first", "second"],
  );

  writeFileSync(file, '{"raised": {');
  assert.equal(await alerts.raise("third", ALERT), true);
  assert.deepEqual(Object.keys(saved(file).raised), ["third"]);
});

test(
  "a state another program keeps to itself for too long is left as it is",
  { skip: process.platform !== "win32" && "only Windows lets a program keep a file to itself" },
  async () => {
    const file = stateFile();
    const { alerts, state } = makeAlerts({ file });
    state.down = true;
    await alerts.raise("first", ALERT);
    // libuv's UV_FS_O_EXLOCK, as above. Held until the change gives up, which takes it 2 seconds.
    const scanner = openSync(file, constants.O_RDONLY | 0x10000000);
    let held = true;
    const letGo = () => {
      if (held) closeSync(scanner);
      held = false;
    };
    const limit = setTimeout(letGo, 8_000);
    const raised = await alerts.raise("second", ALERT).catch((error: Error) => error.message);
    clearTimeout(limit);
    letGo();
    assert.match(String(raised), /Could not read the alert state: EBUSY/);
    assert.deepEqual(Object.keys(saved(file).raised), ["first"]);
  },
);

test("a pending alert stays on disk until it is delivered, and a crashed sender's claim runs out", async () => {
  const file = stateFile();
  const clock = { now: 1_000_000 };
  let finish = () => {};
  const crashing = new Alerts({
    channel: NTFY,
    file,
    env: {},
    log: () => {},
    now: () => clock.now,
    // Never answers while the test looks, as when the process dies mid-send.
    send: () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  });
  const raising = crashing.raise("unit:model-switchboard.service", ALERT);
  const claimed = () => existsSync(file) && Boolean(saved(file).outbox[0]?.claim);
  for (let tries = 0; tries < 100 && !claimed(); tries += 1) await pause(10);

  const [pending] = saved(file).outbox;
  assert.ok(pending?.claim, "claimed while it is sent, and still on disk");

  // Another sender leaves it alone while the claim holds.
  const other = makeAlerts({ file, now: () => clock.now });
  await other.alerts.flush();
  assert.equal(other.sent.length, 0);
  assert.equal(saved(file).outbox.length, 1);

  // Once the claim runs out, the next flush sends it and only then removes it.
  clock.now += 3 * 60_000;
  await other.alerts.flush();
  assert.deepEqual(
    other.sent.map((alert) => alert.title),
    ["Something broke"],
  );
  assert.deepEqual(saved(file).outbox, []);
  finish();
  await raising;
});
