import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  ALERT_FORMAT,
  ALERT_URL,
  alertChannel,
  alertRequest,
  Alerts,
  AlertWatch,
  isSignInError,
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

  alerts.resolve("sign-in:max");
  assert.equal(await alerts.raise("sign-in:max", ALERT), true);
  assert.equal(await alerts.raise("sign-in:pro", ALERT), false);
  assert.equal(sent.length, 3);
});

test("resolving one key leaves keys that only start the same", async () => {
  const { alerts, sent } = makeAlerts();
  await alerts.raise("sign-in:max", ALERT);
  await alerts.raise("sign-in:max-2", ALERT);
  alerts.resolve("sign-in:max");
  await alerts.raise("sign-in:max-2", ALERT);
  assert.equal(sent.length, 2);
  alerts.resolveAll("sign-in:");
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
  second.alerts.resolveAll(UNIT_PREFIX);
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
    label: "Claude Max",
    liveError: "Claude sign-in expired. Run claude once to refresh it",
  });
  assert.equal(alert.title, "Claude Max needs you to sign in again");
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
    label: "Claude Max",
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
    ["Claude Max needs you to sign in again"],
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
