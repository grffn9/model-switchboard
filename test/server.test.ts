import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Engine } from "../src/engine.ts";
import { LiveUsage } from "../src/live-usage.ts";
import { createServer, isAllowedRequest } from "../src/server.ts";
import { SessionStore } from "../src/sessions.ts";
import { BackendError } from "../src/types.ts";
import type { RunEvent } from "../src/types.ts";
import { UsageLedger } from "../src/usage.ts";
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

async function sessionServer(dir: string) {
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
