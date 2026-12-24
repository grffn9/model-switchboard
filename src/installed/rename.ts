import { renameSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";

/**
 * Renames that wait out a short lock. Windows refuses to rename a file, or a folder with a file in
 * it, that another program has open, as a virus scanner does for a moment with a new one.
 */

/** How long to wait for a file that something else has open. */
const LOCKED_MS = 2_000;
const LOCKED_RETRY_MS = 20;

/** Whether Windows refused a rename because a file is running or another program has it open. */
export function isLocked(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code ?? "");
}

/** Renames a file or folder, again while it's locked. Throws what still fails after LOCKED_MS. */
export function renameOnceFree(from: string, to: string): void {
  const since = performance.now();
  for (;;) {
    try {
      return renameSync(from, to);
    } catch (error) {
      if (!isLocked(error) || performance.now() - since > LOCKED_MS) throw error;
    }
    // Sleeps without giving way, since nothing else runs during an install.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCKED_RETRY_MS);
  }
}

/** The same for the dashboard, which keeps running during the wait. Ends early on `signal`. */
export async function renameOnceFreeAsync(
  from: string,
  to: string,
  signal: AbortSignal,
): Promise<void> {
  const since = performance.now();
  for (;;) {
    try {
      return renameSync(from, to);
    } catch (error) {
      if (!isLocked(error) || performance.now() - since > LOCKED_MS) throw error;
    }
    await pause(LOCKED_RETRY_MS, undefined, { signal });
  }
}
