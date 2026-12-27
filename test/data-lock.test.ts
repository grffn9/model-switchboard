import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { holdDataFolder } from "../src/data-lock.ts";
import { freePort } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "..");
const lockModule = pathToFileURL(path.join(root, "src", "data-lock.ts")).href;

/** Ends each process the test under way has started. */
const stops = new Set<() => Promise<void>>();

/** A folder for one test. Its processes end first, since Windows won't delete a file in use. */
async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "switchboard-lock-"));
  t.after(async () => {
    const ending = [...stops].map((stop) => stop());
    stops.clear();
    await Promise.all(ending);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return dir;
}

async function until(met: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const end = Date.now() + 20_000;
  while (!(await met())) {
    assert.ok(Date.now() < end, `Timed out waiting until ${what}`);
    await sleep(50);
  }
}

/** What `wait` resolves to, or a failure that says what didn't happen in time. */
async function inTime<T>(wait: Promise<T>, what: string, log: () => string = () => ""): Promise<T> {
  const limit = new AbortController();
  const late = sleep(30_000, null, { signal: limit.signal }).then(
    () => assert.fail(`Timed out waiting until ${what}\n${log()}`),
    () => assert.fail("It was in time"),
  );
  try {
    return await Promise.race([wait, late]);
  } finally {
    late.catch(() => {});
    limit.abort();
  }
}

/** Another process that tries to take the folder. `said` is "held", or why it couldn't. */
async function otherProcess(folder: string, port: number, waitMs = 0) {
  const script = `
    import { holdDataFolder } from ${JSON.stringify(lockModule)};
    try {
      globalThis.release = await holdDataFolder(${JSON.stringify(folder)}, ${port}, ${waitMs});
      console.log("held");
      setInterval(() => {}, 1000);
    } catch (error) {
      console.log(error.message);
    }`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += String(chunk)));
  const ended = once(child, "exit");
  const crash = async () => {
    child.kill("SIGKILL");
    await inTime(ended, "the other process ends");
  };
  stops.add(crash);
  const [line] = (await inTime(
    once(child.stdout, "data"),
    "the other process says how it went",
    () => errors,
  )) as [Buffer];
  return { said: String(line).trim(), crash };
}

test("a data folder in use is refused, saying where the dashboard that has it is", async (t) => {
  const folder = path.join(await tempDir(t), "data");
  const release = await holdDataFolder(folder, 4321, 0);
  const second = await otherProcess(folder, 4322);
  assert.equal(
    second.said,
    `Model Switchboard is already running at http://localhost:4321 with the data in ${folder}. ` +
      "Use that one, or stop it before starting another.",
  );
  // Being refused neither lets the first one's lock go nor changes what it says.
  assert.match((await otherProcess(folder, 4323)).said, /already running at .*:4321 /);
  // Nor does it matter to another folder, such as a worktree's.
  const other = await holdDataFolder(path.join(path.dirname(folder), "other"), 4324, 0);
  other();

  release();
  release();
  assert.deepEqual(readdirSync(folder), ["dashboard.lock"]);
  assert.equal((await otherProcess(folder, 4322)).said, "held");
});

test("a dashboard that crashed doesn't block the next start", async (t) => {
  const folder = await tempDir(t);
  const first = await otherProcess(folder, 4321);
  assert.equal(first.said, "held");
  await assert.rejects(holdDataFolder(folder, 4322, 0), /already running at .*:4321 /);
  await first.crash();
  // It never got to clean up.
  assert.ok(existsSync(path.join(folder, "dashboard.json")));
  const release = await holdDataFolder(folder, 4322);
  assert.match((await otherProcess(folder, 4323)).said, /already running at .*:4322 /);
  release();
});

test("what an earlier run left behind never counts as a running dashboard", async (t) => {
  const folder = await tempDir(t);
  // This very process's id, as a container that restarts gives its program the same one again.
  for (const left of ["", "{", `{"pid":${process.pid},"port":4321}`, "\0".repeat(5000)]) {
    writeFileSync(path.join(folder, "dashboard.lock"), left);
    writeFileSync(path.join(folder, "dashboard.json"), left);
    const release = await holdDataFolder(folder, 4322);
    assert.match((await otherProcess(folder, 4323)).said, /already running at .*:4322 /);
    release();
  }
});

