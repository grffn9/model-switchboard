import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { UsageLedger } from "model-backends";
import { ExecError } from "../src/commands.ts";
import type { Exec, RunCheck } from "../src/commands.ts";
import type { Activity } from "../src/activity.ts";
import { alertChannel, Alerts } from "../src/alerts.ts";
import type { Alert } from "../src/alerts.ts";
import { alertDeploy, dashboardApi, deploy, main, readState } from "../src/deploy.ts";
import type { DashboardApi, DeployResult, DeployState } from "../src/deploy.ts";
import { Engine } from "../src/engine.ts";
import { createServer } from "../src/server.ts";
import type { ServerExtras } from "../src/server.ts";
import { makeBackend, makeConfig, scriptedAdapters } from "./helpers.ts";

const temp: string[] = [];
after(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});

function stateFile(state?: DeployState): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-deploy-"));
  temp.push(dir);
  const file = path.join(dir, "data", "deploy.json");
  if (state) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state));
  }
  return file;
}

const OLD = "aaaaaaa1111111";
const NEW = "bbbbbbb2222222";
const NEWER = "ccccccc3333333";
const RESTART = ["systemctl", "--user", "restart", "model-switchboard.service"];

type Look = Omit<Activity, "paused"> | "error";

interface Scenario {
  /** Where HEAD starts: OLD unless set. */
  head?: string;
  /** The upstream's commit, or null for a branch with none. */
  upstream?: string | null;
  ancestor?: boolean;
  /** What git prints when it refuses the fast-forward. */
  mergeError?: string;
  /** `git diff --name-only` of the dependency files. */
  dependencies?: string;
  paused?: boolean;
  /** Stands in for the scenario's own dashboard. */
  api?: DashboardApi;
  /** What each look at the dashboard finds, in turn: work in progress, or a failed request. */
  busy?: Look[];
  /** Always busy. */
  stuck?: boolean;
  /** Whether the dashboard answers before any restart. */
  running?: boolean;
  /** Whether the dashboard answers after each restart, in turn. */
  comesUp?: boolean[];
  restartFails?: boolean;
  /** Whether each `npm ci` passes, in turn. */
  installs?: boolean[];
  maxWaitMs?: number;
  signal?: AbortSignal;
  onSleep?: () => void;
  /** Stops the deploy, as systemd does, while the nth command starting with `during` runs. */
  stop?: { during: string; nth?: number };
}

