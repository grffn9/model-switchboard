import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { readActivity } from "./activity.ts";
import { checkFolder, Engine, RequestError } from "./engine.ts";
import { canPickFolder, FolderPickerError, pickFolder } from "./folder-picker.ts";
import { firstExistingFolder, folderName, listFolders } from "./folders.ts";
import type { Autopilot } from "./autopilot.ts";
import type { McpHub } from "./mcp.ts";
import { SessionError } from "./sessions.ts";
import { AppError } from "./orchestrator.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { SessionStore } from "./sessions.ts";
import type { SetupService } from "./setup.ts";
import type { Attachment, RunHints, RunRequest } from "./types.ts";

/** The most one request may hold. `MAX_REQUEST_BYTES` in public/paste.js is the same, for the page. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** How much of a request body is kept, and how much more is read once it proves too large. */
export interface BodyLimits {
  maxBytes: number;
  drainBytes: number;
  drainMs: number;
}

const BODY_LIMITS: BodyLimits = {
  maxBytes: MAX_BODY_BYTES,
  drainBytes: 256 * 1024 * 1024,
  drainMs: 10_000,
};
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const STATIC_FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/autopilot.js": ["autopilot.js", "text/javascript; charset=utf-8"],
  "/apps.js": ["apps.js", "text/javascript; charset=utf-8"],
  "/epics.js": ["epics.js", "text/javascript; charset=utf-8"],
  "/benchmarks.js": ["benchmarks.js", "text/javascript; charset=utf-8"],
  "/limits.js": ["limits.js", "text/javascript; charset=utf-8"],
  "/markdown.js": ["markdown.js", "text/javascript; charset=utf-8"],
  "/menu.js": ["menu.js", "text/javascript; charset=utf-8"],
  "/override.js": ["override.js", "text/javascript; charset=utf-8"],
  "/paste.js": ["paste.js", "text/javascript; charset=utf-8"],
  "/reply.js": ["reply.js", "text/javascript; charset=utf-8"],
  "/sidebar.js": ["sidebar.js", "text/javascript; charset=utf-8"],
  "/setup.js": ["setup.js", "text/javascript; charset=utf-8"],
  "/tabs.js": ["tabs.js", "text/javascript; charset=utf-8"],
  "/tokens.js": ["tokens.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
  "/fonts/ibm-plex-sans-latin-wght.woff2": ["fonts/ibm-plex-sans-latin-wght.woff2", "font/woff2"],
  "/fonts/ibm-plex-mono-latin-400.woff2": ["fonts/ibm-plex-mono-latin-400.woff2", "font/woff2"],
  "/fonts/ibm-plex-mono-latin-500.woff2": ["fonts/ibm-plex-mono-latin-500.woff2", "font/woff2"],
};
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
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

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving a plain loop over the request early would close its connection, before the 413 is read.
  const body = req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "Request is too large");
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

/**
 * Reads the rest of a refused body and throws it away. Closing with some of it unread resets the
 * connection, which can lose the reply. Past either limit it closes anyway, so that a body with no
 * end can't keep the server busy.
 */
function discardRest(req: IncomingMessage, { drainBytes, drainMs }: BodyLimits): void {
  const close = () => req.socket.destroy();
  // Left to run out if the client leaves first, when there is nothing more to close.
  const timer = setTimeout(close, drainMs).unref();
  let size = 0;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > drainBytes) close();
  });
  req.on("end", () => clearTimeout(timer));
  req.resume();
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

/** Where index.html leaves room for the version of the files it is served with. */
const VERSION_SLOT = '<meta name="page-version" content="';

/**
 * Names the page files by their contents, so it is the same after a restart that changed none of
 * them. Null when one can't be read, such as partway through a `git pull`.
 */
