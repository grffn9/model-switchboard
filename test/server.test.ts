import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Engine } from "../src/engine.ts";
import { LiveUsage } from "model-backends";
import { FolderPickerError } from "../src/folder-picker.ts";
import { AppError } from "../src/orchestrator.ts";
import { createServer, isAllowedRequest } from "../src/server.ts";
import type { ServerExtras } from "../src/server.ts";
import { SessionStore } from "../src/sessions.ts";
import { BackendError } from "../src/types.ts";
import type { RunEvent } from "../src/types.ts";
import { UsageLedger } from "model-backends";
import { makeAccount, makeBackend, makeConfig, replies, scriptedAdapters } from "./helpers.ts";

let server: http.Server;
let ledger: UsageLedger;
let port: number;

before(async () => {
  ledger = new UsageLedger(":memory:");
  const { adapters } = scriptedAdapters({ only: replies("streamed") });
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "only", skills: { chat: 8 } })]),
    ledger,
    adapters,
    env: {},
  });
  server = createServer(engine, undefined, path.resolve(import.meta.dirname, "..", "public"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  ledger.close();
});

function request(
  method: string,
  url: string,
  options: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: url, headers: options.headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

test("isAllowedRequest accepts loopback only", () => {
  assert.equal(isAllowedRequest("localhost:4319"), true);
  assert.equal(isAllowedRequest("127.0.0.1:4319", "http://127.0.0.1:4319"), true);
  assert.equal(isAllowedRequest("evil.test:4319"), false);
  assert.equal(isAllowedRequest("localhost:4319", "https://evil.test"), false);
  assert.equal(isAllowedRequest(undefined), false);
});

test("a rebinding Host header is rejected", async () => {
  const res = await request("GET", "/api/status", { headers: { host: "evil.test" } });
  assert.equal(res.status, 403);
});

test("a cross-site POST is rejected before it can run a prompt", async () => {
  const res = await request("POST", "/api/run", {
    headers: { origin: "https://evil.test", "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 403);
});

test("POST requires JSON", async () => {
  const res = await request("POST", "/api/run", {
    headers: { "content-type": "text/plain" },
    body: "{}",
  });
  assert.equal(res.status, 415);
});

test("serves the dashboard with a strict content policy", async () => {
  const res = await request("GET", "/");
  assert.equal(res.status, 200);
  assert.match(res.body, /Model Switchboard/);
  assert.match(String(res.headers["content-security-policy"]), /script-src 'self'/);
});

test("serves the sidebar module, and every module the page imports, as JavaScript", async () => {
  const app = await readFile(path.resolve(import.meta.dirname, "..", "public", "app.js"), "utf8");
  const imported = [...app.matchAll(/^import [^;]+ from "\.(\/[\w.-]+\.js)";/gm)].map(
    (match) => match[1] as string,
  );
  for (const url of new Set(["/sidebar.js", ...imported])) {
    const res = await request("GET", url);
    assert.equal(res.status, 200, `${url} is not served`);
    assert.match(String(res.headers["content-type"]), /^text\/javascript/);
  }
});

test("serves every font the stylesheet loads, and lets the page use only its own fonts", async () => {
  const css = await readFile(
    path.resolve(import.meta.dirname, "..", "public", "styles.css"),
    "utf8",
  );
  const fonts = [...css.matchAll(/url\("?(\/fonts\/[\w.-]+\.woff2)"?\)/g)].map(
    (match) => match[1] as string,
  );
  assert.ok(fonts.length > 0, "the stylesheet loads no fonts");
  for (const url of new Set(fonts)) {
    const res = await request("GET", url);
    assert.equal(res.status, 200, `${url} is not served`);
    assert.equal(res.headers["content-type"], "font/woff2");
    assert.match(String(res.headers["content-security-policy"]), /font-src 'self'[;\s]/);
  }
});

test("does not serve files outside the allowlist", async () => {
  const res = await request("GET", "/../package.json");
  assert.equal(res.status, 404);
});

test("streams a run as NDJSON", async () => {
  const res = await request("POST", "/api/run", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(res.status, 200);
  const events = res.body
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as RunEvent);
  assert.deepEqual(
    events.map((event) => event.type),
    ["decision", "attempt", "text", "done"],
  );
});

test("status reports accounts, backends and recent calls", async () => {
  const res = await request("GET", "/api/status");
  const status = JSON.parse(res.body) as { accounts: unknown[]; backends: { id: string }[] };
  assert.equal(status.accounts.length, 1);
  assert.equal(status.backends[0]?.id, "only");
});

test("status reads live usage before answering", async () => {
  const liveLedger = new UsageLedger(":memory:");
  const engine = new Engine({
    config: makeConfig(
      [makeBackend({ id: "only", skills: { chat: 8 } })],
      [makeAccount("main", { liveUsage: { source: "copilot" } })],
    ),
    ledger: liveLedger,
    adapters: scriptedAdapters({}).adapters,
    liveUsage: new LiveUsage({
      copilot: async () => [
        {
          window: "month",
          metric: "credits",
          used: 25,
          limit: 100,
          remaining: 0.75,
          resetsAt: null,
        },
      ],
    }),
    env: {},
  });
  const liveServer = createServer(
    engine,
    undefined,
    path.resolve(import.meta.dirname, "..", "public"),
  );
  await new Promise<void>((resolve) => liveServer.listen(0, "127.0.0.1", resolve));
  try {
    const { port: livePort } = liveServer.address() as AddressInfo;
    const res = await fetch(`http://localhost:${livePort}/api/status`);
    const status = (await res.json()) as {
      accounts: { source: string; limits: { metric: string }[] }[];
    };
    assert.equal(status.accounts[0]?.source, "provider");
    assert.equal(status.accounts[0]?.limits[0]?.metric, "credits");
  } finally {
    await new Promise((resolve) => liveServer.close(resolve));
    liveLedger.close();
  }
});

test("resuming a backend clears only that backend's pause", async () => {
  const pauseLedger = new UsageLedger(":memory:");
  // A model the provider listed has a slash in its id.
  const ids = ["main/flash-3.5", "opus"];
  const engine = new Engine({
    config: makeConfig(ids.map((id) => makeBackend({ id, skills: { chat: 8 } }))),
    ledger: pauseLedger,
    adapters: scriptedAdapters({}).adapters,
    env: {},
  });
  const until = Date.now() + 3_600_000;
  for (const id of ids) pauseLedger.setModelCooldown(id, until, "Provider limit reached");
  const pauseServer = createServer(
    engine,
    undefined,
    path.resolve(import.meta.dirname, "..", "public"),
  );
  await new Promise<void>((resolve) => pauseServer.listen(0, "127.0.0.1", resolve));
  try {
    const { port: pausePort } = pauseServer.address() as AddressInfo;
    const resume = (backend?: string) =>
      fetch(`http://localhost:${pausePort}/api/backends/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ backend }),
      });
    const res = await resume("main/flash-3.5");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(pauseLedger.modelCooldown("main/flash-3.5"), null);
    assert.equal(pauseLedger.modelCooldown("opus")?.until, until);

    const unknown = await resume("nope");
    assert.equal(unknown.status, 400);
    assert.match(((await unknown.json()) as { error: string }).error, /Unknown backend: nope/);
    assert.equal((await resume()).status, 400);
    assert.equal(pauseLedger.modelCooldown("opus")?.until, until);
  } finally {
    await new Promise((resolve) => pauseServer.close(resolve));
    pauseLedger.close();
  }
});

test("Check now re-reads an account's usage at once", async () => {
  const liveLedger = new UsageLedger(":memory:");
  let reads = 0;
  const engine = new Engine({
    config: makeConfig(
      [makeBackend({ id: "only", skills: { chat: 8 } })],
      [makeAccount("main", { liveUsage: { source: "copilot" } })],
    ),
    ledger: liveLedger,
    adapters: scriptedAdapters({}).adapters,
    liveUsage: new LiveUsage({
      copilot: async () => {
        reads += 1;
        const used = reads === 1 ? 100 : 0;
        return [
          {
            window: "month",
            metric: "credits",
            used,
            limit: 100,
            remaining: 1 - used / 100,
            resetsAt: null,
          },
        ];
      },
    }),
    env: {},
  });
  const liveServer = createServer(
    engine,
    undefined,
    path.resolve(import.meta.dirname, "..", "public"),
  );
  await new Promise<void>((resolve) => liveServer.listen(0, "127.0.0.1", resolve));
  try {
    const { port: livePort } = liveServer.address() as AddressInfo;
    const base = `http://localhost:${livePort}`;
    await fetch(`${base}/api/status`);
    const post = (account: string) =>
      fetch(`${base}/api/accounts/${account}/usage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    const res = await post("main");
    const status = (await res.json()) as { accounts: { headroom: number }[] };
    assert.equal(reads, 2);
    assert.equal(status.accounts[0]?.headroom, 1);
    assert.equal((await post("nope")).status, 400);
  } finally {
    await new Promise((resolve) => liveServer.close(resolve));
    liveLedger.close();
  }
});

async function sessionServer(dir: string, folderPicker?: ServerExtras["folderPicker"]) {
  const sessionLedger = new UsageLedger(":memory:");
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { adapters } = scriptedAdapters({
    only: async function* (input) {
      yield { type: "text", text: "working… " };
      await Promise.race([
        gate,
        new Promise((resolve) => input.signal.addEventListener("abort", resolve)),
      ]);
      if (input.signal.aborted) throw new BackendError("cancelled", "Request cancelled");
      yield { type: "text", text: "done" };
    },
  });
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "only", skills: { chat: 8 } })]),
    ledger: sessionLedger,
    adapters,
    env: {},
  });
  const sessions = new SessionStore(engine, null);
  const app = createServer(engine, undefined, path.resolve(import.meta.dirname, "..", "public"), {
    sessions,
    workspaceRoots: [dir],
    folderPicker,
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const base = `http://localhost:${(app.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const close = async () => {
    await new Promise((resolve) => app.close(resolve));
    sessionLedger.close();
  };
  return { base, call, release, sessions, close };
}

test("sessions run on the server, outlive the page that started them, and can be followed", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const { base, call, release, sessions, close } = await sessionServer(dir);
  try {
    const created = await call("POST", "/api/sessions", { folder: null });
    assert.equal(created.status, 200);
    const id = String(created.body.id);
    assert.equal((await call("POST", `/api/sessions/${id}/messages`, { text: "hi" })).status, 202);
    assert.equal(
      (await call("POST", `/api/sessions/${id}/messages`, { text: "again" })).status,
      409,
    );

    // A follower that disconnects early does not stop the run.
    const early = new AbortController();
    const first = await fetch(`${base}/api/sessions/${id}/events?from=0`, { signal: early.signal });
    assert.equal(first.headers.get("content-type"), "application/x-ndjson");
    early.abort();

    const listed = await call("GET", "/api/sessions");
    const summary = (listed.body.sessions as { id: string; status: string }[])[0];
    assert.deepEqual([summary?.id, summary?.status], [id, "running"]);

    const follower = await fetch(`${base}/api/sessions/${id}/events?from=2`);
    release();
    const events = (await follower.text())
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as RunEvent).type);
    assert.deepEqual(events, ["text", "text", "done"]);
    await sessions.idle();

    const session = await call("GET", `/api/sessions/${id}`);
    const messages = session.body.messages as { content: string }[];
    assert.equal(messages[1]?.content, "working… done");
    assert.equal(session.body.unread, true);
    await call("POST", `/api/sessions/${id}/seen`, {});
    assert.equal((await call("GET", `/api/sessions/${id}`)).body.unread, false);

    assert.equal((await call("DELETE", `/api/sessions/${id}`)).status, 200);
    assert.equal((await call("GET", `/api/sessions/${id}`)).status, 404);
  } finally {
    release();
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("several sessions can be deleted in one request, and a running one stops it", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const { call, release, sessions, close } = await sessionServer(dir);
  try {
    const create = async () => String((await call("POST", "/api/sessions", {})).body.id);
    const [a, b, c] = [await create(), await create(), await create()];
    const deleted = await call("POST", "/api/sessions/delete", { ids: [a, b] });
    assert.deepEqual([deleted.status, deleted.body], [200, { ok: true }]);
    const left = (await call("GET", "/api/sessions")).body.sessions as { id: string }[];
    assert.deepEqual(
      left.map((session) => session.id),
      [c],
    );

    for (const body of [{}, { ids: [] }, { ids: "x" }, { ids: [5] }]) {
      assert.equal((await call("POST", "/api/sessions/delete", body)).status, 400);
    }
    assert.equal((await call("POST", "/api/sessions/delete", { ids: ["nope"] })).status, 404);

    await call("POST", `/api/sessions/${c}/messages`, { text: "hi" });
    assert.equal((await call("POST", "/api/sessions/delete", { ids: [c] })).status, 409);
    release();
    await sessions.idle();
  } finally {
    release();
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("several sessions can be archived or restored in one request, and a running one stops it", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const { call, release, sessions, close } = await sessionServer(dir);
  try {
    const create = async () => String((await call("POST", "/api/sessions", {})).body.id);
    const [a, b, c] = [await create(), await create(), await create()];
    const archived = async () => {
      const listed = (await call("GET", "/api/sessions")).body.sessions as {
        id: string;
        archived: boolean;
      }[];
      return [a, b, c].filter((id) => listed.find((session) => session.id === id)?.archived);
    };
    const shelved = await call("POST", "/api/sessions/archive", { ids: [a, b] });
    assert.deepEqual([shelved.status, shelved.body], [200, { ok: true }]);
    assert.deepEqual(await archived(), [a, b]);
    const restored = await call("POST", "/api/sessions/restore", { ids: [a] });
    assert.deepEqual([restored.status, restored.body], [200, { ok: true }]);
    assert.deepEqual(await archived(), [b]);

    for (const route of ["/api/sessions/archive", "/api/sessions/restore"]) {
      for (const body of [{}, { ids: [] }, { ids: "x" }, { ids: [5] }]) {
        assert.equal((await call("POST", route, body)).status, 400);
      }
      assert.equal((await call("POST", route, { ids: ["nope"] })).status, 404);
    }

    await call("POST", `/api/sessions/${c}/messages`, { text: "hi" });
    const refused = await call("POST", "/api/sessions/archive", { ids: [a, c] });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "Stop the running sessions before archiving them");
    assert.equal(
      (await call("POST", "/api/sessions/restore", { ids: [b, c] })).status,
      409,
      "restoring is refused too",
    );
    assert.deepEqual(await archived(), [b]);
    release();
    await sessions.idle();
  } finally {
    release();
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session can be renamed, archived and restored over the API", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const { call, release, sessions, close } = await sessionServer(dir);
  try {
    const id = String((await call("POST", "/api/sessions", {})).body.id);

    const renamed = await call("POST", `/api/sessions/${id}/rename`, { title: "Release notes" });
    assert.deepEqual([renamed.status, renamed.body.title], [200, "Release notes"]);
    assert.equal((await call("GET", `/api/sessions/${id}`)).body.title, "Release notes");
    assert.equal((await call("POST", `/api/sessions/${id}/rename`, { title: " " })).status, 400);
    assert.equal((await call("POST", `/api/sessions/${id}/rename`, { title: 5 })).status, 400);
    assert.equal((await call("POST", "/api/sessions/nope/rename", { title: "x" })).status, 404);

    const archived = await call("POST", `/api/sessions/${id}/archive`, {});
    assert.deepEqual([archived.status, archived.body.archived], [200, true]);
    const listed = (await call("GET", "/api/sessions")).body.sessions as { archived: boolean }[];
    assert.equal(listed[0]?.archived, true);
    const restored = await call("POST", `/api/sessions/${id}/restore`, {});
    assert.deepEqual([restored.status, restored.body.archived], [200, false]);

    await call("POST", `/api/sessions/${id}/messages`, { text: "hi" });
    assert.equal((await call("POST", `/api/sessions/${id}/archive`, {})).status, 409);
    release();
    await sessions.idle();
  } finally {
    release();
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop ends a session's run", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const { call, sessions, close } = await sessionServer(dir);
  try {
    const id = String((await call("POST", "/api/sessions", {})).body.id);
    await call("POST", `/api/sessions/${id}/messages`, { text: "hi" });
    assert.equal((await call("POST", `/api/sessions/${id}/stop`, {})).status, 200);
    await sessions.idle();
    assert.equal((await call("GET", `/api/sessions/${id}`)).body.status, "failed");
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rerun runs a session's last prompt again on the model you pick", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const { call, release, sessions, close } = await sessionServer(dir);
  try {
    const id = String((await call("POST", "/api/sessions", {})).body.id);
    const early = await call("POST", `/api/sessions/${id}/rerun`, { hints: { backend: "only" } });
    assert.deepEqual([early.status, early.body.error], [409, "Nothing to rerun yet"]);

    await call("POST", `/api/sessions/${id}/messages`, { text: "hi" });
    release();
    await sessions.idle();

    assert.equal((await call("POST", `/api/sessions/${id}/rerun`, { hints: {} })).status, 400);
    const rerun = await call("POST", `/api/sessions/${id}/rerun`, {
      hints: { backend: "only", effort: "auto" },
    });
    assert.equal(rerun.status, 202);
    await sessions.idle();
    const messages = (await call("GET", `/api/sessions/${id}`)).body.messages as {
      superseded?: boolean;
    }[];
    assert.deepEqual(
      messages.map((message) => message.superseded ?? false),
      [false, true, false],
    );
  } finally {
    release();
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("folders lists your roots' folders and the ones sessions used, and checks a new one", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  mkdirSync(path.join(dir, "model-switchboard"));
  const { call, close } = await sessionServer(dir);
  try {
    const repo = path.join(dir, "model-switchboard");
    const outside = mkdtempSync(path.join(os.tmpdir(), "switchboard-other-"));
    await call("POST", "/api/sessions", { folder: outside });
    const folders = await call("GET", "/api/folders");
    assert.deepEqual(folders.body.roots, [dir]);
    assert.deepEqual(folders.body.folders, [{ path: repo, name: "model-switchboard" }]);
    assert.deepEqual(folders.body.recent, [{ path: outside, name: path.basename(outside) }]);
    rmSync(outside, { recursive: true, force: true });

    const bad = await call("POST", "/api/sessions", { folder: path.join(dir, "missing") });
    assert.equal(bad.status, 400);
    assert.match(String(bad.body.error), /folder not found/);
    assert.equal((await call("GET", "/api/sessions/nope")).status, 404);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A folder picker the test answers by hand. Each pick waits for `answer` unless told up front. */
function fakePicker(available = true) {
  const starts: (string | undefined)[] = [];
  const signals: AbortSignal[] = [];
  let answer: (value: string | null | Error) => void = () => {};
  const picker = {
    available,
    pick(start: string | undefined, signal: AbortSignal) {
      starts.push(start);
      signals.push(signal);
      return new Promise<string | null>((resolve, reject) => {
        answer = (value) => (value instanceof Error ? reject(value) : resolve(value));
        signal.addEventListener("abort", () => resolve(null));
      });
    },
  };
  return { picker, starts, signals, answer: (value: string | null | Error) => answer(value) };
}

/** Waits until `ready` holds, failing the test rather than hanging if it never does. */
async function until(ready: () => boolean, what: string) {
  const deadline = Date.now() + 2000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Waits until the fake picker has been opened `count` times. */
function opened(starts: unknown[], count: number) {
  return until(() => starts.length >= count, `the folder picker to open ${count} time(s)`);
}

test("folders says whether a folder picker can open on this machine", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  for (const available of [true, false]) {
    const { call, close } = await sessionServer(dir, fakePicker(available).picker);
    try {
      assert.equal((await call("GET", "/api/folders")).body.canPick, available);
    } finally {
      await close();
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test("pick opens the picker in the folder asked for, or the first root, and returns the choice", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const chosen = path.join(dir, "model-switchboard");
  mkdirSync(chosen);
  const { picker, starts, answer } = fakePicker();
  const { call, close } = await sessionServer(dir, picker);
  try {
    const pick = async (body: unknown, value: string | null) => {
      const response = call("POST", "/api/folders/pick", body);
      await opened(starts, starts.length + 1);
      answer(value);
      return response;
    };
    const picked = await pick({ start: chosen }, chosen);
    assert.equal(picked.status, 200);
    assert.deepEqual(picked.body, { path: chosen });
    assert.equal(starts[0], chosen);

    const cancelled = await pick({}, null);
    assert.deepEqual(cancelled.body, { path: null });
    assert.equal(starts[1], dir);

    // A start that is relative or gone falls back to the first root.
    await pick({ start: "model-switchboard" }, null);
    await pick({ start: path.join(dir, "missing") }, null);
    assert.deepEqual(starts.slice(2), [dir, dir]);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only one folder picker opens at a time", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const { picker, starts, answer } = fakePicker();
  const { call, close } = await sessionServer(dir, picker);
  try {
    const first = call("POST", "/api/folders/pick", {});
    await opened(starts, 1);
    const second = await call("POST", "/api/folders/pick", {});
    assert.equal(second.status, 409);
    assert.match(String(second.body.error), /already open/);
    answer(null);
    assert.equal((await first).status, 200);

    const again = call("POST", "/api/folders/pick", {});
    await opened(starts, 2);
    answer(dir);
    assert.deepEqual((await again).body, { path: dir });
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a machine with no folder picker, or a picker that fails, answers with the reason", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const { picker, starts, answer } = fakePicker();
  const { call, close } = await sessionServer(dir, picker);
  try {
    const missing = call("POST", "/api/folders/pick", {});
    await opened(starts, 1);
    answer(new FolderPickerError("No folder picker found. Install zenity or kdialog.", true));
    assert.equal((await missing).status, 501);
    assert.match(String((await missing).body.error), /zenity or kdialog/);

    const failed = call("POST", "/api/folders/pick", {});
    await opened(starts, 2);
    answer(new FolderPickerError("The folder picker failed: boom"));
    assert.equal((await failed).status, 500);
    assert.match(String((await failed).body.error), /boom/);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("closing the page's request closes the folder picker", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const { picker, starts, signals, answer } = fakePicker();
  const { base, call, close } = await sessionServer(dir, picker);
  try {
    const controller = new AbortController();
    const request = fetch(`${base}/api/folders/pick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: controller.signal,
    }).catch(() => null);
    await opened(starts, 1);
    controller.abort();
    await request;
    await until(() => signals[0]?.aborted === true, "the picker to be closed");
    // Once it has closed, another picker can open.
    const next = call("POST", "/api/folders/pick", {});
    await opened(starts, 2);
    answer(null);
    assert.equal((await next).status, 200);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the autopilot routes show its view, pause it, remove a build and check now", async () => {
  const view = { enabled: true, paused: false, builds: [] as unknown[] };
  let polls = 0;
  const readied: unknown[][] = [];
  const autopilot = {
    view: () => structuredClone(view),
    setPaused: (paused: boolean) => {
      view.paused = paused;
      return structuredClone(view);
    },
    setMaxPerDay: (maxPerDay: number) => {
      if (maxPerDay > 100) throw new RangeError("Give a whole number from 1 to 100");
      return { ...view, maxPerDay };
    },
    remove: (id: string) => {
      if (id !== "me/app#1") throw new RangeError(`There's no build ${id} to remove`);
      return structuredClone(view);
    },
    labelReady: async (...args: unknown[]) => {
      if (args[0] !== "me/app#1") throw new RangeError("#2 isn't handed back to you any more");
      readied.push(args);
      return structuredClone(view);
    },
    poll: async () => {
      polls += 1;
    },
  } as unknown as NonNullable<ServerExtras["autopilot"]>;
  const { adapters } = scriptedAdapters({ only: replies("hi") });
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "only", skills: { chat: 8 } })]),
    ledger,
    adapters,
    env: {},
  });
  const app = createServer(engine, undefined, path.resolve(import.meta.dirname, "..", "public"), {
    autopilot,
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const base = `http://localhost:${(app.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    assert.deepEqual((await call("GET", "/api/autopilot")).body, view);
    const paused = await call("POST", "/api/autopilot/pause", { paused: true });
    assert.equal(paused.body.paused, true);
    assert.equal((await call("POST", "/api/autopilot/pause", { paused: "yes" })).status, 400);
    const capped = await call("POST", "/api/autopilot/cap", { maxPerDay: 40 });
    assert.equal(capped.body.maxPerDay, 40);
    const over = await call("POST", "/api/autopilot/cap", { maxPerDay: 400 });
    assert.equal(over.status, 400);
    assert.match(String(over.body.error), /from 1 to 100/);
    assert.equal((await call("POST", "/api/autopilot/remove", { id: "me/app#1" })).status, 200);
    const missing = await call("POST", "/api/autopilot/remove", { id: "me/app#2" });
    assert.equal(missing.status, 400);
    assert.match(String(missing.body.error), /no build me\/app#2/);
    assert.equal((await call("POST", "/api/autopilot/remove", { id: 1 })).status, 400);
    // An action the page sends goes no further: autopilot looks the option up in its own record.
    const press = { id: "me/app#1", startedAt: 5, option: 1, action: "ready" };
    const ready = await call("POST", "/api/autopilot/ready", press);
    assert.deepEqual([ready.status, ready.body.builds], [200, []]);
    assert.deepEqual(readied, [["me/app#1", 5, 1]]);
    const moved = await call("POST", "/api/autopilot/ready", { ...press, id: "me/app#2" });
    assert.equal(moved.status, 400);
    assert.match(String(moved.body.error), /isn't handed back/);
    assert.equal((await call("POST", "/api/autopilot/ready", { ...press, id: 1 })).status, 400);
    assert.equal((await call("GET", "/api/autopilot/ready")).status, 404);
    const foreign = await fetch(`${base}/api/autopilot/ready`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.test" },
      body: JSON.stringify(press),
    });
    assert.equal(foreign.status, 403);
    assert.equal(readied.length, 1, "none of those reached autopilot");
    const polled = await call("POST", "/api/autopilot/poll", {});
    assert.equal(polled.status, 200);
    assert.equal(polls, 1);
    assert.equal((await call("POST", "/api/autopilot/nothing", {})).status, 404);
    const script = await fetch(`${base}/autopilot.js`);
    assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8");
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

test("the apps routes list, start, answer, pause and recheck apps", async () => {
  const calls: unknown[][] = [];
  const view = { folder: "/dev", apps: [] as unknown[] };
  const record = (...args: unknown[]) => {
    calls.push(args);
    return structuredClone(view);
  };
  const apps = {
    view: () => structuredClone(view),
    repos: (roots: string[]) => {
      calls.push(["repos", roots]);
      return [{ name: "trip", path: "/dev/trip" }];
    },
    create: (input: unknown) => {
      calls.push(["create", input]);
      throw new AppError(409, "There is already a folder or app called trip");
    },
    saveDraft: (...args: unknown[]) => record("save", ...args),
    writeCharter: (...args: unknown[]) => record("write", ...args),
    startDraft: (...args: unknown[]) => record("start", ...args),
    charter: async (id: string) => {
      if (id === "gone") throw new AppError(404, "No app with that id");
      return { charter: `The charter of ${id}`, waiting: false };
    },
    editCharter: async (...args: unknown[]) => record("edit", ...args),
    answer: (...args: unknown[]) => record("answer", ...args),
    setPaused: (...args: unknown[]) => record("pause", ...args),
    recheck: (...args: unknown[]) => record("recheck", ...args),
    remove: (...args: unknown[]) => record("remove", ...args),
  } as unknown as NonNullable<ServerExtras["apps"]>;
  const { adapters } = scriptedAdapters({ only: replies("hi") });
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "only", skills: { chat: 8 } })]),
    ledger,
    adapters,
    env: {},
  });
  const app = createServer(engine, undefined, path.resolve(import.meta.dirname, "..", "public"), {
    apps,
    workspaceRoots: ["/dev"],
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const base = `http://localhost:${(app.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  try {
    assert.deepEqual((await call("GET", "/api/apps")).body, view);
    assert.deepEqual((await call("GET", "/api/apps/repos")).body, {
      repos: [{ name: "trip", path: "/dev/trip" }],
    });
    const input = { name: "Trip", charter: "C", folder: "/dev/trip" };
    const taken = await call("POST", "/api/apps", { ...input, extra: 1 });
    assert.equal(taken.status, 409, "an AppError keeps its status");
    assert.match(String(taken.body.error), /already a folder or app called trip/);
    const { status: drafted } = await call("POST", "/api/apps", { ...input, draft: true });
    assert.equal(drafted, 409);
    const fields = {
      name: "Trip",
      charter: "D",
      folder: null,
      was: { name: "Trip", charter: "C", folder: null },
    };
    for (const [url, body] of [
      ["save", { ...fields, extra: 1 }],
      ["write", { idea: "Plan trips" }],
      ["start", {}],
      ["charter", { charter: "New", was: "Old", extra: 1 }],
    ] as const) {
      assert.equal((await call("POST", `/api/apps/trip/${url}`, body)).status, 200, url);
    }
    assert.deepEqual((await call("GET", "/api/apps/trip/charter")).body, {
      charter: "The charter of trip",
      waiting: false,
    });
    assert.equal((await call("GET", "/api/apps/gone/charter")).status, 404);
    assert.equal((await call("GET", "/api/apps/trip/start")).status, 404);
    const answered = await call("POST", "/api/apps/trip/answer", {
      question: "q1",
      answer: "Yes.",
    });
    assert.equal(answered.status, 200);
    assert.equal((await call("POST", "/api/apps/trip/pause", { paused: "yes" })).status, 400);
    assert.equal((await call("POST", "/api/apps/trip/pause", { paused: true })).status, 200);
    assert.equal((await call("POST", "/api/apps/trip/recheck", {})).status, 200);
    assert.equal((await call("POST", "/api/apps/trip/remove", {})).status, 200);
    assert.equal((await call("POST", "/api/apps/Trip/pause", { paused: true })).status, 404);
    assert.equal((await call("POST", "/api/apps/trip/delete", {})).status, 404);
    assert.deepEqual(calls, [
      ["repos", ["/dev"]],
      ["create", { ...input, draft: false }],
      ["create", { ...input, draft: true }],
      ["save", "trip", fields],
      ["write", "trip", "Plan trips"],
      ["start", "trip"],
      ["edit", "trip", { charter: "New", was: "Old" }],
      ["answer", "trip", "q1", "Yes."],
      ["pause", "trip", true],
      ["recheck", "trip"],
      ["remove", "trip"],
    ]);
    for (const name of ["apps.js", "epics.js"]) {
      const script = await fetch(`${base}/${name}`);
      assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8");
    }
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

test("without the orchestrator, the apps routes are not found", async () => {
  assert.equal((await request("GET", "/api/apps", { headers: { host: "localhost" } })).status, 404);
});

test("activity gives counts only, to local requests only", async () => {
  const res = await request("GET", "/api/activity");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    paused: false,
    builds: 0,
    sessions: 0,
    runs: 0,
    charters: 0,
  });
  const foreign: Record<string, string>[] = [
    { host: "evil.test" },
    { origin: "https://evil.test" },
  ];
  for (const headers of foreign) {
    assert.equal((await request("GET", "/api/activity", { headers })).status, 403);
  }
  // Read-only: nothing else is answered there.
  const post = await request("POST", "/api/activity", {
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(post.status, 404);
});

test("without autopilot, its routes are not found", async () => {
  assert.equal(
    (await request("GET", "/api/autopilot", { headers: { host: "localhost" } })).status,
    404,
  );
});

test("no session or direct run can start in a folder a build holds", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "switchboard-roots-"));
  const worktree = mkdtempSync(path.join(os.tmpdir(), "switchboard-held-"));
  const { call, sessions, close } = await sessionServer(dir);
  try {
    const build = sessions.create(worktree, { title: "#12 Add dark mode" });
    sessions.hold(build.id, "Autopilot is building issue #12 here.");
    const created = await call("POST", "/api/sessions", { folder: worktree });
    assert.equal(created.status, 409);
    assert.match(String(created.body.error), /holds this folder for a build/);
    const run = await call("POST", "/api/run", {
      messages: [{ role: "user", content: "edit things" }],
      folder: worktree,
    });
    assert.equal(run.status, 409);
    assert.match(String(run.body.error), /holds this folder for a build/);
    const sent = await call("POST", `/api/sessions/${build.id}/messages`, { text: "sneak in" });
    assert.equal(sent.status, 409);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
  }
});
