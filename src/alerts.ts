import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./config.ts";
import type { Engine } from "./engine.ts";
import { restoreFirstVariable } from "./env-file.ts";

/**
 * Tells you when a dashboard left running on its own needs you: autopilot handed an issue back,
 * a sign-in expired, the dashboard crashed or a deploy failed. Alerts go to the one URL in
 * SWITCHBOARD_ALERT_URL, each once per event: a key that was raised isn't sent again until the
 * problem clears. Alerts never carry prompt text, and secrets are taken out of them.
 */

type Env = Record<string, string | undefined>;

export const ALERT_URL = "SWITCHBOARD_ALERT_URL";
export const ALERT_FORMAT = "SWITCHBOARD_ALERT_FORMAT";

/** Something you should hear about. Never prompt text: link to where the details are instead. */
export interface Alert {
  /** One short line. */
  title: string;
  message: string;
  /** A page with the details, such as the issue. */
  link?: string;
  /** "high" for something that stops work until you act. */
  priority?: "default" | "high";
}

/** What the URL's service expects: an ntfy topic, a Slack or Discord webhook, or plain JSON. */
export type AlertFormat = "ntfy" | "slack" | "discord" | "json";
const FORMATS: AlertFormat[] = ["ntfy", "slack", "discord", "json"];

export interface AlertChannel {
  url: URL;
  format: AlertFormat;
}

/** Sends one alert, or throws a reason that never contains the channel's URL. */
export type Send = (alert: Alert) => Promise<void>;

const SEND_TIMEOUT_MS = 10_000;
/** An alert that can't be delivered for this long is dropped. */
const OUTBOX_MS = 24 * 60 * 60_000;
/** A problem still there after this long is raised again, as a reminder. */
const RAISED_MS = 30 * 24 * 60 * 60_000;
const MAX_TITLE = 150;
const MAX_MESSAGE = 1_500;
/** Discord turns away longer messages. */
const MAX_DISCORD = 2_000;
/** How long a sender may hold a pending alert before another may send it: far past a send's timeout. */
const CLAIM_MS = 2 * 60_000;
/**
 * A lock this old was left by a process that crashed while holding it: a change under the lock
 * only reads and writes a small file.
 */
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 20;
/**
 * How long to wait for the state file while another program has it open. A change waits at most
 * three times, to read, write and replace it, which stays under LOCK_STALE_MS.
 */
const IN_USE_MS = 2_000;
/** How often the dashboard reads sign-ins and retries alerts it couldn't send. */
const WATCH_MS = 5 * 60_000;
/** How long the dashboard stays up before a crash alerts again. */
export const UP_MS = 10 * 60_000;

/** Raised by `node src/alerts.ts failed <unit>`, which systemd runs when a unit fails. */
export const UNIT_PREFIX = "unit:";

/** The format a URL's service expects, read from its host. */
export function detectFormat(url: URL): AlertFormat {
  const host = url.hostname.toLowerCase();
  if (host === "ntfy.sh") return "ntfy";
  if (host === "hooks.slack.com") return "slack";
  if (/(^|\.)discord(app)?\.com$/.test(host) && url.pathname.startsWith("/api/webhooks/")) {
    return "discord";
  }
  return "json";
}

/** The ntfy server's root and the topic, which is the URL's last path segment. */
function ntfyTopic(url: URL): { root: URL; topic: string } {
  const segments = url.pathname.split("/").filter(Boolean);
  const topic = segments.pop() ?? "";
  const root = new URL(url);
  root.pathname = `/${segments.map((segment) => `${segment}/`).join("")}`;
  return { root, topic: decodeURIComponent(topic) };
}

/**
 * The alert channel set in the environment, or null when there is none. Throws when it is set
 * but can't be used, with a reason that doesn't repeat the URL.
 */
export function alertChannel(env: Env): AlertChannel | null {
  const raw = env[ALERT_URL]?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${ALERT_URL} isn't a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${ALERT_URL} must start with https:// or http://`);
  }
  const named = env[ALERT_FORMAT]?.trim().toLowerCase() ?? "";
  if (named && !FORMATS.includes(named as AlertFormat)) {
    throw new Error(`${ALERT_FORMAT} must be one of ${FORMATS.join(", ")}`);
  }
  const format = (named as AlertFormat) || detectFormat(url);
  if (format === "ntfy" && !ntfyTopic(url).topic) {
    throw new Error(`${ALERT_URL} must name an ntfy topic, such as https://ntfy.sh/your-topic`);
  }
  return { url, format };
}

