import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EFFORTS } from "model-backends";
import type { CallEffort, Effort } from "model-backends";
import { usageDbPath } from "./config.ts";
import { TOKENS } from "./effort.ts";
import { restoreFirstVariable } from "./env-file.ts";

/**
 * Compares what calls wrote and how long they took at each effort level, to check the fixed
 * weights in effort.ts against real use. It only reads the usage database, and uses only token
 * counts a provider reported. Run it with `npm run efforts`.
 */

interface Call {
  backend: string;
  task: string;
  stage: string | null;
  status: string;
  outputTokens: number;
  latencyMs: number;
  estimated: number;
  effort: CallEffort | null;
}

export interface LevelUse {
  effort: Effort | "default";
  calls: number;
  /** Medians over the calls. */
  outputTokens: number;
  latencyMs: number;
  /** Output tokens next to the group's medium calls; null without any, and for "default". */
  ratio: number | null;
}

/** One model, through one account, on one kind of work: levels are only compared inside it. */
export interface Group {
  backend: string;
  work: string;
  levels: LevelUse[];
}

/** One weight from effort.ts beside what the groups measured. */
export interface WeightCheck {
  effort: Effort;
  weight: number;
  /** The median of the groups' ratios. */
  measured: number;
  groups: number;
  calls: number;
  mediumCalls: number;
}

export interface EffortReport {
  total: number;
  /** Calls left out, each counted under the first reason that fits. */
  left: { notRecorded: number; unfinished: number; unreported: number; noSetting: number };
  groups: Group[];
  weights: WeightCheck[];
}

/** Every call in a usage database, which is opened read-only and never created or upgraded. */
export function readCalls(file: string): Call[] {
  if (!existsSync(file)) throw new Error(`No usage database at ${file}`);
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
  try {
    const columns = (db.prepare("PRAGMA table_info(calls)").all() as { name: string }[]).map(
      (column) => column.name,
    );
    if (!columns.length) throw new Error(`${file} is not a usage database`);
    // The dashboard adds newer columns when it opens the file; until then they read as unset.
    const optional = (name: string) => (columns.includes(name) ? name : `NULL AS ${name}`);
    return db
      .prepare(
        `SELECT backend, task, ${optional("stage")}, status, output_tokens AS outputTokens,
                latency_ms AS latencyMs, estimated, ${optional("effort")}
         FROM calls`,
      )
      .all() as unknown as Call[];
  } finally {
    db.close();
  }
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  const upper = sorted[middle] as number;
  return sorted.length % 2 ? upper : ((sorted[middle - 1] as number) + upper) / 2;
}

const groupBy = <T>(items: T[], key: (item: T) => string) =>
  [...Map.groupBy(items, key)].sort(([a], [b]) => (a < b ? -1 : 1));

export function effortReport(calls: Call[]): EffortReport {
  const left = { notRecorded: 0, unfinished: 0, unreported: 0, noSetting: 0 };
  const usable = calls.filter((call) => {
    if (call.effort === null) left.notRecorded += 1;
    else if (call.status !== "ok") left.unfinished += 1;
    else if (call.estimated || !call.outputTokens) left.unreported += 1;
    else if (call.effort === "no-setting") left.noSetting += 1;
    else return true;
    return false;
  });

  // A build's fix rounds are numbered, but they are all the same kind of work.
  const workOf = ({ task, stage }: Call) =>
    stage ? `${task} (${stage.replace(/ \d+$/, "")})` : task;
  const groups = groupBy(usable, (call) => `${call.backend}\n${workOf(call)}`).map(
    ([, members]): Group => {
      const at = (effort: CallEffort) => members.filter((call) => call.effort === effort);
      const output = (some: Call[]) => median(some.map((call) => call.outputTokens));
      const medium = at("medium");
      const levels = [...EFFORTS, "default" as const].flatMap((effort): LevelUse[] => {
        const some = at(effort);
        if (!some.length) return [];
        const outputTokens = output(some);
        return [
          {
            effort,
            calls: some.length,
            outputTokens,
            latencyMs: median(some.map((call) => call.latencyMs)),
            ratio: effort === "default" || !medium.length ? null : outputTokens / output(medium),
          },
        ];
      });
      const first = members[0] as Call;
      return { backend: first.backend, work: workOf(first), levels };
    },
  );

  const weights = EFFORTS.filter((effort) => effort !== "medium").flatMap(
    (effort): WeightCheck[] => {
      const compared = groups.flatMap((group) => {
        const level = group.levels.find((each) => each.effort === effort);
        const medium = group.levels.find((each) => each.effort === "medium");
        return level?.ratio != null && medium
          ? [{ ratio: level.ratio, calls: level.calls, mediumCalls: medium.calls }]
          : [];
      });
      if (!compared.length) return [];
      const sum = (key: "calls" | "mediumCalls") =>
        compared.reduce((total, each) => total + each[key], 0);
      return [
        {
          effort,
          weight: TOKENS[effort],
          measured: median(compared.map((each) => each.ratio)),
          groups: compared.length,
          calls: sum("calls"),
          mediumCalls: sum("mediumCalls"),
        },
      ];
    },
  );
  return { total: calls.length, left, groups, weights };
}

const count = (value: number) => Math.round(value).toLocaleString("en-US");

/** Lines up columns: the first to the left, the numbers after it to the right. */
function table(rows: string[][]): string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows.map(
    (row) =>
      `  ${row
        .map((cell, column) =>
          column ? cell.padStart(widths[column] ?? 0) : cell.padEnd(widths[column] ?? 0),
        )
        .join("  ")}`,
  );
}

export function formatReport({ total, left, groups, weights }: EffortReport): string {
  const out = left.notRecorded + left.unfinished + left.unreported + left.noSetting;
  const lines = [
    `${count(total)} calls recorded, ${count(total - out)} compared. Left out:`,
    `  ${count(left.notRecorded)} with no effort recorded`,
    `  ${count(left.unfinished)} that failed or were cut short`,
    `  ${count(left.unreported)} whose provider reported no output tokens`,
    `  ${count(left.noSetting)} on models with no effort setting`,
    "",
  ];
  if (!groups.length) return [...lines, "No calls to compare yet."].join("\n");

  lines.push("Medians per level, for each model and kind of work:");
  for (const group of groups) {
    lines.push(
      "",
      `${group.backend}, ${group.work}`,
      ...table([
        ["Effort", "Calls", "Output tokens", "Next to medium", "Latency"],
        ...group.levels.map((level) => [
          level.effort,
          count(level.calls),
          count(level.outputTokens),
          level.ratio?.toFixed(2) ?? "-",
          `${(level.latencyMs / 1000).toFixed(1)} s`,
        ]),
      ]),
    );
  }
  lines.push(
    "",
    "The weights routing uses (TOKENS in src/effort.ts) beside what was measured:",
    "",
  );
  if (weights.length) {
    lines.push(
      ...table([
        ["Effort", "Weight", "Measured", "Groups", "Calls", "Medium calls"],
        ...weights.map((each) => [
          each.effort,
          String(each.weight),
          each.measured.toFixed(2),
          count(each.groups),
          count(each.calls),
          count(each.mediumCalls),
        ]),
      ]),
    );
  } else {
    lines.push("  No model has calls at medium and at another level on the same kind of work yet.");
  }
  lines.push(
    "",
    "Harder prompts get higher effort, so part of a difference can be the prompts, not the level.",
  );
  return lines.join("\n");
}

if (import.meta.main) {
  restoreFirstVariable();
  const given = process.argv[2];
  try {
    const file = given ? path.resolve(given) : usageDbPath();
    console.log(formatReport(effortReport(readCalls(file))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