async function run(scenario: Scenario = {}, file = stateFile()) {
  const calls: string[] = [];
  const logs: string[] = [];
  /** Calls and log lines together, in the order they happened. */
  const timeline: string[] = [];
  const call = (line: string) => {
    calls.push(line);
    timeline.push(line);
  };
  const controller = new AbortController();
  let untilStop = scenario.stop?.nth ?? 1;
  /** Whether the deploy is stopped during this command, which kills the command too. */
  const killed = (line: string): boolean => {
    if (!scenario.stop || !line.startsWith(scenario.stop.during) || --untilStop) return false;
    controller.abort();
    return true;
  };
  const upstream = scenario.upstream === undefined ? NEW : scenario.upstream;
  const busy = [...(scenario.busy ?? [])];
  const comesUp = [...(scenario.comesUp ?? [])];
  const installs = [...(scenario.installs ?? [])];
  let head = scenario.head ?? OLD;
  let up = scenario.running ?? true;
  let paused = scenario.paused ?? false;
  let clock = 0;

  const exec: Exec = async (command, args) => {
    const line = `${command} ${args.join(" ")}`;
    call(line);
    const dies = killed(line);
    if (command !== "git") {
      if (dies) throw new ExecError(`${command} failed`, "Terminated");
      if (scenario.restartFails) throw new ExecError(`${command} failed`, "Job failed.");
      up = comesUp.shift() ?? true;
      return "";
    }
    switch (args[0]) {
      case "rev-parse":
        if (args[1] === "--abbrev-ref") {
          if (!upstream) throw new ExecError("git rev-parse failed", "fatal: no upstream");
          return "origin/main\n";
        }
        return `${args[1] === "HEAD" ? head : upstream}\n`;
      case "fetch":
        return "";
      case "merge-base":
        if (scenario.ancestor === false) throw new ExecError("git merge-base failed", "");
        return "";
      case "merge":
        if (scenario.mergeError) throw new ExecError("git merge failed", scenario.mergeError);
        head = args.at(-1) ?? head;
        if (dies) throw new ExecError("git merge failed", "Terminated");
        return "";
      case "diff":
        return scenario.dependencies ?? "";
      case "reset":
        head = args.at(-1) ?? head;
        return "";
    }
    throw new Error(`unexpected ${line}`);
  };
  const runCheck: RunCheck = async (command, _cwd, signal) => {
    call(command);
    if (killed(command)) {
      assert.equal(signal.aborted, true, "the stop reaches npm ci");
      return { ok: false, code: null, output: "Stopped." };
    }
    const ok = installs.shift() ?? true;
    return { ok, code: ok ? 0 : 1, output: ok ? "" : "npm error code E404\nnpm error 404 nope" };
  };
  const api: DashboardApi = {
    async activity() {
      if (!up) return null;
      const now = scenario.stuck ? { builds: 0, sessions: 1 } : busy.shift();
      if (now === "error") throw new Error("The operation was aborted due to timeout");
      return {
        paused,
        ...(now ?? { builds: 0, sessions: 0 }),
      };
    },
    async setPaused(value) {
      call(`setPaused ${value}`);
      paused = value;
    },
  };
  const result = await deploy({
    cwd: "/srv/switchboard",
    exec,
    runCheck,
    api: scenario.api ?? api,
    restart: RESTART,
    stateFile: file,
    log: (line) => {
      logs.push(line);
      timeline.push(line);
    },
    sleep: async (ms) => {
      clock += ms;
      scenario.onSleep?.();
    },
    now: () => clock,
    signal: scenario.signal ?? controller.signal,
    maxWaitMs: scenario.maxWaitMs,
  });
  return { result, calls, logs, timeline, head, paused, state: readState(file) };
}

const restarted = (calls: string[]) => calls.filter((call) => call.startsWith("systemctl")).length;

test("an up-to-date checkout is left alone", async () => {
  const { result, calls } = await run({ upstream: OLD });
  assert.equal(result.outcome, "up-to-date");
  assert.deepEqual(
    calls.filter((call) => !call.startsWith("git rev-parse")),
    ["git fetch --quiet"],
  );
});

test("pauses autopilot, waits for builds and sessions, fast-forwards, restarts and resumes", async () => {
  const { result, calls, logs, head, paused, state } = await run({
    busy: [
      { builds: 1, sessions: 0 },
      { builds: 1, sessions: 0 },
      { builds: 1, sessions: 1 },
      { builds: 0, sessions: 1 },
    ],
  });
  assert.equal(result.outcome, "deployed");
  assert.equal(result.message, "Deployed bbbbbbb (was aaaaaaa).");
  assert.equal(head, NEW);
  assert.equal(paused, false);
  assert.deepEqual(state, { failed: null, resume: false, pending: null });
  assert.deepEqual(
    calls.filter((call) => !call.startsWith("git rev-parse")),
    [
      "git fetch --quiet",
      `git merge-base --is-ancestor ${OLD} ${NEW}`,
      "setPaused true",
      `git merge --ff-only --quiet ${NEW}`,
      `git diff --name-only ${OLD} ${NEW} -- package.json package-lock.json .npmrc`,
      RESTART.join(" "),
      "setPaused false",
    ],
  );
  assert.deepEqual(
    logs.filter((line) => line.startsWith("Waiting")),
    [
      "Waiting for 1 autopilot build to finish.",
      "Waiting for 1 autopilot build and 1 session to finish.",
      "Waiting for 1 session to finish.",
    ],
  );
});

test("waits for API runs and charters being written, and says so", async () => {
  const { result, timeline } = await run({
    busy: [
      { builds: 0, sessions: 0, runs: 0, charters: 0 },
      { builds: 1, sessions: 0, runs: 2, charters: 1 },
      { builds: 0, sessions: 0, runs: 1, charters: 0 },
      { builds: 0, sessions: 0, runs: 0, charters: 1 },
    ],
  });
  assert.equal(result.outcome, "deployed");
  const waits = timeline.filter((line) => line.startsWith("Waiting"));
  assert.deepEqual(waits, [
    "Waiting for 1 autopilot build, 2 API runs and 1 app charter to finish.",
    "Waiting for 1 API run to finish.",
    "Waiting for 1 app charter to finish.",
  ]);
  const last = timeline.indexOf("Waiting for 1 app charter to finish.");
  assert.ok(last < timeline.indexOf(`git merge --ff-only --quiet ${NEW}`));
});

