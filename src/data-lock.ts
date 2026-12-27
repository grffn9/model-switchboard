import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

/** How long a start waits for a dashboard that is still ending, such as one being restarted. */
const WAIT_MS = 3_000;
const RETRY_MS = 100;

/** SQLite's result codes for a file another process has locked, and one that isn't a database. */
const SQLITE_BUSY = 5;
const SQLITE_NOTADB = 26;

/** Lets go of the data folder. */
export type Release = () => void;

/**
 * Makes this the only dashboard using `folder`, until it ends or calls the function returned.
 * Throws when another one is, saying where. Take it before reading anything there: a second
 * dashboard would treat the first one's live builds and sessions as cut short by a restart. Keep
 * the function for as long as the folder is in use, since the lock goes with it.
 *
 * The lock is SQLite's on `dashboard.lock`, an empty file. The operating system holds it for this
 * process and drops it however the process ends, so a crash leaves nothing to clean up, and no
 * process id is compared, which another program or a restarted container could have by then.
 */
export async function holdDataFolder(
  folder: string,
  port: number,
  waitMs = WAIT_MS,
): Promise<Release> {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "dashboard.lock");
  const holder = path.join(folder, "dashboard.json");
  const until = Date.now() + waitMs;
  let db = tryLock(file);
  while (!(db instanceof DatabaseSync) && Date.now() < until) {
    await sleep(RETRY_MS);
    db = tryLock(file);
  }
  if (db === "taken") {
    const at = address(holder);
    throw new Error(
      `Model Switchboard is already running${at ? ` at ${at}` : ""} with the data in ${folder}. ` +
        "Use that one, or stop it before starting another.",
    );
  }
  if (!(db instanceof DatabaseSync)) {
    // Such as a drive that can't lock files. That is no sign of another dashboard, and refusing to
    // start would leave you with none.
    console.warn(
      `Couldn't check whether another dashboard uses ${folder} (${db.message}). Don't run two.`,
    );
    return () => {};
  }
  const lock = db;
  try {
    writeFileSync(holder, JSON.stringify({ port }));
  } catch (error) {
    // Only what a second dashboard says about this one depends on it.
    console.warn(`Couldn't save ${holder}: ${reasonOf(error)}`);
  }
  return () => {
    if (!lock.isOpen) return;
    try {
      // While the lock is still held, so this can't be the next dashboard's.
      rmSync(holder, { force: true });
    } catch {
      // The next dashboard replaces it.
    }
    lock.close();
  };
}

/** The open database that holds the lock, "taken" when another one does, or why it can't be had. */
function tryLock(file: string): DatabaseSync | "taken" | Error {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    // Nothing is ever written to it, so it needs no journal beside it.
    db.exec("PRAGMA journal_mode = OFF; BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db?.close();
    // The low byte is the kind of error, and the rest says more about it.
    const code = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
    if (code === SQLITE_BUSY) return "taken";
    if (code === SQLITE_NOTADB) empty(file);
    return error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * Clears a lock file that something else wrote to, for the next try. It is emptied in place, never
 * replaced: a dashboard that locked it meanwhile would be left holding a file no one else sees.
 */
function empty(file: string): void {
  try {
    writeFileSync(file, "");
  } catch {
    // The next try finds the same problem, and reports it.
  }
}

/** Where the dashboard that holds the folder is, or null when it left nothing that says. */
function address(holder: string): string | null {
  try {
    const { port } = JSON.parse(readFileSync(holder, "utf8")) as { port?: unknown };
    return Number.isInteger(port) ? `http://localhost:${port as number}` : null;
  } catch {
    return null;
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
