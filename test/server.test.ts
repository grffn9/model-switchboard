import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { Engine } from "../src/engine.ts";
import { LiveUsage } from "../src/live-usage.ts";
import { createServer, isAllowedRequest } from "../src/server.ts";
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