test("runs npm ci before the restart only when dependencies changed", async () => {
  const { result, calls } = await run({ dependencies: "package-lock.json\n" });
  assert.equal(result.outcome, "deployed");
  assert.ok(calls.indexOf("npm ci") < calls.indexOf(RESTART.join(" ")));
  assert.ok(calls.indexOf("npm ci") > -1);
});

test("leaves a pause you set alone", async () => {
  const { result, calls, paused } = await run({ paused: true });
  assert.equal(result.outcome, "deployed");
  assert.equal(calls.filter((call) => call.startsWith("setPaused")).length, 0);
  assert.equal(paused, true);
});

test("pauses and resumes with autopilot's polling off, since apps still start builds", async () => {
  const view = { enabled: false, paused: false, running: 0, builds: [] };
  const pauses: boolean[] = [];
  const api = dashboardApi(1, async (input, init) => {
    if (init?.method === "POST") {
      view.paused = (JSON.parse(String(init.body)) as { paused: boolean }).paused;
      pauses.push(view.paused);
    }
    if (String(input).endsWith("/api/activity")) return new Response(null, { status: 404 });
    return Response.json(String(input).endsWith("/api/sessions") ? { sessions: [] } : view);
  });
  const { result, state } = await run({ api });
  assert.equal(result.outcome, "deployed");
  assert.deepEqual(pauses, [true, false]);
  assert.equal(state.resume, false);
});

test("updates a dashboard that isn't running without waiting for it", async () => {
  const { result, calls } = await run({ running: false });
  assert.equal(result.outcome, "deployed");
  assert.equal(calls.filter((call) => call.startsWith("setPaused")).length, 0);
  assert.equal(restarted(calls), 1);
});

test("rolls back a version that doesn't come up, then skips it until a newer commit lands", async () => {
  const file = stateFile();
  const first = await run(
    { dependencies: "package.json\n", comesUp: [false, true], busy: [{ builds: 1, sessions: 0 }] },
    file,
  );
  assert.equal(first.result.outcome, "rolled-back");
  assert.match(first.result.message, /didn't answer within 2 minutes.*Back on aaaaaaa/);
  assert.equal(first.head, OLD);
  assert.equal(first.paused, false);
  assert.deepEqual(
    first.calls.filter((call) => /^(git (merge --ff|reset)|npm|systemctl|setPaused)/.test(call)),
    [
      "setPaused true",
      `git merge --ff-only --quiet ${NEW}`,
      "npm ci",
      RESTART.join(" "),
      `git reset --keep --quiet ${OLD}`,
      "npm ci",
      RESTART.join(" "),
      "setPaused false",
    ],
  );
  assert.equal(first.state.failed?.commit, NEW);

  const second = await run({}, file);
  assert.equal(second.result.outcome, "skipped");
  assert.equal(second.calls.filter((call) => /merge --ff|setPaused/.test(call)).length, 0);

  const third = await run({ upstream: NEWER }, file);
  assert.equal(third.result.outcome, "deployed");
  assert.equal(third.head, NEWER);
  assert.equal(third.state.failed, null);
});

test("a failed npm ci goes back to the old version without restarting", async () => {
  const { result, calls, head, state } = await run({
    dependencies: "package-lock.json\n",
    installs: [false, true],
  });
  assert.equal(result.outcome, "rolled-back");
  assert.match(result.message, /npm ci failed: .*404 nope/);
  assert.equal(head, OLD);
  assert.equal(restarted(calls), 0);
  assert.equal(state.failed?.commit, NEW);
});

test("a restart command that fails is rolled back and restarted on the old version", async () => {
  const { result, calls, head, state } = await run({ restartFails: true });
  assert.equal(result.outcome, "failed");
  assert.match(
    result.message,
    /The restart failed: Job failed\., and on aaaaaaa: The restart failed: Job failed\./,
  );
  assert.equal(head, OLD);
  assert.equal(restarted(calls), 2);
  // Neither version is known to run, so the next run finishes going back.
  assert.deepEqual(state.pending, { from: OLD, to: NEW });
});

test("a fast-forward git refuses changes nothing and resumes autopilot", async () => {
  const { result, calls, paused, state } = await run({
    mergeError:
      "error: Your local changes to the following files would be overwritten by merge:\n\tconfig/switchboard.yaml\nAborting",
  });
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /would be overwritten by merge: config\/switchboard\.yaml Aborting/);
  assert.equal(restarted(calls), 0);
  assert.equal(paused, false);
  // The commit itself didn't fail, so the next run tries it again.
  assert.equal(state.failed, null);
  assert.equal(state.pending, null);
});

