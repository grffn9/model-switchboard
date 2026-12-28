import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { UsageLedger } from "model-backends";
import type { CallRecord } from "model-backends";
import { GapReader } from "../src/costs.ts";
import { Engine } from "../src/engine.ts";
import { makeAccount, makeBackend, makeConfig } from "./helpers.ts";

const NOW = Date.UTC(2026, 10, 23, 12);
const MONTH = Date.UTC(2026, 10, 1);
const ACCOUNTS = ["a", "b", "c", "d"];
const STATUSES = ["ok", "ok", "ok", "partial", "cancelled", "timeout", "rate_limit", "auth"];

function call(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    ts: NOW,
    account: "a",
    backend: "paid-a",
    task: "chat",
    status: "cancelled",
    inputTokens: 0,
    outputTokens: 0,
    usd: 0.001,
    weight: 1,
    latencyMs: 1,
    estimated: true,
    ...overrides,
  };
}

/** Runs with a ledger in a file and its reader, and removes both after. */
function withLedger(run: (ledger: UsageLedger, reader: GapReader, file: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "costs-"));
  const file = path.join(dir, "usage.sqlite");
  const ledger = new UsageLedger(file);
  const reader = new GapReader(file);
  try {
    run(ledger, reader, file);
  } finally {
    reader.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Four accounts, each with budgets by month and day, a paid backend and a free one. */
function engineFor(ledger: UsageLedger, gapReader?: GapReader, now = () => NOW) {
  const backends = ACCOUNTS.flatMap((account) => [
    makeBackend({ id: `paid-${account}`, account, price: { input: 1, output: 2 } }),
    makeBackend({ id: `free-${account}`, account }),
  ]);
  const limits = [
    { window: "month" as const, usd: 20 },
    { window: "day" as const, usd: 5 },
  ];
  const accounts = ACCOUNTS.map((id) => makeAccount(id, { kind: "api", limits }));
  const config = makeConfig(backends, accounts);
  return new Engine({ config, ledger, gapReader, adapters: {}, env: {}, now });
}

/** Fills the file in one transaction, since one for each call would be slow. */
function fill(file: string, calls: CallRecord[]): void {
  const db = new DatabaseSync(file);
  const insert = db.prepare(
    `INSERT INTO calls (ts, account, backend, task, status, input_tokens, output_tokens, usd,
                        weight, latency_ms, estimated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.exec("BEGIN");
  for (const each of calls) {
    insert.run(
      each.ts,
      each.account,
      each.backend,
      each.task,
      each.status,
      each.inputTokens,
      each.outputTokens,
      each.usd,
      each.weight,
      each.latencyMs,
      each.estimated ? 1 : 0,
    );
  }
  db.exec("COMMIT");
  db.close();
}

test("with 10,000 calls this month, costs and gaps are those of reading the whole ledger", () => {
  withLedger((ledger, reader, file) => {
    // From a week before the month to now, over every account, price, status and estimate.
    const from = MONTH - 7 * 86_400_000;
    const total = 14_000;
    fill(
      file,
      Array.from({ length: total }, (_, i) => {
        const account = ACCOUNTS[i % 4] as string;
        const kind = i % 7 === 0 ? "free" : i % 11 === 0 ? "removed" : "paid";
        return call({
          ts: from + Math.floor(((NOW - from) * i) / (total - 1)),
          account,
          backend: `${kind}-${account}`,
          status: STATUSES[(i * 5 + Math.floor(i / 8)) % STATUSES.length],
          estimated: i % 3 === 0,
        });
      }),
    );
    const thisMonth = ledger.recent(total).filter((each) => each.ts >= MONTH).length;
    assert.ok(thisMonth >= 10_000, `${thisMonth} calls this month`);

    // The ledger must not be read through: only the dashboard's list of the latest calls is.
    const sizes: (number | undefined)[] = [];
    const recent = ledger.recent.bind(ledger);
    ledger.recent = (limit) => {
      sizes.push(limit);
      return recent(limit);
    };
    const status = engineFor(ledger, reader).status();
    assert.deepEqual(sizes, [12]);

    const whole = engineFor(ledger).status();
    assert.deepEqual(status, whole);
    for (const account of status.accounts) {
      for (const window of ["month", "day"] as const) {
        assert.ok(account.costGaps[window]?.unknown, `${account.id} ${window}`);
        assert.ok(account.costGaps[window]?.partial, `${account.id} ${window}`);
      }
    }
  });
});

test("each check sees calls written since, by this ledger or another on the same file", () => {
  withLedger((ledger, reader, file) => {
    const engine = engineFor(ledger, reader);
    const unknown = () => engine.status().accounts[0]?.costGaps.month?.unknown;
    assert.equal(unknown(), 0);
    ledger.record(call());
    // The same in every field, so nothing tells the two apart.
    ledger.record(call());
    assert.equal(unknown(), 2);
    const other = new UsageLedger(file);
    other.record(call());
    // Written last with an earlier time, as when the clock is set back.
    other.record(call({ ts: MONTH }));
    other.record(call({ ts: MONTH - 1 }));
    other.close();
    assert.equal(unknown(), 4);
  });
});

test("a new month starts with none of the last one's gaps", () => {
  withLedger((ledger, reader) => {
    let now = NOW;
    const engine = engineFor(ledger, reader, () => now);
    ledger.record(call());
    assert.equal(engine.status().accounts[0]?.costGaps.month?.unknown, 1);
    now = Date.UTC(2026, 11, 1);
    assert.equal(engine.status().accounts[0]?.costGaps.month?.unknown, 0);
    ledger.record(call({ ts: now }));
    assert.equal(engine.status().accounts[0]?.costGaps.month?.unknown, 1);
  });
});
