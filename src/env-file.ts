import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";

type Env = Record<string, string | undefined>;

/** The byte order mark some Windows editors and PowerShell's `-Encoding utf8` start a file with. */
const BOM = "\uFEFF";
/** The name Node's --env-file gives the variable after a byte order mark. */
const MARKED = new RegExp(`^${BOM}\\s*(?:export\\s+)?([A-Za-z_][A-Za-z0-9_]*)$`);

/**
 * Node's --env-file keeps a byte order mark as part of the first variable's name, so nothing finds
 * it. This gives that variable its own name back, unless something else already sets it, and logs
 * the name, never the value. The marked name always goes: withoutSecrets doesn't know some of them,
 * such as a marked COPILOT_GITHUB_TOKEN, and would pass them to a CLI. Call it before anything
 * reads the environment.
 */
export function restoreFirstVariable(
  env: Env = process.env,
  log: (line: string) => void = console.error,
): void {
  for (const marked of Object.keys(env).filter((key) => key.startsWith(BOM))) {
    const name = MARKED.exec(marked)?.[1];
    const value = env[marked];
    delete env[marked];
    if (name === undefined || env[name] !== undefined) continue;
    env[name] = value;
    log(
      `.env starts with a byte order mark, which hid ${name} from Node. It's used anyway; save ` +
        "the file as UTF-8 without a BOM to stop this message.",
    );
  }
}

/** Characters that never need quoting in a .env value. */
const PLAIN = /^[\w.\-/:@+=,~%]*$/;

/**
 * Writes a value the way Node's --env-file reads it back exactly. Single quotes and backticks
 * are literal there, while double quotes turn \n into a newline, so Windows paths use those.
 */
export function formatEnvValue(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error("A value must be one line");
  if (PLAIN.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes("`")) return `\`${value}\``;
  throw new Error("A value cannot hold both a single quote and a backtick");
}

const lineFor = (name: string) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
const placeholderFor = (name: string) => new RegExp(`^\\s*#\\s*${name}\\s*=`);

/**
 * Throws when an edit would do more than set `name`. Lines are edited one by one, but a quoted
 * value can span lines, so a line that looks like a variable may be part of another one's value.
 * The reason names nothing from the file: what parses as a name can be a piece of a secret.
 */
function checkOnlySets(before: string, after: string, name: string, value: string): void {
  // The variable's own line can parse under a longer name, such as after a byte order mark.
  const own = (key: string) =>
    lineFor(name).test(`${key}=`) || placeholderFor(name).test(`${key}=`);
  const old = new Map(Object.entries(parseEnv(before)));
  const next = new Map(Object.entries(parseEnv(after)));
  const others = [...old.keys(), ...next.keys()].filter((key) => !own(key));
  if (next.get(name) === value && others.every((key) => old.get(key) === next.get(key))) return;
  throw new Error(
    `${name} wasn't saved, because the edit would change another value in .env or be lost in it. ` +
      "Look there for a missing closing quote, a value that spans lines, or an empty value with " +
      "a space after its =. Fix it by hand, then save again.",
  );
}

/**
 * Sets one variable in .env text, keeping every other line and comment. The first line for the
 * name is replaced (or its commented placeholder filled in) and later duplicates are dropped, so
 * the file says one thing. A new name goes at the end. Throws when that would change another
 * variable.
 */