test("gives up on a dashboard still busy after the wait limit, resuming autopilot", async () => {
  const { result, calls, paused, state } = await run({ stuck: true, maxWaitMs: 60 * 60_000 });
  assert.equal(result.outcome, "failed");
  assert.equal(result.message, "Still busy after 60 minutes. The next run tries again.");
  assert.equal(calls.filter((call) => call.startsWith("git merge --ff")).length, 0);
  assert.equal(paused, false);
  assert.equal(state.resume, false);
});

test("stopping a deploy while it waits resumes autopilot and changes nothing", async () => {
  const controller = new AbortController();
  const { result, calls, paused } = await run({
    stuck: true,
    signal: controller.signal,
    onSleep: () => controller.abort(),
  });
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /^Stopped while waiting/);
  assert.equal(calls.filter((call) => call.startsWith("git merge --ff")).length, 0);
  assert.equal(paused, false);
});

test("a pause an earlier run couldn't lift is lifted by the next", async () => {
  const file = stateFile({ failed: null, resume: true, pending: null });
  const { result, calls, paused, state } = await run({ upstream: OLD, paused: true }, file);
  assert.equal(result.outcome, "up-to-date");
  assert.ok(calls.includes("setPaused false"));
  assert.equal(paused, false);
  assert.equal(state.resume, false);
});

test("refuses a branch with no upstream, or with commits its upstream lacks", async () => {
  const none = await run({ upstream: null });
  assert.equal(none.result.outcome, "failed");
  assert.match(none.result.message, /no upstream/);
  const ahead = await run({ ancestor: false });
  assert.equal(ahead.result.outcome, "failed");
  assert.match(ahead.result.message, /only fast-forwards/);
  assert.equal(ahead.calls.filter((call) => call.startsWith("setPaused")).length, 0);
});

test("finishes an update that was cut short after the fast-forward", async () => {
  const file = stateFile({ failed: null, resume: false, pending: { from: OLD, to: NEW } });
  const { result, calls, logs, head, state } = await run({ head: NEW }, file);
  assert.equal(result.outcome, "deployed");
  assert.equal(result.message, "Deployed bbbbbbb (was aaaaaaa).");
  assert.equal(head, NEW);
  assert.ok(logs.includes("An update from aaaaaaa to bbbbbbb was cut short. Finishing it."));
  // The installed dependencies may be half done, so npm ci runs whatever changed.
  assert.deepEqual(
    calls.filter((call) => /^(git (merge --ff|reset)|npm|systemctl)/.test(call)),
    ["npm ci", RESTART.join(" ")],
  );
  assert.equal(state.pending, null);
});

test("finishes a rollback that was cut short", async () => {
  const failed = { commit: NEW, reason: "npm ci failed", at: 1 };
  const file = stateFile({ failed, resume: false, pending: { from: OLD, to: NEW } });
  const { result, calls, head, state } = await run({ head: NEW }, file);
  assert.equal(result.outcome, "deployed");
  assert.match(result.message, /^Back on aaaaaaa.*bbbbbbb stays skipped\.$/);
  assert.equal(head, OLD);
  assert.deepEqual(
    calls.filter((call) => /^(git (merge --ff|reset)|npm|systemctl)/.test(call)),
    [`git reset --keep --quiet ${OLD}`, "npm ci", RESTART.join(" ")],
  );
  assert.deepEqual(state, { failed, resume: false, pending: null });
});

