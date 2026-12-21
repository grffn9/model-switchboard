import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { UsageLedger } from "model-backends";
import { Engine } from "../src/engine.ts";
import { createServer } from "../src/server.ts";
import { SessionStore } from "../src/sessions.ts";
import { makeBackend, makeConfig, replies, scriptedAdapters } from "./helpers.ts";

const PUBLIC = path.resolve(import.meta.dirname, "..", "public");

/** A copy of the page files that a test can change, and a way to start a server on it. */
function setUp(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "switchboard-page-"));
  const files = path.join(root, "public");
  cpSync(PUBLIC, files, { recursive: true });
  const ledger = new UsageLedger(":memory:");
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "only", skills: { chat: 8 } })]),
    ledger,
    adapters: scriptedAdapters({ only: replies("hi") }).adapters,
    env: {},
  });
  const sessions = new SessionStore(engine, path.join(root, "sessions"));
  const closers: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of closers) await close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });
  const start = async () => {
    const server = createServer(engine, undefined, files, { sessions });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(
      () =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
      /** The version in the page as it is served. */
      inPage: async () => {
        const html = await (await fetch(url)).text();
        return /<meta name="page-version" content="([^"]*)"/.exec(html)?.[1];
      },
      /** The version the page's poll hears. */
      polled: async () => {
        const res = await fetch(`${url}/api/sessions`);
        assert.equal(res.status, 200);
        return ((await res.json()) as { pageVersion: string | null }).pageVersion;
      },
    };
  };
  return { files, start };
}

test("a page and the server that served it agree, also after a restart with the same files", async (t) => {
  const { start } = setUp(t);
  const first = await start();
  const version = await first.inPage();
  assert.ok(version, "the page carries a version");
  assert.equal(await first.polled(), version);
  const second = await start();
  assert.equal(await second.polled(), version);
});

for (const file of ["index.html", "app.js", "styles.css", "fonts/ibm-plex-mono-latin-400.woff2"]) {
  test(`a restart after ${file} changed gives another version`, async (t) => {
    const { files, start } = setUp(t);
    const version = await (await start()).inPage();
    appendFileSync(path.join(files, file), "\n");
    const restarted = await start();
    assert.notEqual(await restarted.polled(), version);
    assert.equal(await restarted.polled(), await restarted.inPage());
  });
}

test("page files that changed under a running server get no version until it restarts", async (t) => {
  const { files, start } = setUp(t);
  const old = await start();
  assert.ok(await old.polled());
  appendFileSync(path.join(files, "app.js"), "\n");
  assert.equal(await old.polled(), null, "a reload now would put a new page on the old server");
  const newPage = await old.inPage();
  assert.equal(await (await start()).polled(), newPage, "a page loaded in between is up to date");
});

test("a page file that can't be read doesn't fail the poll", async (t) => {
  const { files, start } = setUp(t);
  const server = await start();
  assert.ok(await server.polled());
  rmSync(path.join(files, "tokens.js"));
  assert.equal(await server.polled(), null);
});