test("a dashboard whose address can't be read is still not joined by a second", async (t) => {
  const folder = await tempDir(t);
  const release = await holdDataFolder(folder, 4321, 0);
  for (const left of ["{", "null", '{"port":"http://example.com"}']) {
    writeFileSync(path.join(folder, "dashboard.json"), left);
    await assert.rejects(holdDataFolder(folder, 4322, 0), {
      message:
        `Model Switchboard is already running with the data in ${folder}. ` +
        "Use that one, or stop it before starting another.",
    });
  }
  release();
});

test("of several starts at once, exactly one gets the folder", async (t) => {
  const folder = await tempDir(t);
  // A damaged lock file is the harder case: every one of them clears it.
  writeFileSync(path.join(folder, "dashboard.lock"), "damaged");
  const starts = await Promise.all(
    [4321, 4322, 4323, 4324].map((port) => otherProcess(folder, port, 1000)),
  );
  const said = starts.map((start) => start.said);
  assert.equal(said.filter((line) => line === "held").length, 1, said.join("\n"));
  assert.equal(said.filter((line) => line.includes("already running at")).length, 3);
});

test("a start waits for a dashboard that is still ending", async (t) => {
  const folder = await tempDir(t);
  const first = await otherProcess(folder, 4321);
  const second = holdDataFolder(folder, 4322, 10_000);
  await sleep(300);
  await first.crash();
  (await second)();
});

