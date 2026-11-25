import { readFile } from "node:fs/promises";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Engine, RequestError } from "./engine.ts";
import type { McpHub } from "./mcp.ts";
import type { RunRequest } from "./types.ts";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const STATIC_FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
};
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function hostName(value: string): string {
  return value.replace(/:\d+$/, "").toLowerCase();
}

/** Blocks DNS rebinding and cross-site requests, since this server can spend quota. */
export function isAllowedRequest(host?: string, origin?: string): boolean {
  if (!host || !LOOPBACK.has(hostName(host))) return false;
  if (!origin) return true;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request is too large");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Body must be a JSON object");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

async function sendStatic(res: ServerResponse, publicDir: string, url: string): Promise<boolean> {
  const entry = STATIC_FILES[url];
  if (!entry) return false;
  const body = await readFile(path.join(publicDir, entry[0]));
  res.writeHead(200, {
    "content-type": entry[1],
    "cache-control": "no-cache",
    ...SECURITY_HEADERS,
  });
  res.end(body);
  return true;
}

async function streamRun(engine: Engine, body: unknown, res: ServerResponse): Promise<void> {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  res.writeHead(200, {
    "content-type": "application/x-ndjson",
    "cache-control": "no-store",
    ...SECURITY_HEADERS,
  });
  for await (const event of engine.run(body as RunRequest, controller.signal)) {
    if (res.destroyed) break;
    res.write(`${JSON.stringify(event)}\n`);
  }
  res.end();
}

export function createServer(engine: Engine, mcp: McpHub | undefined, publicDir: string) {
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (!isAllowedRequest(req.headers.host, req.headers.origin)) {
      throw new HttpError(403, "Only local requests are allowed");
    }
    const url = new URL(req.url ?? "/", "http://localhost").pathname;
    const key = `${req.method} ${url}`;

    if (req.method === "GET" && (await sendStatic(res, publicDir, url))) return;
    if (key === "GET /api/status") {
      await engine.refreshUsage();
      return sendJson(res, 200, engine.status());
    }
    if (key === "GET /api/mcp/prompts") {
      return sendJson(res, 200, { prompts: (await mcp?.listPrompts()) ?? [] });
    }
    if (key === "POST /api/mcp/render") {
      if (!mcp) throw new HttpError(503, "MCP is not configured");
      const body = await readJson(req);
      const args = (body.arguments ?? {}) as Record<string, string>;
      const text = await mcp.renderPrompt(String(body.server), String(body.name), args);
      return sendJson(res, 200, { text });
    }
    if (key === "POST /api/route") {
      const decision = await engine.route((await readJson(req)) as unknown as RunRequest);
      return sendJson(res, 200, decision);
    }
    if (key === "POST /api/run") return streamRun(engine, await readJson(req), res);

    const cooldown = url.match(/^\/api\/accounts\/([\w-]+)\/cooldown$/);
    if (cooldown && req.method === "POST") {
      const body = await readJson(req);
      engine.setCooldown(
        cooldown[1] as string,
        body.minutes === null ? null : Number(body.minutes),
      );
      return sendJson(res, 200, { ok: true });
    }
    const usage = url.match(/^\/api\/accounts\/([\w-]+)\/usage$/);
    if (usage && req.method === "POST") {
      await engine.checkUsageNow(usage[1] as string);
      return sendJson(res, 200, engine.status());
    }
    throw new HttpError(404, "Not found");
  };

  return http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status =
        error instanceof HttpError ? error.status : error instanceof RequestError ? 400 : 500;
      const message = error instanceof Error ? error.message : "Server error";
      sendJson(res, status, { error: message });
    });
  });
}
