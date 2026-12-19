import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { UsageLedger } from "model-backends";
import type { CallRecord } from "model-backends";
import { importCallEfforts } from "../src/call-efforts.ts";

function call(ts: number, backend: string, effort?: CallRecord["effort"]): CallRecord {
  return {
    ts,
    account: "main",
    backend,
    task: "chat",
    status: "ok",
    inputTokens: 1,
    outputTokens: 1,
    usd: 0,
    weight: 1,
    latencyMs: 1,
    estimated: false,
    ...(effort && { effort }),
  };
}

function withFile(run: (file: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "call-efforts-"));
  try {
    run(path.join(dir, "usage.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function effortsIn(file: string) {
  const ledger = new UsageLedger(file);
  const efforts = ledger.recent().map((each) => each.effort);
  ledger.close();
  return efforts;
}

test("efforts kept beside the ledger move into it, paired by time, backend and order", () => {
  withFile((file) => {
    const ledger = new UsageLedger(file);
    // Made before efforts were kept, then while they had a table of their own.
    ledger.record(call(0, "a"));
    ledger.record(call(1, "a"));
    ledger.record(call(2, "a"));
    ledger.record(call(2, "a"));
    ledger.record(call(2, "b"));
    // Made since: what the ledger has stands.
    ledger.record(call(3, "a", "low"));
    ledger.close();
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE call_efforts (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, backend TEXT NOT NULL, effort TEXT);
      INSERT INTO call_efforts (ts, backend, effort) VALUES
        (1, 'a', 'default'), (2, 'a', 'high'), (2, 'a', 'max'), (2, 'b', NULL), (3, 'a', 'xhigh')`);
    db.close();

    importCallEfforts(file);
    const moved = ["low", "no-setting", "max", "high", "default", undefined];
    assert.deepEqual(effortsIn(file), moved);
    // The next start finds nothing left to move.
    importCallEfforts(file);
    assert.deepEqual(effortsIn(file), moved);
  });
});

test("a ledger that never had efforts beside it is left as it is", () => {
  withFile((file) => {
    const ledger = new UsageLedger(file);
    ledger.record(call(1, "a"));
    ledger.close();
    importCallEfforts(file);
    assert.deepEqual(effortsIn(file), [undefined]);
  });
});