test("looks again after pausing, so a build that started just before is waited for", async () => {
  const { result, timeline } = await run({
    busy: [
      { builds: 0, sessions: 0 },
      { builds: 1, sessions: 0 },
    ],
  });
  assert.equal(result.outcome, "deployed");
  const waiting = timeline.indexOf("Waiting for 1 autopilot build to finish.");
  assert.ok(timeline.indexOf("setPaused true") < waiting);
  assert.ok(waiting < timeline.indexOf(`git merge --ff-only --quiet ${NEW}`));
});

test("waits again for a session started while npm ci ran, before restarting", async () => {
  const idle = { builds: 0, sessions: 0 };
  const { result, timeline } = await run({
    dependencies: "package-lock.json\n",
    busy: [idle, idle, { builds: 0, sessions: 1 }],
  });
  assert.equal(result.outcome, "deployed");
  const waiting = timeline.indexOf("Waiting for 1 session to finish.");
  assert.ok(timeline.indexOf("npm ci") < waiting);
  assert.ok(waiting < timeline.indexOf(RESTART.join(" ")));
});

test("changes nothing when it can't tell whether the dashboard is busy", async () => {
  const { result, calls } = await run({ busy: ["error"] });
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /^Couldn't tell whether the dashboard is busy/);
  assert.equal(calls.filter((call) => /setPaused|merge --ff|systemctl/.test(call)).length, 0);
});

test("keeps waiting through a look that fails, rather than taking it as idle", async () => {
  const { result, timeline } = await run({ busy: [{ builds: 0, sessions: 0 }, "error"] });
  assert.equal(result.outcome, "deployed");
  const unknown = timeline.findIndex((line) => line.startsWith("Couldn't tell what"));
  assert.ok(unknown > -1);
  assert.ok(unknown < timeline.indexOf(`git merge --ff-only --quiet ${NEW}`));
});

test("a stop that arrives during the last wait doesn't update", async () => {
  const controller = new AbortController();
  const { result, calls, paused } = await run({
    busy: [
      { builds: 0, sessions: 0 },
      { builds: 0, sessions: 1 },
    ],
    signal: controller.signal,
    onSleep: () => controller.abort(),
  });
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /^Stopped while waiting/);
  assert.equal(calls.filter((call) => /merge --ff|systemctl/.test(call)).length, 0);
  assert.equal(paused, false);
});

const STEPS = /^(git (merge --ff|reset)|npm|systemctl)/;
const RESTARTING = RESTART.join(" ");
const MERGING = `git merge --ff-only --quiet ${NEW}`;
const RESETTING = `git reset --keep --quiet ${OLD}`;

for (const { name, during, steps } of [
  { name: "the fast-forward", during: "git merge --ff", steps: [MERGING] },
  { name: "npm ci", during: "npm ci", steps: [MERGING, "npm ci"] },
  { name: "the restart", during: "systemctl", steps: [MERGING, "npm ci", RESTARTING] },
]) {
  test(`a deploy stopped during ${name} is finished by the next run, not skipped`, async () => {
    const file = stateFile();
    const first = await run({ dependencies: "package-lock.json\n", stop: { during } }, file);
    assert.equal(first.result.outcome, "failed");
    assert.match(first.result.message, /^Stopped partway.*next run/);
    assert.deepEqual(
      first.calls.filter((call) => STEPS.test(call)),
      steps,
    );
    assert.deepEqual(first.state, {
      failed: null,
      resume: false,
      pending: { from: OLD, to: NEW },
    });

    const second = await run({ head: first.head }, file);
    assert.equal(second.result.message, "Deployed bbbbbbb (was aaaaaaa).");
    assert.equal(second.head, NEW);
    assert.equal(restarted(second.calls), 1);
    assert.deepEqual(second.state, { failed: null, resume: false, pending: null });
  });
}

