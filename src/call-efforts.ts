import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CallRecord, Effort } from "model-backends";

/**
 * The effort a call ran at: a level, "default" when the model turned the level down and ran at
 * its own default, or null when the model has no effort setting.
 */
export type CallEffort = Effort | "default" | null;

/**
 * The effort each call ran at, kept beside model-backends' usage ledger, whose table this app
 * can't add a column to. Each row is written right after its ledger row, so rows pair up with
 * ledger calls by time and backend, in the order both were written. Labels only: never prompt text.
 */
export class CallEfforts {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS call_efforts (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        backend TEXT NOT NULL,
        effort TEXT
      );
      CREATE INDEX IF NOT EXISTS call_efforts_ts ON call_efforts (ts);
    `);
  }

  record(ts: number, backend: string, effort: CallEffort): void {
    this.db
      .prepare("INSERT INTO call_efforts (ts, backend, effort) VALUES (?, ?, ?)")
      .run(ts, backend, effort);
  }

  /**
   * The effort of each call, newest first as the ledger lists them. Undefined for a call with no
   * row here, such as one made before efforts were kept.
   */
  of(calls: Pick<CallRecord, "ts" | "backend">[]): (CallEffort | undefined)[] {
    if (!calls.length) return [];
    const oldest = Math.min(...calls.map((call) => call.ts));
    const rows = this.db
      .prepare("SELECT ts, backend, effort FROM call_efforts WHERE ts >= ? ORDER BY id DESC")
      .all(oldest) as { ts: number; backend: string; effort: CallEffort }[];
    const used = new Set<number>();
    return calls.map((call) => {
      const index = rows.findIndex(
        (row, at) => !used.has(at) && row.ts === call.ts && row.backend === call.backend,
      );
      if (index < 0) return undefined;
      used.add(index);
      return rows[index]?.effort ?? null;
    });
  }

  close(): void {
    this.db.close();
  }
}
