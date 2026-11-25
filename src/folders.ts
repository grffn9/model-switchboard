import { readdirSync, statSync } from "node:fs";
import path from "node:path";

export interface FolderEntry {
  path: string;
  name: string;
}

/** Folders that are never a place to work: tool caches and dependency installs. */
const SKIPPED = new Set(["node_modules"]);

/** A folder's last part, or the whole path for a drive or file system root. */
export function folderName(folder: string): string {
  return path.basename(folder) || folder;
}

/** The first candidate that is a full path to a folder that exists, if any. */
export function firstExistingFolder(candidates: unknown[]): string | undefined {
  return candidates.find(
    (candidate): candidate is string =>
      typeof candidate === "string" &&
      path.isAbsolute(candidate) &&
      (statSync(candidate, { throwIfNoEntry: false })?.isDirectory() ?? false),
  );
}

/**
 * The folders directly inside each root, offered when picking a folder for a session. Hidden
 * folders are skipped, and a root that is missing is left out rather than reported.
 */
export function listFolders(roots: string[]): FolderEntry[] {
  const seen = new Set<string>();
  const folders: FolderEntry[] = [];
  for (const root of roots) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    const names = entries
      .filter(
        (entry) => entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED.has(entry.name),
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    for (const name of names) {
      const folder = path.join(root, name);
      if (seen.has(folder)) continue;
      seen.add(folder);
      folders.push({ path: folder, name });
    }
  }
  return folders;
}
