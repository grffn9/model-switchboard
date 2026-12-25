import {
  constants,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

type Fields = Record<string, unknown>;

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether each of `names` is of the type `type` in `value`. */
export function hasAll(value: Fields, type: "string" | "number", names: string[]): boolean {
  return names.every((name) => typeof value[name] === type);
}

/** Whether a list holds only what `check` accepts. */
export function isListOf(value: unknown, check: (entry: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(check);
}

/** A state file's contents: null when there is no file, "damaged" when there are none to use. */
export type StateRead = Fields | null | "damaged";

/** What the dashboard says about a damaged state file. Never anything from inside it. */
export interface StateDamage {
  /** How many list entries were left out, or "all" when none of the list could be used. */
  lost: number | "all";
  /** Whether the original is still in place, to be kept by the next write. */
  unkept: boolean;
  /** Where the original was kept, or null when it hasn't been or was moved away by hand. */
  kept: string | null;
}

/**
 * A JSON file of state that is nowhere else. Whatever couldn't be used of it when it was read is
 * never lost: the first write after that copies the file, permissions and all, to a name beside
 * it, and nothing is written while that can't be done. Until then the file stays as it is, so a
 * restart finds the same problem again. No log line quotes the file.
 */
export class StateFile {
  private readonly file: string;
  /** Whether the file on disk holds something that couldn't be used, not kept elsewhere yet. */
  private unkept = false;
  /** Whether anything was wrong with the file when it was read. */
  private found = false;
  private lost: StateDamage["lost"] = 0;
  /** Where this run kept the original. */
  private kept: string | null = null;

  constructor(file: string) {
    this.file = file;
  }

  read(): StateRead {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      this.damaged(
        `can't be read (${error instanceof Error ? error.message : String(error)})`,
        "all",
      );
      return "damaged";
    }
    try {
      const data: unknown = JSON.parse(text);
      if (isRecord(data)) return data;
    } catch {
      // The parse error quotes the file, so it isn't logged.
    }
    this.damaged("isn't valid saved state", "all");
    return "damaged";
  }

  /** What was wrong with the file when it was read, until a restart. Null when nothing was. */
  get damage(): StateDamage | null {
    const { lost, unkept, kept } = this;
    return this.found ? { lost, unkept, kept } : null;
  }

  /**
   * Logs what is wrong with the file, and has the next write keep the original. `lost` is how many
   * list entries that leaves out.
   */
  damaged(problem: string, lost: StateDamage["lost"] = 0): void {
    this.found = true;
    this.unkept = true;
    this.lost = lost === "all" || this.lost === "all" ? "all" : this.lost + lost;
    console.error(`${this.file} ${problem}. The original is kept when anything is next saved`);
  }

  /** The entries of a list in the file that `check` accepts. The others are logged by place. */
  entries<T>(list: unknown[], what: string, check: (entry: unknown) => entry is T): T[] {
    return list.filter((entry, index): entry is T => {
      if (check(entry)) return true;
      this.damaged(`has a damaged entry, ${what} ${index + 1} of ${list.length}, left out`, 1);
      return false;
    });
  }

  write(data: object): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    if (this.unkept) this.keep();
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, JSON.stringify(data));
    renameSync(temporary, this.file);
  }

  /**
   * Copies the file rather than renaming it, so a crash before the write that follows can't leave
   * no file, which would count as nothing saved.
   */
  private keep(): void {
    const base = `${this.file}.damaged-${Date.now()}`;
    for (let count = 1; ; count++) {
      const kept = count === 1 ? base : `${base}-${count}`;
      try {
        copyFileSync(this.file, kept, constants.COPYFILE_EXCL);
        this.kept = kept;
        console.error(`${this.file} was damaged. The original is kept as ${kept}`);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === "EEXIST") continue;
        // Moved away by hand since it was read.
        if (code !== "ENOENT") throw error;
      }
      this.unkept = false;
      return;
    }
  }
}