export function setEnvLine(source: string, name: string, value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid variable name: ${name}`);
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const entry = `${name}=${formatEnvValue(value)}`;
  const lines = source.length ? source.split(/\r?\n/) : [];
  // A final newline leaves an empty last entry; it is put back when joining.
  let endsWithNewline = lines.at(-1) === "";
  if (endsWithNewline) lines.pop();

  const set = lineFor(name);
  let index = lines.findIndex((line) => set.test(line));
  if (index === -1) index = lines.findIndex((line) => placeholderFor(name).test(line));
  if (index === -1) {
    lines.push(entry);
    endsWithNewline = true;
  } else {
    lines[index] = entry;
    for (let later = lines.length - 1; later > index; later--) {
      if (set.test(lines[later] as string)) lines.splice(later, 1);
    }
  }
  const next = lines.join(eol) + (endsWithNewline ? eol : "");
  checkOnlySets(source, next, name, value);
  return next;
}

const trimmed = (value: string | undefined) => value?.trim() ?? "";
/** Windows ignores case in variable names. */
const shellKey = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);

/**
 * When the shell's value is used over the one in .env: already, or from the next restart, because
 * a value saved or cleared here applies until then.
 */
export type ShellWins = "now" | "restart";

/**
 * The local .env file that `npm start` loads. Setting a value writes it there and into the
 * running environment, so it applies without a restart.
 */
export class EnvFile {
  readonly file: string;
  private readonly env: Env;
  private readonly example?: string;
  /** The last read problem logged, so one that lasts isn't logged on every look. */
  private logged = "";
  /**
   * What the shell set, which .env can't override. Node doesn't say where a value came from, so
   * this is every variable that didn't match the file at startup; one set to the same value in
   * both places can't be told apart. Never shown or logged.
   */
  private readonly shell = new Map<string, string>();

  constructor(file: string, env: Env = process.env, example?: string) {
    this.file = file;
    this.env = env;
    this.example = example;
    const values = this.values();
    for (const [name, value] of Object.entries(env)) {
      if (value !== undefined && trimmed(value) !== trimmed(values[name])) {
        this.shell.set(shellKey(name), trimmed(value));
      }
    }
  }

  /**
   * The file's text without a byte order mark, so a save drops the mark too, or null when there is
   * no file. Any other problem is thrown.
   */
  private read(): string | null {
    try {
      const text = readFileSync(this.file, "utf8");
      return text.startsWith(BOM) ? text.slice(BOM.length) : text;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Couldn't read ${this.file}: ${reason}`, { cause: error });
    }
  }

  /**
   * Values in the file itself, as Node parses it. A file that can't be read is logged and gives
   * none, so setup still opens.
   */
  values(): Env {
    try {
      const source = this.read();
      this.logged = "";
      return source === null ? {} : { ...parseEnv(source) };
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      if (problem !== this.logged) console.error(problem);
      this.logged = problem;
      return {};
    }
  }

  /**
   * Where the value in use comes from: this file, the environment it was started in, or nowhere.
   * Pass `values` from one read to check many names against the same file.
   */
  source(name: string, values: Env = this.values()): "file" | "environment" | null {
    if (trimmed(values[name]) && this.shellWins(name, values) !== "now") return "file";
    return trimmed(this.env[name]) ? "environment" : null;
  }

  /**
   * Whether the shell's value is used instead of what this file says, or will be after a restart.
   * Null when it isn't, or when the file has nothing for it to replace.
   */
  shellWins(name: string, values: Env = this.values()): ShellWins | null {
    const shell = this.shell.get(shellKey(name));
    if (shell === undefined) return null;
    if (trimmed(this.env[name]) !== shell) return "restart";
    const saved = trimmed(values[name]);
    return saved && saved !== shell ? "now" : null;
  }

  /**
   * Saves a value, or clears it when empty. Leading and trailing spaces are dropped. Throws, with
   * nothing changed, when the file is there but can't be read, or when saving would change another
   * variable in it.
   */
  set(name: string, rawValue: string): void {
    const value = rawValue.trim();
    let source = this.read();
    if (source === null) {
      source = this.example && existsSync(this.example) ? readFileSync(this.example, "utf8") : "";
    }
    const next = setEnvLine(source, name, value);
    // Write beside the file and rename, so a crash never leaves half a .env behind.
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, next, { mode: 0o600 });
    renameSync(temp, this.file);
    if (value) this.env[name] = value;
    else delete this.env[name];
  }
}