test("a deploy stopped before the restarted dashboard answers isn't rolled back", async () => {
  const controller = new AbortController();
  let sleeps = 0;
  const { result, calls, head, state } = await run({
    comesUp: [false],
    signal: controller.signal,
    onSleep: () => {
      sleeps++;
      controller.abort();
    },
  });
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /^Stopped partway/);
  assert.equal(sleeps, 1);
  assert.equal(head, NEW);
  assert.equal(restarted(calls), 1);
  assert.equal(state.failed, null);
  assert.deepEqual(state.pending, { from: OLD, to: NEW });
});

for (const { name, stop, steps } of [
  { name: "the reset", stop: { during: "git reset" }, steps: [RESETTING] },
  { name: "npm ci", stop: { during: "npm ci", nth: 2 }, steps: [RESETTING, "npm ci"] },
  {
    name: "the restart",
    stop: { during: "systemctl", nth: 2 },
    steps: [RESETTING, "npm ci", RESTARTING],
  },
]) {
  test(`a rollback stopped during ${name} starts no more work, and the next run finishes it`, async () => {
    const file = stateFile();
    const first = await run({ dependencies: "package-lock.json\n", comesUp: [false], stop }, file);
    assert.equal(first.result.outcome, "failed");
    assert.match(first.result.message, /^Stopped partway/);
    assert.deepEqual(
      first.calls.filter((call) => STEPS.test(call)),
      [MERGING, "npm ci", RESTARTING, ...steps],
    );
    // This version did fail before the stop, so it stays skipped.
    assert.equal(first.state.failed?.commit, NEW);
    assert.deepEqual(first.state.pending, { from: OLD, to: NEW });

    const second = await run({ head: first.head }, file);
    assert.match(second.result.message, /^Back on aaaaaaa/);
    assert.equal(second.state.pending, null);
  });
}

test("main needs a restart command", async () => {
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    assert.equal(await main([]), 2);
    assert.equal(await main(["--"]), 2);
    assert.equal(await main(["systemctl"], { SWITCHBOARD_PORT: "nope" }), 2);
  } finally {
    console.error = original;
  }
  assert.match(String(errors[0]), /^Usage: node src\/deploy\.ts -- /);
});

