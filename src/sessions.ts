import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { checkFolder, RequestError } from "./engine.ts";
import type { Engine } from "./engine.ts";
import { detectSensitive } from "./privacy.ts";
import type {
  Attachment,
  CallTag,
  ChatMessage,
  Decision,
  Effort,
  RunEvent,
  RunHints,
  Thread,
} from "./types.ts";

const TITLE_LENGTH = 60;
/** The longest title you can give a session yourself. */
export const MAX_TITLE = 120;
/** The latest steps a reply keeps, so an hours-long agent run stays a small file. */
const MAX_STEPS = 500;
/**
 * How many characters of attachments, as base64, stay in memory for reruns across all sessions.
 * Room for two of the largest prompts the server accepts.
 */
const MAX_KEPT_ATTACHMENTS = 64 * 1024 * 1024;
const ID = /^[\w-]+$/;

export class SessionError extends Error {
  readonly status: 404 | 409;

  constructor(status: 404 | 409, message: string) {
    super(message);
    this.name = "SessionError";
    this.status = status;
  }
}

export interface StoredMessage {
  role: "user" | "assistant";
  content: string;
  /** User turns: the names of attached files. Their contents are never saved. */
  attachments?: string[];
  /** User turns: sent as Private, so a rerun stays on trusted backends too. */
  private?: boolean;
  /** Assistant turns: the backend that answered, at what effort, and why, when the run said. */
  label?: string;
  effort?: Effort | null;
  effortReason?: string;
  images?: { mime: string; data: string }[];
  /** Agent turns: what the agent did on the way, oldest first. Never sent to a model. */
  steps?: { tool: string; summary: string }[];
  /** Assistant turns: you stopped the run, rather than it failing. */
  stopped?: boolean;
  stats?: { latencyMs: number; outputTokens: number; usd: number; estimated: boolean };
  error?: string;
  /** Both turns of a failed exchange are kept for you to read but never sent to a model. */
  failed?: boolean;
  /** Assistant turns: an answer a rerun on another model replaced. Kept, never sent to a model. */
  superseded?: boolean;
}

export type SessionStatus = "idle" | "running" | "failed";

export interface SessionSummary {
  id: string;
  title: string;
  /** The folder an agent works in, or null for a tool-free chat. Fixed when it is created. */
  folder: string | null;
  createdAt: number;
  updatedAt: number;
  status: SessionStatus;
  /** A run finished since you last looked at the session. */
  unread: boolean;
  /** Kept out of the sidebar's main list until it is restored. */
  archived: boolean;
  /**
   * The folder the sidebar lists it under, when that isn't the one it works in: an autopilot
   * build works in a worktree but belongs with its repo.
   */
  group?: string;
  /**
   * Why you can't send to it, while autopilot holds it for a build or once that build is over.
   * Only autopilot, with the key it got, can send while it holds the session.
   */
  held?: string;
  /**
   * The files of its latest prompt are still in memory, so it can be rerun with them. Worked out
   * when asked for, never saved; absent when that prompt had none or they are gone.
   */
  attachmentsKept?: true;
}

/** Why a session's next prompt is private whatever its own box says. At least one is set. */
export interface KeptPrivate {
  /** An earlier prompt was sent as Private. */
  marked: boolean;
  /** What the history looks like it holds, such as "API key". Labels only, never the text. */
  reasons: string[];
}

export interface Session extends SessionSummary {
  messages: StoredMessage[];
  /**
   * Its history makes the next prompt private. Worked out when asked for, never saved; absent
   * when that prompt's own box and text decide.
   */
  keptPrivate?: KeptPrivate;
  /** The latest routing decision, for the side panel. */
  decision: Decision | null;
  /** You named it, so its first prompt no longer titles it. */
  renamed?: boolean;
  /** Its hold is over for good. Until then its folder is reserved for whoever holds it. */
  sealed?: boolean;
  /**
   * The CLI sessions its turns kept to carry on from (see SendInput's carryOn), by backend. They
   * are deleted when its hold is sealed, so they don't stay in your own resume lists.
   */
  cliSessions?: { backend: string; id: string }[];
}

/** A folder as the file system knows it, so two spellings of one folder compare equal. */
function canonical(folder: string): string {
  let resolved = path.resolve(folder);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // A folder that's gone is compared as given.
  }
  // Windows and macOS compare names without regard to case.
  return process.platform === "linux" ? resolved : resolved.toLowerCase();
}

