import { DatabaseSync } from "node:sqlite";

/** How long to wait for another process that is writing to the same file. */
const BUSY_MS = 5_000;

/**
 * Moves the efforts this app once kept in a table of its own, call_efforts, into the usage
 * ledger, which records them itself since model-backends 0.12.0. Run it at startup, after the
 * ledger has opened the file. Each row there was written right after its ledger row, so rows pair
 * up by time and backend, in the order both were written. A null meant no effort setting. The
 * table stays, since an earlier version put back by a deploy still writes to it, and what it
 * writes is moved at the next start. Efforts the ledger already has are never changed.
 */
export function importCallEfforts(file: string): void {
  const db = new DatabaseSync(file, { timeout: BUSY_MS });
  try {
    const kept = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'call_efforts'")
      .get();
    if (!kept) return;
    db.exec(`
      WITH kept AS (
        SELECT ts, backend, COALESCE(effort, 'no-setting') AS effort,
               ROW_NUMBER() OVER (PARTITION BY ts, backend ORDER BY id) AS nth
        FROM call_efforts),
      made AS (
        SELECT id, ts, backend,
               ROW_NUMBER() OVER (PARTITION BY ts, backend ORDER BY id) AS nth
        FROM calls WHERE ts >= (SELECT MIN(ts) FROM call_efforts))
      UPDATE calls SET effort = kept.effort
      FROM made JOIN kept USING (ts, backend, nth)
      WHERE calls.id = made.id AND calls.effort IS NULL`);
  } finally {
    db.close();
  }
}