/**
 * Reads the alert channel and removes it from the environment, so no CLI, MCP server or check
 * started from this process can post to it. A channel that can't be used is logged and left off.
 */
export function takeAlertChannel(
  env: Env = process.env,
  log: (line: string) => void = console.error,
): AlertChannel | null {
  try {
    return alertChannel(env);
  } catch (error) {
    log(`${error instanceof Error ? error.message : String(error)}. Alerts are off.`);
    return null;
  } finally {
    delete env[ALERT_URL];
    delete env[ALERT_FORMAT];
  }
}

/** Slack reads these three as markup. */
function slackEscape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export interface AlertRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** The POST that delivers `alert` to the channel. */
export function alertRequest(channel: AlertChannel, alert: Alert): AlertRequest {
  let url = new URL(channel.url);
  const headers: Record<string, string> = { "content-type": "application/json" };
  // fetch refuses a URL with a user name or password in it, so they go in a header.
  if (url.username || url.password) {
    const user = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    headers.authorization = `Basic ${Buffer.from(user).toString("base64")}`;
    url.username = "";
    url.password = "";
  }
  const high = alert.priority === "high";
  const lines = [alert.message, alert.link].filter(Boolean).join("\n");
  let body: unknown;
  switch (channel.format) {
    case "ntfy": {
      // ntfy takes JSON at its root, with the topic as a field, so the text can be any language.
      const { root, topic } = ntfyTopic(url);
      url = root;
      body = {
        topic,
        title: alert.title,
        message: alert.message,
        priority: high ? 4 : 3,
        tags: [high ? "rotating_light" : "bell"],
        ...(alert.link ? { click: alert.link } : {}),
      };
      break;
    }
    case "slack":
      body = { text: `*${slackEscape(alert.title)}*\n${slackEscape(lines)}` };
      break;
    case "discord":
      body = {
        content: `**${alert.title}**\n${lines}`.slice(0, MAX_DISCORD),
        // Text in an alert never pings anyone.
        allowed_mentions: { parse: [] },
      };
      break;
    case "json":
      body = {
        title: alert.title,
        message: alert.message,
        link: alert.link ?? null,
        priority: alert.priority ?? "default",
        text: `${alert.title}\n${lines}`,
      };
      break;
  }
  return { url: url.toString(), headers, body: JSON.stringify(body) };
}