/** Whether `folder` is `root` or inside it. */
function within(folder: string, root: string): boolean {
  const relative = path.relative(canonical(root), canonical(folder));
  return relative === "" || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
}

export interface SendInput {
  text: string;
  attachments?: Attachment[];
  hints?: RunHints;
  /** What the turn is for, for the ledger. Set by autopilot and the orchestrator, not the page. */
  tag?: CallTag;
  /**
   * One turn of a held agent's work, such as an autopilot build's fix round: it stays on the
   * backend of the turn before, without the decision model, and that CLI carries on its own
   * session, so the agent keeps what it read and did. Where it left off is kept in memory only,
   * so after a restart the next turn starts a fresh CLI, told the whole conversation.
   */
  carryOn?: boolean;
}

interface ActiveRun {
  events: RunEvent[];
  controller: AbortController;
  done: boolean;
  finished: Promise<void>;
  wake: Set<() => void>;
}

/** How much room a prompt's attachments take up in memory. */
function sizeOf(attachments: Attachment[]): number {
  return attachments.reduce((total, file) => total + (file?.data?.length ?? 0), 0);
}

function summary(session: Session): SessionSummary {
  const { id, title, folder, createdAt, updatedAt, status, unread, archived, group, held } =
    session;
  const entry: SessionSummary = {
    id,
    title,
    folder,
    createdAt,
    updatedAt,
    status,
    unread,
    archived,
  };
  if (group) entry.group = group;
  if (held) entry.held = held;
  return entry;
}

export interface CreateOptions {
  /** A title to start with, kept when the first prompt is sent. */
  title?: string;
  /** The folder the sidebar lists the session under, if not its own. */
  group?: string;
}

function titleFrom(text: string, attachments: string[]): string {
  const line = text
    .split("\n")
    .map((part) => part.replace(/\s+/g, " ").trim())
    .find(Boolean);
  const title = line ?? attachments.join(", ");
  if (!title) return "New session";
  return title.length > TITLE_LENGTH ? `${title.slice(0, TITLE_LENGTH - 1).trimEnd()}…` : title;
}

/** What the model sees: every turn that did not fail and was not replaced. */
function history(messages: StoredMessage[]): ChatMessage[] {
  return messages
    .filter((message) => !message.failed && !message.superseded)
    .map((message) => ({ role: message.role, content: message.content }));
}

/** Whether what the model sees has a prompt sent as Private, which its own box no longer says. */
function hasPrivate(messages: StoredMessage[]): boolean {
  return messages.some(({ failed, superseded, private: own }) => own && !failed && !superseded);
}

/** What the engine will find in the history sent with the next prompt, so the page can say first. */
function keptPrivate(messages: StoredMessage[]): KeptPrivate | null {
  const marked = hasPrivate(messages);
  // Joined as Engine.decide() joins them, so both find the same.
  const text = history(messages).map((message) => message.content);
  const reasons = detectSensitive(text.join("\n"));
  return marked || reasons.length ? { marked, reasons } : null;
}

/**
 * Sessions and the runs inside them. The server owns each run, so it keeps going when the page
 * that started it closes, and any page can follow it. Each session is saved as one JSON file.
 */
export class SessionStore {
  private readonly engine: Pick<Engine, "run"> & Partial<Pick<Engine, "forgetCliSession">>;
  private readonly dir: string | null;
  private readonly now: () => number;
  private readonly attachmentLimit: number;
  private readonly sessions = new Map<string, Session>();
  private readonly runs = new Map<string, ActiveRun>();
  /** The keys of sessions held for a build in progress. A restart forgets them. */
  private readonly keys = new Map<string, string>();
  /** The check commands of the repo each held session works in. A restart forgets them too. */
  private readonly checks = new Map<string, string[]>();
  /** Where each session's carried-on turns left off. A restart forgets them. */
  private readonly threads = new Map<string, Thread>();
  /**
   * Each session's latest prompt's attachments, for a rerun, used longest ago first. Only ever in
   * memory, so a restart forgets them.
   */
  private readonly attachments = new Map<string, Attachment[]>();
  /** CLI sessions being deleted, so idle() waits for them. */
  private readonly forgetting = new Set<Promise<void>>();