test("dashboardApi reads the real server's activity and pauses autopilot through it", async () => {
  const view = {
    enabled: true,
    paused: false,
    running: 1,
    builds: [{ sessionId: "build-session" }, { sessionId: null }],
  };
  const autopilot = {
    view: () => structuredClone(view),
    setPaused: (paused: boolean) => {
      view.paused = paused;
      return structuredClone(view);
    },
  } as unknown as NonNullable<ServerExtras["autopilot"]>;
  const sessions = {
    list: () => [
      { id: "build-session", status: "running" },
      { id: "chat", status: "running" },
      { id: "done", status: "idle" },
    ],
  } as unknown as NonNullable<ServerExtras["sessions"]>;
  const apps = {
    view: () => ({
      folder: "/srv",
      apps: [
        { name: "Private app", note: "secret idea", writing: true },
        { name: "Written app", writing: false },
        { name: "Older app" },
      ],
    }),
  } as unknown as NonNullable<ServerExtras["apps"]>;
  const ledger = new UsageLedger(":memory:");
  // An API run that goes on until the test lets it finish.
  let finish = () => {};
  const finished = new Promise<void>((resolve) => (finish = resolve));
  let begin = () => {};
  const begun = new Promise<void>((resolve) => (begin = resolve));
  const { adapters } = scriptedAdapters({
    only: async function* () {
      begin();
      await finished;
      yield { type: "text", text: "done" };
    },
  });
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "only", skills: { chat: 8 } })]),
    ledger,
    adapters,
    env: {},
  });
  const app = createServer(engine, undefined, path.resolve(import.meta.dirname, "..", "public"), {
    autopilot,
    sessions,
    apps,
  });
  const connections: (string | undefined)[] = [];
  app.on("request", (req: http.IncomingMessage) => connections.push(req.headers.connection));
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const { port } = app.address() as AddressInfo;
  const api = dashboardApi(port);
  try {
    const work = { paused: false, builds: 1, sessions: 1, charters: 1 };
    const run = fetch(`http://127.0.0.1:${port}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ messages: [{ role: "user", content: "private prompt" }] }),
    }).then((res) => res.text());
    await begun;
    assert.deepEqual(await api.activity(), { ...work, runs: 1 });
    finish();
    await run;
    assert.deepEqual(await api.activity(), { ...work, runs: 0 });
    await api.setPaused(true);
    assert.equal(view.paused, true);
    // A session of a build that is over is work of its own, as the installed updater counts it.
    view.running = 0;
    assert.deepEqual(await api.activity(), {
      paused: true,
      builds: 0,
      sessions: 2,
      runs: 0,
      charters: 1,
    });
  } finally {
    finish();
    await new Promise((resolve) => app.close(resolve));
    ledger.close();
  }
  // No request keeps its connection, so the one after the close is refused, not reset as a kept
  // connection is on Windows.
  assert.deepEqual(connections, ["close", "close", "close", "close", "close"]);
  assert.equal(await api.activity(), null);
});

test("dashboardApi reads builds and sessions from a dashboard too old to report its activity", async () => {
  const asked: string[] = [];
  const api = dashboardApi(1, async (input) => {
    const { pathname } = new URL(String(input));
    asked.push(pathname);
    if (pathname === "/api/autopilot") {
      return Response.json({ paused: true, running: 1, builds: [{ sessionId: "build-session" }] });
    }
    if (pathname === "/api/sessions") {
      const running = ["build-session", "chat"].map((id) => ({ id, status: "running" }));
      return Response.json({ sessions: running });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  });
  const activity = await api.activity();
  assert.deepEqual(activity, { paused: true, builds: 1, sessions: 1 });
  assert.deepEqual(asked, ["/api/activity", "/api/autopilot", "/api/sessions"]);
});

test("dashboardApi takes a failing activity route as unknown, not as an older dashboard", async () => {
  const api = dashboardApi(1, async (input) =>
    String(input).endsWith("/api/activity")
      ? new Response(null, { status: 500 })
      : Response.json({ paused: false, running: 0, builds: [], sessions: [] }),
  );
  await assert.rejects(api.activity(), /GET \/api\/activity answered 500/);
});

test("dashboardApi treats a dashboard that doesn't answer as unknown, not stopped", async () => {
  const silent = http.createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const api = dashboardApi((silent.address() as AddressInfo).port, fetch, 100);
  try {
    await assert.rejects(api.activity(), /GET \/api\/activity failed/);
  } finally {
    silent.closeAllConnections();
    await new Promise((resolve) => silent.close(resolve));
  }
});

test("a failed or rolled-back deploy alerts once per failure, and a working one clears them", async () => {
  const sent: Alert[] = [];
  const alerts = new Alerts({
    channel: alertChannel({ SWITCHBOARD_ALERT_URL: "https://ntfy.sh/deploys-123" }),
    file: null,
    env: {},
    send: async (alert) => {
      sent.push(alert);
    },
    log: () => {},
  });
  const rolledBack: DeployResult = {
    outcome: "rolled-back",
    message:
      "npm ci failed: ERESOLVE. Back on aaaaaaa; bbbbbbb is skipped until a newer commit lands.",
  };
  const refused: DeployResult = {
    outcome: "failed",
    message: "Couldn't fast-forward to ccccccc: config/switchboard.yaml would be overwritten",
  };

  await alertDeploy(alerts, rolledBack);
  // The next checks skip the rolled-back commit, or fail the same way: no new alert.
  await alertDeploy(alerts, { outcome: "skipped", message: "bbbbbbb was rolled back." });
  await alertDeploy(alerts, refused);
  await alertDeploy(alerts, refused);
  assert.deepEqual(
    sent.map((alert) => alert.title),
    ["A deploy was rolled back", "A deploy failed"],
  );
  assert.match(sent[0]?.message ?? "", /^npm ci failed: ERESOLVE\. Back on aaaaaaa;/);
  assert.match(sent[1]?.message ?? "", /journalctl --user -u model-switchboard-deploy/);

  // Stopped by systemd while it waited: nothing went wrong.
  await alertDeploy(
    alerts,
    { outcome: "failed", message: "Stopped while waiting for the dashboard to be idle." },
    true,
  );
  assert.equal(sent.length, 2);

  await alertDeploy(alerts, { outcome: "up-to-date", message: "Up to date at ccccccc." });
  await alertDeploy(alerts, refused);
  assert.equal(sent.length, 3);
});