/** Sends alerts to the channel with fetch. */
export function sender(channel: AlertChannel, fetchFn: typeof fetch = fetch): Send {
  return async (alert) => {
    const request = alertRequest(channel, alert);
    const host = new URL(request.url).host;
    let response: Response;
    try {
      response = await fetchFn(request.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch {
      throw new Error(`couldn't reach ${host}`);
    }
    if (!response.ok) throw new Error(`${host} answered HTTP ${response.status}`);
  };
}

/** Variables whose values never appear in an alert. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;
/** Shorter values are too likely to be ordinary words. */
const MIN_SECRET = 8;

/**
 * `text` without the values of secret-looking variables, `extra` strings such as the alert URL,
 * or a user name and password in a URL.
 */
export function redact(text: string, env: Env = process.env, extra: string[] = []): string {
  const secrets = Object.entries(env)
    .filter(([name, value]) => value && SECRET_NAME.test(name))
    .map(([, value]) => value as string)
    .concat(extra)
    .filter((value) => value.length >= MIN_SECRET)
    .sort((a, b) => b.length - a.length);
  let result = text;
  for (const secret of secrets) result = result.replaceAll(secret, "[redacted]");
  return result.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

interface Pending {
  id: string;
  key: string;
  alert: Alert;
  at: number;
  /**
   * The sender delivering it now, so no other sends it too. Kept on disk until delivery works; a
   * sender that crashes leaves a claim that runs out, and the next flush takes over.
   */
  claim?: { by: string; until: number } | null;
}

interface AlertState {
  /** Keys raised and not resolved since, with when each was raised. */
  raised: Record<string, number>;
  /** Alerts not delivered yet, tried again until they go or a day has passed. */
  outbox: Pending[];
}

/** Adds an alert to `state` unless its key was raised already, and returns whether it did. */
function queue(state: AlertState, pending: Pending): boolean {
  if (pending.key in state.raised) return false;
  state.raised[pending.key] = pending.at;
  state.outbox.push(structuredClone(pending));
  return true;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Whether a process with this id is running on this machine. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as another user.
    return errorCode(error) === "EPERM";
  }
}

function lockOwner(file: string): { pid: number; token: string } | null {
  try {
    const owner = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; token?: unknown };
    return typeof owner.pid === "number" && typeof owner.token === "string"
      ? { pid: owner.pid, token: owner.token }
      : null;
  } catch {
    return null;
  }
}

/** Whether a file is older than any change takes. */
function tooOld(file: string): boolean {
  try {
    return Date.now() - statSync(file).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false; // Gone already.
  }
}

/** Whether `token`'s lock was left by a process that crashed, or has been held far too long. */
function staleLock(lock: string, token: string | undefined): boolean {
  const owner = lockOwner(lock);
  if (owner?.token !== token) return false;
  if (owner && owner.pid > 0 && !running(owner.pid)) {
    // It may have let go just before it exited, and the lock be someone else's by now. A process
    // that is gone can't let go any more, so this second look can be trusted.
    return lockOwner(lock)?.token === token;
  }
  // A lock with no owner yet is still being written, unless it is old.
  return tooOld(lock);
}

/**
 * Whether creating the lock, or the file that guards its removal, failed because another process is
 * deleting it right then. Windows refuses to create a file that is still being deleted with EPERM,
 * where other systems let it be created.
 */
function changingHands(error: unknown): boolean {
  return process.platform === "win32" && errorCode(error) === "EPERM";
}

/**
 * Takes a lock on `file` that works across processes on every OS: whoever creates `<file>.lock`
 * holds it. Resolves to the function that releases it. A lock left by a crashed process is broken.
 */
export async function lockFile(file: string): Promise<() => void> {
  const lock = `${file}.lock`;
  const token = randomUUID();
  mkdirSync(path.dirname(lock), { recursive: true });
  /** Since when Windows has refused every try to create the lock, or the file needed to break it. */
  let refusedSince: number | null = null;
  for (;;) {
    try {
      if (createNew(lock, JSON.stringify({ pid: process.pid, token }))) {
        return () => {
          // Only our own lock: one broken as stale belongs to someone else now.
          if (lockOwner(lock)?.token === token) removeFile(lock);
        };
      }
      const seen = lockOwner(lock)?.token;
      const broken = staleLock(lock, seen) && breakLock(lock, seen);
      refusedSince = null;
      if (broken) continue;
    } catch (error) {
      if (!changingHands(error)) throw error;
      refusedSince ??= Date.now();
      // Refused for longer than any release takes: the folder can't be written.
      if (Date.now() - refusedSince > LOCK_STALE_MS) throw error;
    }
    await pause(LOCK_RETRY_MS);
  }
}

/** Creates a file with `text` in it, and returns whether it did: not when it is there already. */
function createNew(file: string, text: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, "wx");
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Removes a stale lock, and returns whether it did. Several processes may find the same lock stale,
 * and once one of them has removed it, the lock that is there belongs to a new holder. So only the
 * process that creates `<lock>.breaking` may remove a lock, once it has seen that it is still stale.
 */
function breakLock(lock: string, token: string | undefined): boolean {
  const breaking = `${lock}.breaking`;
  if (!createNew(breaking, "")) {
    // Another process is removing it. If that one crashed too, the next try gets its turn.
    if (tooOld(breaking)) removeFile(breaking);
    return false;
  }
  try {
    return staleLock(lock, token) && removeFile(lock);
  } finally {
    removeFile(breaking);
  }
}

/** Deletes a file, and returns whether it did: it may be gone already, or open in another program. */
function removeFile(file: string): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether Windows refused to read, write or replace a file because another program has it open, as
 * a virus scanner or a backup does for a moment. Other systems allow it.
 */
function inUse(error: unknown): boolean {
  return (
    process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(errorCode(error) ?? "")
  );
}

/** Runs `step`, again while another program has its file open. Throws what still fails after that. */
async function onceFree<T>(step: () => T): Promise<T> {
  const since = Date.now();
  for (;;) {
    try {
      return step();
    } catch (error) {
      if (!inUse(error) || Date.now() - since > IN_USE_MS) throw error;
    }
    await pause(LOCK_RETRY_MS);
  }
}

function isAlert(value: unknown): value is Alert {
  const alert = value as Alert | null;
  return typeof alert?.title === "string" && typeof alert.message === "string";
}

export interface AlertsOptions {
  channel: AlertChannel | null;
  /**
   * Where raised keys and undelivered alerts are kept, shared by the dashboard, the deploy and
   * systemd's failure alerts. Null keeps them in memory.
   */
  file: string | null;
  /** Delivers an alert. Defaults to a POST to the channel. */
  send?: Send;
  /** Whose secret values are kept out of alerts. */
  env?: Env;
  now?: () => number;
  log?: (line: string) => void;
}

/** Sends each alert once per event, keeping what it sent in a file so a restart doesn't repeat. */
export class Alerts {
  /** Whether there is a channel to send to. Without one, nothing is sent or kept. */
  readonly enabled: boolean;
  private readonly file: string | null;
  private readonly sendAlert: Send;
  private readonly env: Env;
  private readonly hidden: string[];
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private memory: AlertState = { raised: {}, outbox: [] };
  /** Alerts raised while the state couldn't be read or saved, by key. The next change queues them. */
  private readonly unsaved = new Map<string, Pending>();
  private flushing: Promise<void> | null = null;
  /** Names this instance's claims on pending alerts. */
  private readonly sender = `${process.pid}-${randomUUID()}`;

  constructor(options: AlertsOptions) {
    const { channel } = options;
    this.enabled = channel !== null;
    this.file = options.file;
    this.sendAlert =
      options.send ??
      (channel
        ? sender(channel)
        : async () => {
            throw new Error("no alert channel is set");
          });
    // Secrets read now: the environment loses the channel once it is taken.
    this.env = { ...(options.env ?? process.env) };
    this.hidden = channel ? [channel.url.href, `${channel.url.pathname}${channel.url.search}`] : [];
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console.log;
  }

  /**
   * Sends `alert` unless `key` was raised and hasn't been resolved since, and returns whether it
   * was new. Either way, alerts that couldn't be sent earlier are tried again. Throws when the
   * alert can't be saved, but keeps it for this process's next change: whoever raised it may not
   * raise it again.
   */
  async raise(key: string, alert: Alert): Promise<boolean> {
    if (!this.enabled) return false;
    const pending: Pending = {
      id: randomUUID(),
      key,
      alert: this.clean(alert),
      at: this.now(),
      claim: null,
    };
    let added: boolean;
    try {
      added = await this.change((state) => queue(state, pending));
    } catch (error) {
      this.unsaved.set(key, pending);
      throw error;
    }
    // A repeat is the one chance to retry when nothing else runs, as when the dashboard is down.
    await this.flush();
    return added;
  }

  /** Forgets `key`, so the next time it is raised it alerts again. */
  resolve(key: string): Promise<void> {
    return this.forget((raised) => raised === key);
  }

  /** Forgets every key that starts with `prefix`. */
  resolveAll(prefix: string): Promise<void> {
    return this.forget((raised) => raised.startsWith(prefix));
  }

  private async forget(match: (key: string) => boolean): Promise<void> {
    if (!this.enabled) return;
    await this.change((state) => {
      for (const key of Object.keys(state.raised).filter(match)) delete state.raised[key];
    });
  }

  /** Sends what is waiting, oldest first, stopping at the first that fails. One at a time. */
  flush(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    this.flushing ??= this.flushAll().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async flushAll(): Promise<void> {
    for (;;) {
      // Claimed, not removed, so it survives a crash mid-send and no other sender sends it too.
      const next = await this.change((state) => {
        const now = this.now();
        for (const pending of state.outbox.filter((entry) => now - entry.at > OUTBOX_MS)) {
          this.log(`Dropped the alert "${pending.alert.title}": it couldn't be sent for a day.`);
        }
        state.outbox = state.outbox.filter((entry) => now - entry.at <= OUTBOX_MS);
        const free = state.outbox.find((entry) => !entry.claim || entry.claim.until <= now);
        if (!free) return null;
        free.claim = { by: this.sender, until: now + CLAIM_MS };
        return structuredClone(free);
      });
      if (!next) return;
      try {
        await this.sendAlert(next.alert);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.log(`Couldn't send the alert "${next.alert.title}" (${reason}). It is tried again.`);
        await this.change((state) => {
          const pending = state.outbox.find((entry) => entry.id === next.id);
          if (pending?.claim?.by === this.sender) pending.claim = null;
        });
        return;
      }
      await this.change((state) => {
        state.outbox = state.outbox.filter((entry) => entry.id !== next.id);
      });
      this.log(`Sent the alert "${next.alert.title}".`);
    }
  }

  /**
   * Reads the state, lets `apply` change it and saves it, as one step no other process can come
   * between, so none overwrites what another just queued or claimed. Throws when the change can't
   * be saved: nothing may go on as if an alert was queued, claimed or removed when it wasn't.
   */
  private async change<T>(apply: (state: AlertState) => T): Promise<T> {
    const { file } = this;
    if (!file) {
      const state = this.recall();
      const result = apply(state);
      this.memory = structuredClone(state);
      return result;
    }
    // Held by this change alone, so no other change in this process comes between either.
    const release = await lockFile(file);
    try {
      const state = await this.read(file);
      const kept = [...this.unsaved.values()];
      // Its day to be sent starts now: it couldn't be tried before.
      for (const pending of kept) queue(state, { ...pending, at: this.now() });
      const result = apply(state);
      await this.save(file, state);
      for (const pending of kept) {
        // Unless another alert with its key was kept during the save.
        if (this.unsaved.get(pending.key) === pending) this.unsaved.delete(pending.key);
      }
      return result;
    } finally {
      release();
    }
  }

  private clean(alert: Alert): Alert {
    const scrub = (text: string) => redact(text, this.env, this.hidden);
    return {
      title: cut(scrub(alert.title), MAX_TITLE),
      message: cut(scrub(alert.message), MAX_MESSAGE),
      ...(alert.link ? { link: scrub(alert.link) } : {}),
      ...(alert.priority ? { priority: alert.priority } : {}),
    };
  }

  /** Whether a key was raised recently enough to still count. */
  private fresh(at: number): boolean {
    return Number.isFinite(at) && this.now() - at <= RAISED_MS;
  }

  /** The state in memory, without keys raised so long ago that they count as new again. */
  private recall(): AlertState {
    const state = structuredClone(this.memory);
    for (const [key, at] of Object.entries(state.raised)) {
      if (!this.fresh(at)) delete state.raised[key];
    }
    return state;
  }

  /** The state in the file, without keys raised so long ago that they count as new again. */
  private async read(file: string): Promise<AlertState> {
    let text: string;
    try {
      text = await onceFree(() => readFileSync(file, "utf8"));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { raised: {}, outbox: [] };
      // There, but not readable now: saving an empty state over it would lose every alert in it.
      throw stateError("read", error);
    }
    try {
      const data = JSON.parse(text) as Partial<AlertState>;
      const raised: Record<string, number> = {};
      for (const [key, at] of Object.entries(data.raised ?? {})) {
        if (this.fresh(at)) raised[key] = at;
      }
      const outbox = Array.isArray(data.outbox)
        ? data.outbox
            .filter(
              (pending) =>
                typeof pending?.id === "string" &&
                typeof pending.key === "string" &&
                Number.isFinite(pending.at) &&
                isAlert(pending.alert),
            )
            .map((pending) => ({
              ...pending,
              claim:
                typeof pending.claim?.by === "string" && Number.isFinite(pending.claim.until)
                  ? pending.claim
                  : null,
            }))
        : [];
      return { raised, outbox };
    } catch {
      return { raised: {}, outbox: [] }; // Damaged.
    }
  }

  private async save(file: string, state: AlertState): Promise<void> {
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      await onceFree(() => writeFileSync(temporary, JSON.stringify(state)));
      await onceFree(() => renameSync(temporary, file));
    } catch (error) {
      removeFile(temporary);
      throw stateError("save", error);
    }
  }
}

function stateError(doing: "read" | "save", cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(`Could not ${doing} the alert state: ${reason}`, { cause });
}

/**
 * Live usage errors that mean an account's sign-in is missing, expired or revoked, as
 * model-backends words them, such as "Claude sign-in expired. Run claude once to refresh it".
 * Outages, rate limits and timeouts don't match.
 */
const SIGN_IN = /sign(?:ed)?[- ]in|\blog ?in\b|\brejected\b/i;

export function isSignInError(error: string): boolean {
  return SIGN_IN.test(error);
}

interface AccountReading {
  id: string;
  label: string;
  liveError: string | null;
}

export function signInKey(accountId: string): string {
  return `sign-in:${accountId}`;
}

/** What an expired or revoked sign-in sends. */
export function signInAlert(account: AccountReading): Alert {
  const error = (account.liveError ?? "The sign-in doesn't work").trim().replace(/\.?$/, ".");
  return {
    title: `${account.label} needs you to sign in again`,
    message: `${error} Do that on the server the dashboard runs on. Until then its usage can't be read, and runs on it are likely to fail.`,
    priority: "high",
  };
}

/** What systemd's report of a failed unit sends. */
export function unitFailedAlert(unit: string): Alert {
  const dashboard = unit === "model-switchboard.service";
  return {
    title: dashboard ? "The dashboard stopped unexpectedly" : `${unit} failed`,
    message: `systemd reported that ${unit} failed. If it keeps failing, you won't hear again until the dashboard has stayed up for ${UP_MS / 60_000} minutes. To see why: journalctl --user -u ${unit}`,
    priority: "high",
  };
}

export interface AlertWatchOptions {
  alerts: Pick<Alerts, "raise" | "resolve" | "resolveAll" | "flush">;
  engine: Pick<Engine, "refreshUsage" | "status">;
  intervalMs?: number;
  /** How long the dashboard stays up before a unit failure can alert again. */
  upMs?: number;
  now?: () => number;
}

/**
 * Checks the dashboard's health on a timer: reads provider usage, which on a server no one has
 * open would otherwise wait for the next prompt, raises an alert for each sign-in that has
 * expired and resolves it once a reading works again. It also retries alerts that weren't sent.
 */
export class AlertWatch {
  private readonly options: AlertWatchOptions;
  private readonly now: () => number;
  private readonly startedAt: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking: Promise<void> | null = null;

  constructor(options: AlertWatchOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), this.options.intervalMs ?? WATCH_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One check at a time. A problem with the alert state is logged, never thrown. */
  check(): Promise<void> {
    this.checking ??= this.checkOnce()
      .catch((error: unknown) => {
        console.error(
          "Could not check for alerts:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        this.checking = null;
      });
    return this.checking;
  }

  private async checkOnce(): Promise<void> {
    const { alerts, engine } = this.options;
    try {
      await engine.refreshUsage();
    } catch (error) {
      console.error(
        "Could not read provider usage:",
        error instanceof Error ? error.message : error,
      );
    }
    for (const account of engine.status().accounts) {
      if (!account.liveSource) continue;
      if (account.liveError && isSignInError(account.liveError)) {
        await alerts.raise(signInKey(account.id), signInAlert(account));
      } else if (!account.liveError && account.checkedAt !== null) {
        await alerts.resolve(signInKey(account.id));
      }
    }
    if (this.now() - this.startedAt >= (this.options.upMs ?? UP_MS)) {
      await alerts.resolveAll(UNIT_PREFIX);
    }
    await alerts.flush();
  }
}

const USAGE = `Usage: node src/alerts.ts test           Send a test alert to ${ALERT_URL}
       node src/alerts.ts failed <unit>  Alert that a systemd unit failed, for OnFailure=`;

/** A systemd unit name, so nothing else ends up in an alert. */
const UNIT = /^[\w@.:\\-]{1,200}$/;

export interface MainOptions {
  file?: string;
  send?: Send;
  log?: (line: string) => void;
}

/** Runs the alert command line, returning the exit code. */
export async function main(
  argv: string[],
  env: Env = process.env,
  options: MainOptions = {},
): Promise<number> {
  const log = options.log ?? console.log;
  const [command, unit] = argv;
  if (command !== "test" && !(command === "failed" && unit && UNIT.test(unit))) {
    log(USAGE);
    return 2;
  }
  restoreFirstVariable(env, log);
  let channel: AlertChannel | null;
  try {
    channel = alertChannel(env);
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    delete env[ALERT_URL];
    delete env[ALERT_FORMAT];
  }
  if (!channel) {
    log(`${ALERT_URL} isn't set, so there is nowhere to send alerts.`);
    return command === "test" ? 1 : 0;
  }
  const alerts = new Alerts({
    channel,
    file: options.file ?? path.join(REPO_ROOT, "data", "alerts.json"),
    send: options.send,
    env,
    log,
  });
  if (command === "test") {
    // Sent straight away, not kept, so it can be run as often as you like.
    const send = options.send ?? sender(channel);
    try {
      await send({
        title: "Model Switchboard test alert",
        message: "Alerts from this dashboard reach you here.",
      });
    } catch (error) {
      log(`Couldn't send the test alert: ${error instanceof Error ? error.message : error}`);
      return 1;
    }
    log(`Sent a test alert (${channel.format}).`);
    return 0;
  }
  const name = unit as string;
  if (!(await alerts.raise(`${UNIT_PREFIX}${name}`, unitFailedAlert(name)))) {
    log(
      `Already sent an alert that ${name} failed. The next is sent once the dashboard has stayed up for ${UP_MS / 60_000} minutes.`,
    );
  }
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