async function pageVersion(publicDir: string): Promise<string | null> {
  try {
    const files = Object.entries(STATIC_FILES);
    const contents = await Promise.all(
      files.map(([, [file]]) => readFile(path.join(publicDir, file))),
    );
    const hash = createHash("sha256");
    for (const [index, body] of contents.entries()) {
      hash.update(`${files[index]?.[0]} ${body.length}\n`).update(body);
    }
    return hash.digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

async function sendStatic(res: ServerResponse, publicDir: string, url: string): Promise<boolean> {
  const entry = STATIC_FILES[url];
  if (!entry) return false;
  let body: string | Buffer = await readFile(path.join(publicDir, entry[0]));
  if (url === "/") {
    const version = (await pageVersion(publicDir)) ?? "";
    body = body.toString("utf8").replace(VERSION_SLOT, VERSION_SLOT + version);
  }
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
    // Read on to the end, which comes once the agent has ended. Leaving here wouldn't wait for it.
    if (res.destroyed) continue;
    res.write(`${JSON.stringify(event)}\n`);
  }
  res.end();
}

/** Streams a session's run events as NDJSON. Closing the stream leaves the run going. */
async function streamSession(
  sessions: SessionStore,
  id: string,
  from: number,
  res: ServerResponse,
): Promise<void> {
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  const events = sessions.follow(id, from, controller.signal);
  // Reading the first event checks the session exists before any headers go out.
  const first = await events.next();
  res.writeHead(200, {
    "content-type": "application/x-ndjson",
    "cache-control": "no-store",
    ...SECURITY_HEADERS,
  });
  if (!first.done) res.write(`${JSON.stringify(first.value)}\n`);
  if (!first.done) {
    for await (const event of events) {
      if (res.destroyed) break;
      res.write(`${JSON.stringify(event)}\n`);
    }
  }
  res.end();
}

function folderEntry(folder: string) {
  return { path: folder, name: folderName(folder) };
}

/** The native folder picker on the machine the server runs on, which is the user's. */
export interface FolderPicker {
  /** False when there is no screen to show one on, such as over SSH. */
  available: boolean;
  /** The folder chosen, or null when the user cancels. Aborting closes the picker. */
  pick(start: string | undefined, signal: AbortSignal): Promise<string | null>;
}

export interface ServerExtras {
  sessions?: SessionStore;
  /** Folders whose subfolders are offered when picking a folder to work in. */
  workspaceRoots?: string[];
  folderPicker?: FolderPicker;
  /** First-run setup: linking accounts, instructions and MCP servers. */
  setup?: SetupService;
  /** Builds issues labelled ready into pull requests. */
  autopilot?: Pick<
    Autopilot,
    "view" | "setPaused" | "setMaxPerDay" | "remove" | "labelReady" | "poll"
  >;
  /** Holds the runs started with POST /api/run, each until it has ended. */
  runs?: Set<Promise<void>>;
  /** Smaller limits on request bodies, for tests. */
  bodyLimits?: BodyLimits;
  /** Builds whole apps from a charter you write. */
  apps?: Pick<
    Orchestrator,
    | "view"
    | "repos"
    | "create"
    | "saveDraft"
    | "writeCharter"
    | "startDraft"
    | "charter"
    | "editCharter"
    | "answer"
    | "setPaused"
    | "recheck"
    | "remove"
  >;
}

const nativeFolderPicker: FolderPicker = {
  available: canPickFolder(process.platform, process.env),
  pick: (start, signal) => pickFolder({ start, signal }),
};

export function createServer(
  engine: Engine,
  mcp: McpHub | undefined,
  publicDir: string,
  extras: ServerExtras = {},
) {
  const {
    sessions,
    workspaceRoots = [],
    folderPicker = nativeFolderPicker,
    setup,
    autopilot,
    runs = new Set(),
    bodyLimits = BODY_LIMITS,
    apps,
  } = extras;
  const readJson = (req: IncomingMessage) => readBody(req, bodyLimits.maxBytes);
  const versionAtStart = pageVersion(publicDir);
  /**
   * The version of the page files, for an open page to compare with its own. Null once they have
   * changed under this server: a page loaded now would be newer than the server, so an older one
   * isn't told to reload until the server restarts.
   */
  const servedVersion = async () => {
    const [started, now] = await Promise.all([versionAtStart, pageVersion(publicDir)]);
    return started === now ? now : null;
  };
  const appRoutes = async (req: IncomingMessage, res: ServerResponse, url: string) => {
    if (!apps) throw new HttpError(404, "Not found");
    const key = `${req.method} ${url}`;
    if (key === "GET /api/apps") return sendJson(res, 200, apps.view());
    if (key === "GET /api/apps/repos") {
      return sendJson(res, 200, { repos: apps.repos(workspaceRoots) });
    }
    if (key === "POST /api/apps") {
      const { name, charter, folder, draft } = await readJson(req);
      return sendJson(
        res,
        200,
        await apps.create({ name, charter, folder, draft: draft === true }),
      );
    }
    const match = url.match(
      /^\/api\/apps\/([a-z0-9-]+)\/(answer|charter|pause|recheck|remove|save|start|write)$/,
    );
    const [, id = "", action] = match ?? [];
    if (action === "charter" && req.method === "GET") {
      return sendJson(res, 200, await apps.charter(id));
    }
    if (!match || req.method !== "POST") throw new HttpError(404, "Not found");
    const body = await readJson(req);
    if (action === "save") {
      const { name, charter, folder, was } = body;
      return sendJson(res, 200, await apps.saveDraft(id, { name, charter, folder, was }));
    }
    if (action === "write") return sendJson(res, 200, apps.writeCharter(id, body.idea));
    if (action === "start") return sendJson(res, 200, await apps.startDraft(id));
    if (action === "charter") {
      const { charter, was } = body;
      return sendJson(res, 200, await apps.editCharter(id, { charter, was }));
    }
    if (action === "answer") return sendJson(res, 200, apps.answer(id, body.question, body.answer));
    if (action === "pause") {
      if (typeof body.paused !== "boolean")
        throw new HttpError(400, "paused must be true or false");
      return sendJson(res, 200, apps.setPaused(id, body.paused));
    }
    if (action === "remove") return sendJson(res, 200, apps.remove(id));
    return sendJson(res, 200, apps.recheck(id));
  };
  const autopilotRoutes = async (req: IncomingMessage, res: ServerResponse, url: string) => {
    if (!autopilot) throw new HttpError(404, "Not found");
    const key = `${req.method} ${url}`;
    if (key === "GET /api/autopilot") return sendJson(res, 200, autopilot.view());
    if (key === "POST /api/autopilot/pause") {
      const { paused } = await readJson(req);
      if (typeof paused !== "boolean") throw new HttpError(400, "paused must be true or false");
      return sendJson(res, 200, autopilot.setPaused(paused));
    }
    if (key === "POST /api/autopilot/cap") {
      const { maxPerDay } = await readJson(req);
      try {
        return sendJson(res, 200, autopilot.setMaxPerDay(Number(maxPerDay)));
      } catch (error) {
        if (error instanceof RangeError) throw new HttpError(400, error.message);
        throw error;
      }
    }
    if (key === "POST /api/autopilot/remove") {
      const { id } = await readJson(req);
      if (typeof id !== "string") throw new HttpError(400, "id must be a build's id");
      try {
        return sendJson(res, 200, autopilot.remove(id));
      } catch (error) {
        if (error instanceof RangeError) throw new HttpError(400, error.message);
        throw error;
      }
    }
    if (key === "POST /api/autopilot/ready") {
      const { id, startedAt, option } = await readJson(req);
      if (typeof id !== "string") throw new HttpError(400, "id must be a build's id");
      try {
        return sendJson(res, 200, await autopilot.labelReady(id, startedAt, option));
      } catch (error) {
        if (error instanceof RangeError) throw new HttpError(400, error.message);
        throw error;
      }
    }
    if (key === "POST /api/autopilot/poll") {
      await autopilot.poll();
      return sendJson(res, 200, autopilot.view());
    }
    throw new HttpError(404, "Not found");
  };
  const setupRoutes = async (req: IncomingMessage, res: ServerResponse, url: string) => {
    if (!setup) throw new HttpError(404, "Not found");
    const key = `${req.method} ${url}`;
    if (key === "GET /api/setup") return sendJson(res, 200, await setup.load());
    if (key === "POST /api/setup/env") {
      const body = await readJson(req);
      return sendJson(res, 200, await setup.setEnv(body.name, body.value));
    }
    if (key === "POST /api/setup/mcp") {
      const body = await readJson(req);
      return sendJson(
        res,
        200,
        await setup.addMcpServer({
          name: String(body.name ?? ""),
          location: String(body.location ?? ""),
          args: typeof body.args === "string" ? body.args : "",
          env: body.env,
        }),
      );
    }
    if (key === "POST /api/setup/mcp/found") {
      return sendJson(res, 200, await setup.addFoundServer((await readJson(req)).id));
    }
    const server = url.match(/^\/api\/setup\/mcp\/([\w-]+)$/);
    if (server && req.method === "DELETE") {
      return sendJson(res, 200, await setup.removeMcpServer(server[1] as string));
    }
    if (key === "POST /api/setup/complete") {
      return sendJson(res, 200, setup.complete((await readJson(req)).instructions));
    }
    throw new HttpError(404, "Not found");
  };
  let picking = false;

  /** Opens the folder picker in the folder asked for, or the first root, until it closes. */
  const pickRoute = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readJson(req);
    if (picking) throw new HttpError(409, "A folder picker is already open.");
    picking = true;
    const controller = new AbortController();
    // Leaving or reloading the page closes the picker it opened.
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      const start = firstExistingFolder([body.start, ...workspaceRoots]);
      return sendJson(res, 200, { path: await folderPicker.pick(start, controller.signal) });
    } catch (error) {
      if (!(error instanceof FolderPickerError)) throw error;
      throw new HttpError(error.unavailable ? 501 : 500, error.message);
    } finally {
      picking = false;
    }
  };
  /** The session ids a request for several sessions names. */
  const readIds = async (req: IncomingMessage): Promise<string[]> => {
    const { ids } = await readJson(req);
    if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string")) {
      throw new HttpError(400, "ids must be a non-empty list of session ids");
    }
    return ids;
  };

  const sessionRoutes = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (!sessions) throw new HttpError(404, "Not found");
    const key = `${req.method} ${url.pathname}`;
    if (key === "GET /api/sessions") {
      const version = await servedVersion();
      return sendJson(res, 200, { sessions: sessions.list(), pageVersion: version });
    }
    if (key === "POST /api/sessions") {
      const body = await readJson(req);
      const folder = body.folder === undefined || body.folder === null ? null : body.folder;
      return sendJson(res, 200, sessions.create(folder as string | null));
    }
    if (key === "POST /api/sessions/delete") {
      sessions.removeMany(await readIds(req));
      return sendJson(res, 200, { ok: true });
    }
    if (key === "POST /api/sessions/archive" || key === "POST /api/sessions/restore") {
      sessions.setArchivedMany(await readIds(req), key === "POST /api/sessions/archive");
      return sendJson(res, 200, { ok: true });
    }
    const match = url.pathname.match(/^\/api\/sessions\/([\w-]+)(?:\/(\w+))?$/);
    if (!match) throw new HttpError(404, "Not found");
    const id = match[1] as string;
    const action = `${req.method} ${match[2] ?? ""}`;
    switch (action) {
      case "GET ":
        return sendJson(res, 200, sessions.get(id));
      case "DELETE ":
        sessions.remove(id);
        return sendJson(res, 200, { ok: true });
      case "GET events":
        return streamSession(sessions, id, Number(url.searchParams.get("from")) || 0, res);
      case "POST messages": {
        const body = await readJson(req);
        if (typeof body.text !== "string") throw new HttpError(400, "text must be a string");
        sessions.send(id, {
          text: body.text,
          attachments: body.attachments as Attachment[] | undefined,
          hints: body.hints as RunHints | undefined,
        });
        return sendJson(res, 202, { ok: true });
      }
      case "POST rerun": {
        const body = await readJson(req);
        sessions.rerun(id, (body.hints ?? {}) as RunHints);
        return sendJson(res, 202, { ok: true });
      }
      case "POST stop":
        sessions.stop(id);
        return sendJson(res, 200, { ok: true });
      case "POST seen":
        sessions.markSeen(id);
        return sendJson(res, 200, { ok: true });
      case "POST rename": {
        const body = await readJson(req);
        if (typeof body.title !== "string") throw new HttpError(400, "title must be a string");
        return sendJson(res, 200, sessions.rename(id, body.title));
      }
      case "POST archive":
        return sendJson(res, 200, sessions.setArchived(id, true));
      case "POST restore":
        return sendJson(res, 200, sessions.setArchived(id, false));
    }
    throw new HttpError(404, "Not found");
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (!isAllowedRequest(req.headers.host, req.headers.origin)) {
      throw new HttpError(403, "Only local requests are allowed");
    }
    const parsed = URL.parse(req.url ?? "/", "http://localhost");
    if (!parsed) throw new HttpError(400, "The address of this request is not valid");
    const url = parsed.pathname;
    const key = `${req.method} ${url}`;

    if (req.method === "GET" && (await sendStatic(res, publicDir, url))) return;
    if (url === "/api/sessions" || url.startsWith("/api/sessions/")) {
      return sessionRoutes(req, res, parsed);
    }
    if (url === "/api/setup" || url.startsWith("/api/setup/")) return setupRoutes(req, res, url);
    if (url === "/api/autopilot" || url.startsWith("/api/autopilot/")) {
      return autopilotRoutes(req, res, url);
    }
    if (url === "/api/apps" || url.startsWith("/api/apps/")) return appRoutes(req, res, url);
    // What a deploy waits for before it restarts the dashboard.
    if (key === "GET /api/activity") {
      return sendJson(res, 200, readActivity({ autopilot, sessions, runs, apps }));
    }
    if (key === "GET /api/folders") {
      return sendJson(res, 200, {
        roots: workspaceRoots,
        folders: listFolders(workspaceRoots),
        recent: (sessions?.recentFolders() ?? []).map(folderEntry),
        canPick: folderPicker.available,
      });
    }
    if (key === "POST /api/folders/pick") return pickRoute(req, res);
    if (key === "GET /api/status") {
      await engine.refreshUsage();
      return sendJson(res, 200, engine.status());
    }
    if (key === "GET /api/mcp/prompts") {
      // Before the prompts are read, so a server that connects meanwhile is named, not missed.
      const connecting = (mcp?.status() ?? []).filter((entry) => entry.connecting);
      return sendJson(res, 200, {
        prompts: (await mcp?.listPrompts()) ?? [],
        connecting: connecting.map((entry) => entry.name),
      });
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
    if (key === "POST /api/run") {
      const body = await readJson(req);
      // An agent run in a folder a build holds would change it under the build.
      if (typeof body.folder === "string" && sessions) {
        const reason = sessions.reserved(checkFolder(body.folder));
        if (reason) throw new HttpError(409, reason);
      }
      const run = streamRun(engine, body, res).finally(() => runs.delete(run));
      runs.add(run);
      return run;
    }

    const cooldown = url.match(/^\/api\/accounts\/([\w-]+)\/cooldown$/);
    if (cooldown && req.method === "POST") {
      const body = await readJson(req);
      engine.setCooldown(
        cooldown[1] as string,
        body.minutes === null ? null : Number(body.minutes),
      );
      return sendJson(res, 200, { ok: true });
    }
    // The id goes in the body: a model its provider listed has a slash in its id.
    if (key === "POST /api/backends/resume") {
      engine.resumeBackend(String((await readJson(req)).backend));
      return sendJson(res, 200, { ok: true });
    }
    if (key === "POST /api/local/recheck") {
      await engine.recheckLocal();
      return sendJson(res, 200, engine.status());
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
        error instanceof HttpError || error instanceof SessionError || error instanceof AppError
          ? error.status
          : error instanceof RequestError
            ? 400
            : 500;
      const message = error instanceof Error ? error.message : "Server error";
      sendJson(res, status, { error: message });
      if (status === 413) discardRest(req, bodyLimits);
    });
  });
}