test("a folder whose lock can't be used is warned about, not refused", async (t) => {
  const folder = await tempDir(t);
  mkdirSync(path.join(folder, "dashboard.lock"));
  const warned = t.mock.method(console, "warn", () => {});
  const release = await holdDataFolder(folder, 4321, 0);
  release();
  assert.equal(warned.mock.callCount(), 1);
  assert.match(String(warned.mock.calls[0]?.arguments[0]), /^Couldn't check whether another/);
});

/** Starts src/main.ts on `dir`, as an installed copy does, so it uses none of your own data. */
function startDashboard(dir: string, port: number) {
  const app = fork(path.join(root, "src", "main.ts"), [], {
    env: {
      ...process.env,
      SWITCHBOARD_INSTALL: dir,
      HOME: dir,
      USERPROFILE: dir,
      SWITCHBOARD_CONFIG: path.join(dir, "test.yaml"),
      SWITCHBOARD_DB: "",
      SWITCHBOARD_SESSIONS: "",
      SWITCHBOARD_SETTINGS: "",
      SWITCHBOARD_PORT: String(port),
      SWITCHBOARD_UPDATES: "false",
      SWITCHBOARD_ALERT_URL: "",
      SWITCHBOARD_TEST_KEY: "invented",
      // Never your GitHub sign-in, even if a recovery that shouldn't happen does.
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
    },
    silent: true,
  });
  let log = "";
  app.stdout?.on("data", (chunk) => (log += String(chunk)));
  app.stderr?.on("data", (chunk) => (log += String(chunk)));
  const said = () => log;
  const ready = once(app, "message").then(([message]) => (message as { ready: string }).ready);
  // Not "close", which also waits for whatever the dashboard started that has its output open.
  const exited = once(app, "exit").then(([code]) => code as number | null);
  stops.add(async () => {
    app.kill("SIGKILL");
    await inTime(exited, "a dashboard ends", said);
    app.stdout?.destroy();
    app.stderr?.destroy();
  });
  return {
    app,
    ended: () => inTime(exited, "a dashboard ends", said),
    /** Its address once it is up. */
    ready: () =>
      inTime(
        Promise.race([ready, exited.then(() => assert.fail(`It ended:\n${log}`))]),
        "a dashboard is up",
        said,
      ),
    /** What it logged and its exit code, once it gives up. */
    async refused() {
      const code = await inTime(
        Promise.race([exited, ready.then(() => assert.fail(`It started:\n${log}`))]),
        "a second dashboard gives up",
        said,
      );
      await until(() => log.includes("\n"), "it has said why");
      return { code, log };
    },
  };
}

test("a second dashboard stops before it touches the first one's live work", async (t) => {
  const dir = await tempDir(t);
  // A model server that is up but never answers a prompt, so the session it is asked in keeps
  // running.
  let prompts = 0;
  const model = http.createServer((req, res) => {
    if (req.method === "POST") prompts++;
    else res.setHeader("content-type", "application/json").end('{"data":[{"id":"m"}]}');
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => {
    model.closeAllConnections();
    model.close();
  });
  writeFileSync(
    path.join(dir, "test.yaml"),
    JSON.stringify({
      workspaces: { roots: [dir] },
      accounts: { oa: { label: "OpenAI", kind: "api" } },
      backends: [
        {
          id: "gpt",
          account: "oa",
          adapter: "openai",
          baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
          model: "m",
          apiKeyEnv: "SWITCHBOARD_TEST_KEY",
          trust: "high",
          skills: { chat: 8 },
        },
      ],
    }),
  );
  const port = await freePort();
  const first = startDashboard(dir, port);
  const url = await first.ready();

  const post = async (route: string, body: object) => {
    const response = await fetch(`${url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.ok(response.ok, `${route}: ${response.status}`);
    return response.json();
  };
  const { id } = (await post("/api/sessions", {})) as { id: string };
  await post(`/api/sessions/${id}/messages`, { text: "Hello" });
  const data = path.join(dir, "user", "data");
  const sessionFile = path.join(data, "sessions", `${id}.json`);
  const status = () => (JSON.parse(readFileSync(sessionFile, "utf8")) as { status: string }).status;
  await until(() => prompts > 0, "the model is asked");
  assert.equal(status(), "running");

  // A build as the first one saves it while its agent works, with changes not committed yet.
  const worktree = path.join(data, "worktrees", "me-app-7-x");
  mkdirSync(worktree, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("commit", "--quiet", "--allow-empty", "--message", "Start");
  const head = git("rev-parse", "HEAD");
  writeFileSync(path.join(worktree, "half-done.txt"), "half");
  const autopilotFile = path.join(data, "autopilot.json");
  const build = {
    id: "example.invalid/app#7",
    repo: "example.invalid/app",
    folder: worktree,
    issue: 7,
    title: "Add x",
    url: "http://localhost/7",
    state: "building",
    branch: "switchboard/7-x",
    worktree,
    sessionId: null,
    prUrl: null,
    note: "",
    round: 0,
    models: [],
    builders: [],
    cleanup: true,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  writeFileSync(
    autopilotFile,
    JSON.stringify({ paused: false, started: [], builds: [build], tracksBuilders: true }),
  );
  const saved = [sessionFile, autopilotFile].map((file) => readFileSync(file, "utf8"));

  // Started the same way again, and on another port as the old message advised.
  for (const other of [port, await freePort()]) {
    const { code, log } = await startDashboard(dir, other).refused();
    assert.equal(code, 1);
    assert.ok(log.includes(`already running at http://localhost:${port} `), log);
    assert.doesNotMatch(log, /SWITCHBOARD_PORT/);
    assert.deepEqual(
      [sessionFile, autopilotFile].map((file) => readFileSync(file, "utf8")),
      saved,
    );
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("status", "--porcelain"), "?? half-done.txt");
  }
  const { sessions } = (await (await fetch(`${url}/api/sessions`)).json()) as {
    sessions: { status: string }[];
  };
  assert.deepEqual(
    sessions.map((session) => session.status),
    ["running"],
  );

  // Once it has crashed, the next start does recover what it left, and stops cleanly.
  writeFileSync(autopilotFile, JSON.stringify({ builds: [] }));
  first.app.kill("SIGKILL");
  await first.ended();
  const next = startDashboard(dir, port);
  await next.ready();
  assert.equal(status(), "failed");
  next.app.send("stop");
  await next.ended();
  assert.equal(existsSync(path.join(data, "dashboard.json")), false);
});