  /** With no folder, sessions live only in memory. */
  constructor(
    engine: Pick<Engine, "run"> & Partial<Pick<Engine, "forgetCliSession">>,
    dir: string | null,
    now: () => number = Date.now,
    attachmentLimit: number = MAX_KEPT_ATTACHMENTS,
  ) {
    this.engine = engine;
    this.dir = dir;
    this.now = now;
    this.attachmentLimit = attachmentLimit;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      this.load(dir);
    }
  }

  private load(dir: string): void {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      let session: Session;
      try {
        session = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as Session;
        if (!ID.test(session.id) || !Array.isArray(session.messages)) continue;
      } catch {
        continue;
      }
      // Sessions saved before archiving existed have no flag.
      session.archived = session.archived === true;
      if (session.status === "running") {
        // The server stopped mid-run, so whatever the model was doing ended with it.
        const last = session.messages.at(-1);
        if (last?.role === "user") last.failed = true;
        session.messages.push({
          role: "assistant",
          content: "",
          error: "Stopped when the server restarted.",
          failed: true,
        });
        session.status = "failed";
        session.unread = true;
        this.trySave(session);
      }
      this.sessions.set(session.id, session);
    }
  }

  private save(session: Session): void {
    if (!this.dir) return;
    const file = path.join(this.dir, `${session.id}.json`);
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, JSON.stringify(session));
    renameSync(temporary, file);
  }

  /**
   * Saves a session at startup or with a run under way. A failed save, such as on a full disk,
   * doesn't stop the dashboard from starting or cost you the run: the change stays in memory, and
   * is saved with the session's next one.
   */
  private trySave(session: Session): void {
    try {
      this.save(session);
    } catch (error) {
      console.error(`Could not save session ${session.id}:`, error);
    }
  }

  private find(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new SessionError(404, "Session not found");
    return session;
  }

  /**
   * Keeps the latest prompt's attachments for a rerun, in place of the prompt before's. Past the
   * limit, other sessions' go first, those used longest ago before the rest.
   */
  private keepAttachments(id: string, attachments: Attachment[]): void {
    this.attachments.delete(id);
    const size = sizeOf(attachments);
    if (!attachments.length || size > this.attachmentLimit) return;
    let total = size;
    for (const kept of this.attachments.values()) total += sizeOf(kept);
    for (const [oldest, kept] of this.attachments) {
      if (total <= this.attachmentLimit) break;
      this.attachments.delete(oldest);
      total -= sizeOf(kept);
    }
    this.attachments.set(id, attachments);
  }

  /** Tells the page whether the files are still here, which rerun() goes by too. */
  private withKept<T extends SessionSummary>(session: T): T {
    return this.attachments.has(session.id) ? { ...session, attachmentsKept: true } : session;
  }

  list(): SessionSummary[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((session) => this.withKept(summary(session)));
  }

  get(id: string): Session {
    const session = this.withKept(structuredClone(this.find(id)));
    const kept = keptPrivate(session.messages);
    return kept ? { ...session, keptPrivate: kept } : session;
  }

  /**
   * Folders that sessions work in, most recently used first. For an autopilot build that is its
   * repo, since its worktree goes away when the build ends.
   */
  recentFolders(): string[] {
    const folders = this.list()
      .map((session) => session.group ?? session.folder)
      .filter((folder): folder is string => folder !== null);
    return [...new Set(folders)];
  }

  create(folder: string | null, options: CreateOptions = {}): Session {
    if (folder !== null) {
      const reason = this.reserved(checkFolder(folder));
      if (reason) throw new SessionError(409, reason);
    }
    const now = this.now();
    const title = options.title?.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
    const session: Session = {
      id: randomUUID(),
      title: title || "New session",
      folder: folder === null ? null : checkFolder(folder),
      createdAt: now,
      updatedAt: now,
      status: "idle",
      unread: false,
      archived: false,
      messages: [],
      decision: null,
    };
    if (title) session.renamed = true;
    if (options.group) session.group = options.group;
    this.sessions.set(session.id, session);
    this.save(session);
    return structuredClone(session);
  }

  /**
   * Holds the session for autopilot, so only a send with the key returned runs, and it can't be
   * deleted. Nothing else can start a run in its folder while the build checks and reviews it.
   * `checks` are the repo's check commands, whose output its agent gets cut short.
   */
  hold(id: string, reason: string, checks: string[] = []): string {
    const session = this.find(id);
    const key = randomUUID();
    this.keys.set(id, key);
    this.checks.set(id, checks);
    session.held = reason;
    delete session.sealed;
    this.save(session);
    return key;
  }

  /**
   * Why no new run may start in `folder`, or null when one may: it is in the folder of a session
   * held for a build, such as an autopilot worktree. Only that session, with its key, works there
   * until the hold is sealed. A hold a restart interrupted keeps its folder reserved until whoever
   * held it seals it. `except` is a session asking about its own folder.
   */
  reserved(folder: string, except?: string): string | null {
    for (const session of this.sessions.values()) {
      if (session.id === except || !session.held || session.sealed || !session.folder) continue;
      if (within(folder, session.folder)) {
        return `${session.title} holds this folder for a build, so nothing else can work in it until the build is over.`;
      }
    }
    return null;
  }

  /**
   * Ends a hold for good: no one can send to the session again, since its build is over and its
   * worktree is gone or may be reused. It can still be read, archived and deleted.
   */
  seal(id: string, reason: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.endHold(session, reason);
    this.save(session);
  }

  /** Seals the session in memory and forgets its CLI sessions. The caller saves it. */
  private endHold(session: Session, reason: string): void {
    this.keys.delete(session.id);
    this.checks.delete(session.id);
    this.threads.delete(session.id);
    session.held = reason;
    session.sealed = true;
    const kept = session.cliSessions ?? [];
    delete session.cliSessions;
    for (const { backend, id: cliSession } of kept) {
      const forgot = (this.engine.forgetCliSession?.(backend, cliSession) ?? Promise.resolve())
        .catch(() => {})
        .finally(() => this.forgetting.delete(forgot));
      this.forgetting.add(forgot);
    }
  }

  /**
   * At startup, seals every hold that no build will: its build is over or gone. Holds sealed
   * before sealing was saved look like this, and would otherwise reserve their folders for good.
   * `owned` says whether a build still has a session to seal.
   */
  sealOrphans(owned: (id: string) => boolean): void {
    for (const session of this.sessions.values()) {
      if (!session.held || session.sealed || owned(session.id)) continue;
      this.endHold(session, session.held);
      this.trySave(session);
    }
  }

  private checkHold(session: Session, key?: string): void {
    if (session.held && (!key || this.keys.get(session.id) !== key)) {
      throw new SessionError(409, session.held);
    }
    const reason = session.folder ? this.reserved(session.folder, session.id) : null;
    if (reason) throw new SessionError(409, reason);
  }

  /**
   * Starts a run on the session's next prompt. It runs on whether or not anyone follows it. A
   * held session takes a prompt only with its key.
   */
  send(id: string, input: SendInput, key?: string): void {
    const session = this.find(id);
    if (this.runs.has(id)) throw new SessionError(409, "This session is already running");
    this.checkHold(session, key);
    const attachments = input.attachments ?? [];
    const names = attachments.map((file) => String(file?.name ?? "file"));
    const user: StoredMessage = { role: "user", content: String(input.text ?? "") };
    if (names.length) user.attachments = names;
    if (input.hints?.private) user.private = true;
    if (!session.messages.length && !session.renamed) {
      session.title = titleFrom(user.content, names);
    }
    session.messages.push(user);
    this.keepAttachments(id, attachments);
    this.start(session, user, {
      messages: history(session.messages),
      attachments,
      hints: hasPrivate(session.messages) ? { ...input.hints, private: true } : input.hints,
      folder: session.folder ?? undefined,
      ...(input.tag && { tag: input.tag }),
      // A held session is an autopilot build or orchestrator run, which no one is reading.
      unattended: Boolean(session.held),
      ...(session.held && { checks: this.checks.get(id) ?? [] }),
      ...(input.carryOn ? { thread: { ...this.threads.get(id) } } : {}),
    });
  }

  /**
   * Runs the session's latest prompt again on the model and effort in `hints`, for when you
   * disagree with the router's pick. The earlier answer stays until the rerun finishes, and is
   * then kept as replaced; if the rerun fails, the earlier answer still stands.
   */
  rerun(id: string, hints: RunHints): void {
    const session = this.find(id);
    if (this.runs.has(id)) throw new SessionError(409, "This session is already running");
    this.checkHold(session);
    const index = session.messages.findLastIndex((message) => message.role === "user");
    const user = session.messages[index];
    if (!user) throw new SessionError(409, "Nothing to rerun yet");
    const backend = hints?.backend;
    if (typeof backend !== "string" || !backend || backend === "auto") {
      throw new RequestError("Pick a model to rerun this prompt on");
    }
    const attachments = this.attachments.get(id) ?? [];
    if (user.attachments?.length && !attachments.length) {
      // The page shows the same words, from rerunState in public/override.js.
      throw new SessionError(
        409,
        "This prompt had attachments the server no longer keeps. Send it again with them to use another model.",
      );
    }
    this.keepAttachments(id, attachments);
    const earlier = session.messages.slice(0, index);
    this.start(session, user, {
      messages: [...history(earlier), { role: "user", content: user.content }],
      attachments,
      hints: {
        ...hints,
        private: Boolean(hints.private) || Boolean(user.private) || hasPrivate(earlier),
      },
      folder: session.folder ?? undefined,
      // You asked for this model's answer to compare, so no other model stands in for it.
      alone: true,
    });
  }

  private start(
    session: Session,
    user: StoredMessage,
    request: Parameters<Engine["run"]>[0],
  ): void {
    session.status = "running";
    // A prompt to an archived session brings it back to the main list.
    session.archived = false;
    session.updatedAt = this.now();
    this.trySave(session);

    const run: ActiveRun = {
      events: [],
      controller: new AbortController(),
      done: false,
      finished: Promise.resolve(),
      wake: new Set(),
    };
    this.runs.set(session.id, run);
    run.finished = this.execute(session, user, run, request);
  }

  private async execute(
    session: Session,
    user: StoredMessage,
    run: ActiveRun,
    request: Parameters<Engine["run"]>[0],
  ): Promise<void> {
    const reply: StoredMessage = { role: "assistant", content: "" };
    let completed = false;
    const push = (event: RunEvent) => {
      run.events.push(event);
      for (const wake of run.wake) wake();
      run.wake.clear();
    };
    try {
      for await (const event of this.engine.run(request, run.controller.signal)) {
        switch (event.type) {
          case "injected":
            user.content = event.text;
            break;
          case "decision":
            session.decision = event.decision;
            break;
          case "attempt":
            reply.label = event.label;
            reply.effort = event.effort;
            if (event.effortReason) reply.effortReason = event.effortReason;
            else delete reply.effortReason;
            // The next turn carries on from the last backend to take this one.
            if (request.thread) this.threads.set(session.id, { backend: event.backend });
            break;
          case "session": {
            if (request.thread) {
              this.threads.set(session.id, { backend: event.backend, session: event.id });
            }
            const kept = (session.cliSessions ??= []);
            if (!kept.some((entry) => entry.backend === event.backend && entry.id === event.id)) {
              kept.push({ backend: event.backend, id: event.id });
              this.trySave(session);
            }
            break;
          }
          case "step":
          case "fallback": {
            // A limit cut the reply off, and the next model answers in full.
            if (event.type === "fallback" && event.restart) {
              reply.content = "";
              delete reply.images;
            }
            // A fallback is marked only among steps, to show where the next agent took over.
            if (event.type === "fallback" && !reply.steps) break;
            const steps = (reply.steps ??= []);
            steps.push(
              event.type === "step"
                ? { tool: event.tool, summary: event.summary }
                : {
                    tool: "fallback",
                    summary: `${event.from} failed: ${event.reason}`.slice(0, 200),
                  },
            );
            if (steps.length > MAX_STEPS) steps.splice(0, steps.length - MAX_STEPS);
            break;
          }
          case "text":
            reply.content += event.text;
            break;
          case "image":
            (reply.images ??= []).push({ mime: event.mime, data: event.data });
            break;
          case "done":
            completed = true;
            reply.label = event.label;
            reply.stats = {
              latencyMs: event.latencyMs,
              outputTokens: event.outputTokens,
              usd: event.usd,
              estimated: event.estimated,
            };
            break;
          case "error":
            reply.error = event.message;
            break;
        }
        push(event);
      }
    } catch (error) {
      reply.error = error instanceof Error ? error.message : "The run failed";
      push({ type: "error", message: reply.error });
    }
    if (run.controller.signal.aborted) {
      reply.error = "Stopped.";
      reply.stopped = true;
    } else if (!completed && !reply.error) reply.error = "The run ended before the model finished.";
    // On a rerun, the answers this prompt already has.
    const earlier = session.messages.slice(session.messages.indexOf(user) + 1);
    if (reply.error) {
      reply.failed = true;
      // A rerun that fails leaves the answer it was meant to replace standing.
      if (!earlier.some((message) => !message.failed && !message.superseded)) user.failed = true;
    } else {
      for (const message of earlier) message.superseded = true;
      delete user.failed;
    }
    session.messages.push(reply);
    session.status = reply.error ? "failed" : "idle";
    session.unread = true;
    session.updatedAt = this.now();
    this.trySave(session);
    this.runs.delete(session.id);
    run.done = true;
    for (const wake of run.wake) wake();
    run.wake.clear();
  }

  /**
   * The events of the session's running run from index `from` on, as they happen. Ends when the
   * run does, or at once when nothing is running, after which the saved session has the result.
   */
  async *follow(id: string, from = 0, signal?: AbortSignal): AsyncGenerator<RunEvent> {
    this.find(id);
    const run = this.runs.get(id);
    if (!run) return;
    let index = Math.max(0, from);
    let wake = () => {};
    // One listener for the whole run, since a long one can wait for thousands of events.
    const onAbort = () => wake();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // Nothing runs between these checks and the wait, so no event or abort is missed there.
      while (!signal?.aborted) {
        if (index < run.events.length) {
          yield run.events[index++] as RunEvent;
        } else if (run.done) {
          return;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
            run.wake.add(resolve);
          });
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      run.wake.delete(wake);
    }
  }

  stop(id: string): void {
    this.find(id);
    this.runs.get(id)?.controller.abort();
  }

  /** Stops every run, for shutdown. */
  stopAll(): void {
    for (const run of this.runs.values()) run.controller.abort();
  }

  markSeen(id: string): void {
    const session = this.find(id);
    if (!session.unread) return;
    session.unread = false;
    this.save(session);
  }

  /** Names the session. Its place in the list, which follows activity, stays the same. */
  rename(id: string, title: string): SessionSummary {
    const session = this.find(id);
    const clean = String(title ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) throw new RequestError("Give the session a title");
    if (clean.length > MAX_TITLE) {
      throw new RequestError(`Keep the title to ${MAX_TITLE} characters or fewer`);
    }
    session.title = clean;
    session.renamed = true;
    this.save(session);
    return this.withKept(summary(session));
  }

  /** Moves the session out of the main list, or back into it. A running one stays put. */
  setArchived(id: string, archived: boolean): SessionSummary {
    const session = this.find(id);
    if (archived) this.refuseRunning([id], "archiving");
    session.archived = archived;
    this.save(session);
    return this.withKept(summary(session));
  }

  /** Archives or restores every session asked for, or none if any is unknown or still running. */
  setArchivedMany(ids: string[], archived: boolean): void {
    const asked = ids.map((id) => this.find(id));
    this.refuseRunning(ids, archived ? "archiving" : "restoring");
    for (const session of asked) {
      session.archived = archived;
      this.save(session);
    }
  }

  remove(id: string): void {
    this.removeMany([id]);
  }

  /** Deletes every session asked for, or none if any is unknown, held or still running. */
  removeMany(ids: string[]): void {
    const asked = ids.map((id) => this.find(id));
    // Deleting one would also free its folder, which a build may still be saving work from.
    if (asked.some((session) => session.held && !session.sealed)) {
      throw new SessionError(409, "Autopilot is still building in this session");
    }
    this.refuseRunning(ids, "deleting");
    for (const id of ids) {
      this.sessions.delete(id);
      this.attachments.delete(id);
      if (this.dir) rmSync(path.join(this.dir, `${id}.json`), { force: true });
    }
  }

  private refuseRunning(ids: string[], doing: string): void {
    if (!ids.some((id) => this.runs.has(id))) return;
    throw new SessionError(
      409,
      ids.length === 1
        ? `Stop this session before ${doing} it`
        : `Stop the running sessions before ${doing} them`,
    );
  }

  /** Resolves once no session is running and no kept CLI session is still being deleted. */
  async idle(): Promise<void> {
    while (this.runs.size || this.forgetting.size) {
      await Promise.all([
        ...[...this.runs.values()].map((run) => run.finished),
        ...this.forgetting,
      ]);
    }
  }
}
