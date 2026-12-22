import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Keeps which accounts' plans were used up when last read, so a restart while their provider
 * can't be read doesn't make them look unused. The file holds each account's id with when its
 * plan has quota again, or null when the provider gave no reset time.
 */
export class UsedUpPlans {
  readonly file: string;
  /** The file's text as last read or saved, so an unchanged state isn't written again. */
  private saved = "{}";
  private failing = false;

  constructor(file: string) {
    this.file = file;
  }

  /** When each saved plan has quota again, Infinity when unknown. A damaged file counts as none. */
  load(): Map<string, number> {
    const plans = new Map<string, number>();
    let raw: unknown;
    try {
      this.saved = readFileSync(this.file, "utf8");
      raw = JSON.parse(this.saved);
    } catch {
      return plans;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return plans;
    for (const [id, backAt] of Object.entries(raw)) {
      if (backAt === null) plans.set(id, Infinity);
      else if (typeof backAt === "number") plans.set(id, backAt);
    }
    return plans;
  }

  /** Saves the plans if they changed. A failure is logged once, and the next call tries again. */
  save(plans: Map<string, number>): void {
    // JSON has no Infinity: it is written as null.
    const text = JSON.stringify(Object.fromEntries(plans));
    if (text === this.saved) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temp, text);
      renameSync(temp, this.file);
      this.saved = text;
      this.failing = false;
    } catch (error) {
      if (!this.failing) console.error("Could not save which plans are used up:", error);
      this.failing = true;
    }
  }
}
