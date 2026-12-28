// What the server answers to a request it can't take: one that is too large, however it is sent,
// and one whose address can't be read.

import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { MAX_REQUEST_BYTES } from "../public/paste.js";
import type { Engine } from "../src/engine.ts";
import { type BodyLimits, createServer, MAX_BODY_BYTES } from "../src/server.ts";

const PUBLIC = path.resolve(import.meta.dirname, "..", "public");
const KIB = 1024;
const MIB = 1024 * KIB;

/** A server on a free port. No request here gets as far as its engine. */
async function serve(t: TestContext, bodyLimits?: BodyLimits): Promise<number> {
  const server = createServer({} as Engine, undefined, PUBLIC, { bodyLimits });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return (server.address() as net.AddressInfo).port;
}

function request(
  port: number,
  method: string,
  url: string,
  body?: Buffer,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const headers = body ? { "content-type": "application/json" } : {};
    const options = { host: "127.0.0.1", port, method, path: url, headers };
    const req = http.request(options, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** A connection that has sent the headers of a request with `length` bytes to come. */
async function startUpload(t: TestContext, port: number, length: number): Promise<net.Socket> {
  const socket = net.connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(
    `POST /api/route HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`,
  );
  return socket;
}

/** What the server sends, up to `end`. Fails if the connection closes first. */
function readUntil(socket: net.Socket, end: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    const read = (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (!text.includes(end)) return;
      socket.off("data", read);
      resolve(text);
    };
    socket.on("data", read);
    socket.once("error", reject);
    socket.once("close", () => reject(new Error(`closed after ${JSON.stringify(text)}`)));
  });
}

test("a request over the limit gets the 413 every time", async (t) => {
  const port = await serve(t);
  const body = Buffer.alloc(MAX_BODY_BYTES + 8 * MIB, "a");
  for (let attempt = 1; attempt <= 10; attempt++) {
    const reply = await request(port, "POST", "/api/route", body);
    assert.deepEqual(reply, { status: 413, body: { error: "Request is too large" } });
  }
});

test("a client that reads the reply only once all is sent, as browsers do, gets the 413", async (t) => {
  const port = await serve(t, { maxBytes: 64 * KIB, drainBytes: 64 * MIB, drainMs: 60_000 });
  const length = 16 * MIB;
  const socket = await startUpload(t, port, length);
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.write(Buffer.alloc(length, "a"), (error) => (error ? reject(error) : resolve()));
  });

  const reply = await readUntil(socket, "}");
  assert.match(reply, /^HTTP\/1\.1 413 /);
  assert.match(reply, /\{"error":"Request is too large"\}/);

  // All of the body was read, so the same connection takes the next request.
  socket.write(`GET // HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  await readUntil(socket, "HTTP/1.1 400 ");
});

test("a body that never ends is cut off after so many bytes", { timeout: 60_000 }, async (t) => {
  const port = await serve(t, { maxBytes: 64 * KIB, drainBytes: MIB, drainMs: 600_000 });
  const socket = await startUpload(t, port, Number.MAX_SAFE_INTEGER);
  const chunk = Buffer.alloc(64 * KIB, "a");
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  // Cut off while sending, it sees a reset, which one depending on the system.
  socket.on("error", () => {});
  socket.resume();
  const sendMore = () => {
    while (!socket.destroyed && socket.write(chunk));
  };
  socket.on("drain", sendMore);
  sendMore();
  await closed;
});

test("a body that stops partway is cut off after so long", { timeout: 60_000 }, async (t) => {
  const port = await serve(t, { maxBytes: 64 * KIB, drainBytes: 64 * MIB, drainMs: 200 });
  const socket = await startUpload(t, port, MIB);
  let reply = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => (reply += chunk));
  const closed = new Promise<void>((resolve, reject) => {
    socket.once("close", () => resolve());
    socket.once("error", reject);
  });
  socket.write(Buffer.alloc(65 * KIB, "a"));
  await closed;
  assert.match(reply, /^HTTP\/1\.1 413 /);
});

test("an address that can't be read gets 400, and the server goes on", async (t) => {
  const port = await serve(t);
  for (const url of ["//", "//:x"]) {
    const { status, body } = await request(port, "GET", url);
    assert.equal(status, 400, url);
    assert.deepEqual(body, { error: "The address of this request is not valid" });
  }
  assert.equal((await request(port, "GET", "/nowhere")).status, 404);
});

test("the page's limit on a request is the server's", () => {
  assert.equal(MAX_REQUEST_BYTES, MAX_BODY_BYTES);
});
