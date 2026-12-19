import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { UsageLedger } from "model-backends";
import type { CallRecord } from "model-backends";
import { effortReport, formatReport, readCalls } from "../src/effort-report.ts";

function call(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    ts: 1,
    account: "main",
    backend: "opus",
    task: "chat",
    status: "ok",
    inputTokens: 10,
    outputTokens: 100,
    usd: 0,
    weight: 1,
    latencyMs: 1000,
    estimated: false,
    effort: "medium",
    ...overrides,
  };
}

function withFile(run: (file: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "effort-report-"));
  try {
    run(path.join(dir, "usage.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function report(calls: CallRecord[]) {
  let result: ReturnType<typeof effortReport> | undefined;
  withFile((file) => {
    const ledger = new UsageLedger(file);
    for (const each of calls) ledger.record(each);
    ledger.close();
    result = effortReport(readCalls(file));
  });
  return result as ReturnType<typeof effortReport>;
}

test("levels are compared within one model and kind of work, with the calls behind each", () => {
  const { groups } = report([
    call({ outputTokens: 100, latencyMs: 1000 }),
    call({ outputTokens: 200, latencyMs: 3000 }),
    call({ outputTokens: 900, latencyMs: 9000 }),
    call({ effort: "high", outputTokens: 500, latencyMs: 4000 }),
    call({ effort: "high", outputTokens: 300, latencyMs: 2000 }),
    call({ effort: "default", outputTokens: 250 }),
    // The same level on other work or another model never mixes in.
    call({ effort: "high", task: "code", outputTokens: 9000 }),
    call({ effort: "high", task: "code", stage: "build", job: "j", outputTokens: 8000 }),
    call({ effort: "high", backend: "gpt", stage: "fix round 1", job: "j", outputTokens: 7000 }),
    call({ effort: "high", backend: "gpt", stage: "fix round 2", job: "j", outputTokens: 7000 }),
  ]);
  assert.deepEqual(
    groups.map((group) => `${group.backend} ${group.work}`),
    ["gpt chat (fix round)", "opus chat", "opus code", "opus code (build)"],
  );
  assert.deepEqual(groups[1]?.levels, [
    { effort: "medium", calls: 3, outputTokens: 200, latencyMs: 3000, ratio: 1 },
    { effort: "high", calls: 2, outputTokens: 400, latencyMs: 3000, ratio: 2 },
    { effort: "default", calls: 1, outputTokens: 250, latencyMs: 1000, ratio: null },
  ]);
  // With no calls at medium there is nothing to compare with.
  assert.equal(groups[0]?.levels[0]?.ratio, null);
});

test("calls without a finished reply, real token counts or a level are left out and counted", () => {
  const { groups, total, left } = report([
    call(),
    call({ effort: undefined }),
    call({ effort: undefined, estimated: true }),
    call({ status: "partial" }),
    call({ status: "rate_limit", estimated: true }),
    call({ estimated: true, outputTokens: 5000 }),
    call({ outputTokens: 0 }),
    call({ effort: "no-setting" }),
  ]);
  assert.equal(total, 8);
  assert.deepEqual(left, { notRecorded: 2, unfinished: 2, unreported: 2, noSetting: 1 });
  assert.deepEqual(
    groups.flatMap((group) => group.levels.map((level) => level.calls)),
    [1],
  );
});

test("each weight is set beside the median ratio of the groups that have both levels", () => {
  const { weights } = report([
    call({ outputTokens: 100 }),
    call({ effort: "high", outputTokens: 300 }),
    call({ backend: "gpt", outputTokens: 100 }),
    call({ backend: "gpt", effort: "high", outputTokens: 500 }),
    call({ backend: "gpt", effort: "high", outputTokens: 500 }),
    // No medium to compare with.
    call({ backend: "lone", effort: "high", outputTokens: 9999 }),
  ]);
  assert.deepEqual(weights, [
    { effort: "high", weight: 2, measured: 4, groups: 2, calls: 3, mediumCalls: 2 },
  ]);
});

test("the report opens the database read-only, and reads one from before efforts", () => {
  withFile((file) => {
    const ledger = new UsageLedger(file);
    ledger.record(call());
    ledger.close();
    const db = new DatabaseSync(file);
    db.exec("ALTER TABLE calls DROP COLUMN effort");
    const { groups, left } = effortReport(readCalls(file));
    assert.deepEqual(groups, []);
    assert.equal(left.notRecorded, 1);
    const columns = db.prepare("PRAGMA table_info(calls)").all() as { name: string }[];
    db.close();
    assert.ok(!columns.some((column) => column.name === "effort"));
  });
});

test("a missing database is reported rather than created", () => {
  withFile((file) => {
    assert.throws(() => readCalls(file), /No usage database at/);
    assert.equal(existsSync(file), false);
  });
});

test("the printed report has the counts behind each figure, and says when there are too few", () => {
  const text = formatReport(
    report([
      call({ outputTokens: 1200, latencyMs: 1500 }),
      call({ effort: "high", outputTokens: 2400, latencyMs: 61_000 }),
      call({ effort: undefined }),
    ]),
  );
  assert.match(text, /3 calls recorded, 2 compared/);
  assert.match(text, /1 with no effort recorded/);
  assert.match(text, /opus, chat/);
  assert.match(text, /high +1 +2,400 +2\.00 +61\.0 s/);
  assert.match(text, /high +2 +2\.00 +1 +1 +1/);
  assert.match(formatReport(report([])), /No calls to compare yet/);
});
