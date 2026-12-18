import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { UsageLedger } from "model-backends";
import { CallEfforts } from "../src/call-efforts.ts";

test("efforts pair with calls by time and backend, in the order both were written", () => {
  const efforts = new CallEfforts(":memory:");
  efforts.record(1, "a", "low");
  efforts.record(2, "a", "high");
  efforts.record(2, "a", "max");
  efforts.record(2, "b", null);
  // Newest first, as the ledger lists calls; the call at 0 was made before efforts were kept.
  const calls = [
    { ts: 2, backend: "b" },
    { ts: 2, backend: "a" },
    { ts: 2, backend: "a" },
    { ts: 1, backend: "a" },
    { ts: 0, backend: "a" },
  ];
  assert.deepEqual(efforts.of(calls), [null, "max", "high", "low", undefined]);
  assert.deepEqual(efforts.of([]), []);
  efforts.close();
});

test("efforts share the usage database file and outlast a restart", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "call-efforts-"));
  const file = path.join(dir, "data", "usage.sqlite");
  try {
    const ledger = new UsageLedger(file);
    const efforts = new CallEfforts(file);
    efforts.record(5, "a", "medium");
    efforts.close();
    ledger.close();
    const reopened = new CallEfforts(file);
    assert.deepEqual(reopened.of([{ ts: 5, backend: "a" }]), ["medium"]);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
