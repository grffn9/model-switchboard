import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { mock, test, type TestContext } from "node:test";
import { UsageLedger } from "model-backends";
import { dashboardApi } from "../src/deploy.ts";
import { Engine } from "../src/engine.ts";
import { openUnlessTabReturns, PAGE_HEADER } from "../src/reuse-tab.ts";
import { createServer } from "../src/server.ts";
import { SessionStore } from "../src/sessions.ts";
import { makeBackend, makeConfig, replies, scriptedAdapters } from "./helpers.ts";

const PUBLIC = path.resolve(import.meta.dirname, "..", "public");

/** A server that has just started listening, the pages it opened, and a clock the test moves. */
async function started(t: TestContext) {
  const ledger = new UsageLedger(":memory:");
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "only", skills: { chat: 8 } })]),
    ledger,
    adapters: scriptedAdapters({ only: replies("hi") }).adapters,
    env: {},
  });
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-tab-"));
  const sessions = new SessionStore(engine, folder);
  const autopilot = { view: () => ({ enabled: false, paused: false, running: 0, builds: [] }) };
  const server: http.Server = createServer(engine, undefined, PUBLIC, {
    sessions,
    autopilot: autopilot as never,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(async () => {
    mock.timers.reset();
    if (server.listening) await close();
    ledger.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const url = `http://localhost:${port}`;
  const opened: string[] = [];
  const logged: string[] = [];
  openUnlessTabReturns(server, url, {
    open: (target) => opened.push(target),
    log: (line) => logged.push(line),
  });
  // Not fetch: it keeps timers of its own, which would mix with the clock the test moves.
  const send = (pathname: string, headers: Record<string, string> = {}) =>
    new Promise<Response>((resolve, reject) => {
      const options = { host: "127.0.0.1", port, path: pathname, headers, agent: false };
      const req = http.get(options, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve(new Response(body, { status: res.statusCode })));
      });
      req.on("error", reject);
    });
  const get = async (pathname: string, headers?: Record<string, string>) =>
    (await send(pathname, headers)).status;
  return { url, port, opened, logged, send, get, close };
}

test("a dashboard tab that comes back keeps a new one from opening", async (t) => {
  const { get, opened, logged } = await started(t);
  mock.timers.tick(1_500);
  assert.equal(await get("/api/sessions", { [PAGE_HEADER]: "1" }), 200);
  mock.timers.tick(60_000);
  assert.deepEqual(opened, []);
  assert.equal(logged.length, 1);
  assert.match(logged[0] ?? "", /already open/);
});

test("with no tab to come back, one opens after 2 seconds, once", async (t) => {
  const { url, get, opened, logged } = await started(t);
  mock.timers.tick(1_999);
  assert.deepEqual(opened, []);
  mock.timers.tick(1);
  assert.deepEqual(opened, [url]);
  // The new tab's own requests change nothing.
  await get("/api/sessions", { [PAGE_HEADER]: "1" });
  mock.timers.tick(60_000);
  assert.deepEqual(opened, [url]);
  assert.deepEqual(logged, []);
});

test("a deploy, a health check or another program is not taken for a tab", async (t) => {
  const { url, port, send, get, opened } = await started(t);
  const asDeploy = dashboardApi(port, (target, init) =>
    send(new URL(String(target)).pathname, init?.headers as Record<string, string>),
  );
  assert.ok(await asDeploy.activity(), "the deploy got its answer");
  for (const pathname of ["/", "/api/status", "/api/sessions"]) {
    assert.equal(await get(pathname), 200);
  }
  mock.timers.tick(2_000);
  assert.deepEqual(opened, [url]);
});

test("a request the server refuses is not taken for a tab", async (t) => {
  const { url, get, opened } = await started(t);
  const headers = { [PAGE_HEADER]: "1", origin: "https://evil.test" };
  assert.equal(await get("/api/sessions", headers), 403);
  mock.timers.tick(2_000);
  assert.deepEqual(opened, [url]);
});

test("a server stopped during the wait opens nothing", async (t) => {
  const { close, opened } = await started(t);
  await close();
  mock.timers.tick(60_000);
  assert.deepEqual(opened, []);
});
