import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { renameOnceFreeAsync } from "./rename.ts";
import { installPaths, nodeName, readCurrent, writeCurrent } from "./supervisor.ts";

/**
 * Updates an installed copy from this repo's GitHub releases, without git: downloads the newest
 * release for this computer, checks it, waits until nothing is running, and ends the dashboard so
 * the supervisor starts the new version. The supervisor goes back if that one doesn't work.
 */

const RELEASES = "https://github.com/grffn9/model-switchboard/releases/download/";
const LATEST = "https://api.github.com/repos/grffn9/model-switchboard/releases/latest";
const FIRST_CHECK_MS = 60_000;
const CHECK_MS = 6 * 60 * 60_000;
const IDLE_POLL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
/** Far above a real one, which is about 50 MB. */
const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
const VERSION = /^\d+\.\d+\.\d+$/;
/** The folder everything is in, inside the archive. */
export const ARCHIVE_FOLDER = "model-switchboard";

export function archiveName(platform: string = process.platform, arch: string = process.arch) {
  return `model-switchboard-${platform}-${arch}.tar.gz`;
}

/** Whether version `a` is newer than `b`. Both are plain x.y.z. */
export function isNewer(a: string, b: string): boolean {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number));
  for (let index = 0; index < 3; index += 1) {
    const difference = (left?.[index] ?? 0) - (right?.[index] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

const OFF = new Set(["false", "0", "no", "off"]);

/** Updates are on unless SWITCHBOARD_UPDATES turns them off. */
export function updatesOn(env: Record<string, string | undefined>): boolean {
  return !OFF.has(env.SWITCHBOARD_UPDATES?.trim().toLowerCase() ?? "");
}

interface Release {
  version: string;
  url: string;
  sha256: string;
}

/** The release's archive for this computer, or why there is none to use. */
export function parseRelease(data: unknown, asset: string): Release {
  const release = data as { tag_name?: unknown; assets?: unknown } | null;
  const version = String(release?.tag_name ?? "").replace(/^v/, "");
  if (!VERSION.test(version)) throw new Error("the latest release has no x.y.z version");
  const assets = Array.isArray(release?.assets)
    ? (release.assets as Record<string, unknown>[])
    : [];
  const found = assets.find((entry) => entry?.name === asset);
  if (!found) throw new Error(`release ${version} has no ${asset}`);
  const url = String(found.browser_download_url);
  if (!url.startsWith(RELEASES)) throw new Error(`release ${version} points somewhere else`);
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(String(found.digest))?.[1];
  if (!sha256) throw new Error(`release ${version} gives no SHA-256 for ${asset}`);
  return { version, url, sha256 };
}

/**
 * Unpacks an archive beside itself, with the system's tar, which Windows 10 and later, macOS and
 * Linux all have. It runs in that folder and gets only the archive's name: tar on Windows can't
 * open a path with characters outside the system's code page, such as a user name can have.
 */
function untar(archive: string): Promise<void> {
  // By its full path on Windows, where Git's tar may come first and can't read C:\ paths.
  const tar =
    process.platform === "win32"
      ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
  return new Promise((resolve, reject) => {
    const options = { cwd: path.dirname(archive), windowsHide: true };
    execFile(tar, ["-xzf", path.basename(archive)], options, (error) =>
      error ? reject(new Error(`couldn't unpack the download: ${error.message}`)) : resolve(),
    );
  });
}

export interface UpdaterDeps {
  root: string;
  /** Whether nothing would be cut short by a restart. */
  idle: () => boolean;
  /** Ends the dashboard so the supervisor starts the version now in place. */
  restart: () => void;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  idlePollMs?: number;
}

export class Updater {
  private readonly deps: UpdaterDeps;
  private readonly paths: ReturnType<typeof installPaths>;
  private readonly controller = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private checking = false;

  constructor(deps: UpdaterDeps) {
    this.deps = deps;
    this.paths = installPaths(deps.root);
  }

  /** Checks a minute from now, then every six hours. */
  start(): void {
    this.prune();
    const next = (ms: number) => {
      this.timer = setTimeout(() => {
        void this.check().finally(() => {
          if (!this.controller.signal.aborted) next(CHECK_MS);
        });
      }, ms);
      this.timer.unref();
    };
    next(FIRST_CHECK_MS);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.controller.abort();
  }

  /** Moves to the newest release if there is one. Says in the log why it couldn't; never throws. */
  async check(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      await this.update();
    } catch (error) {
      if (this.controller.signal.aborted) return;
      const reason = error instanceof Error ? error.message : String(error);
      this.log(`Couldn't update: ${reason}. Trying again later.`);
    } finally {
      this.checking = false;
    }
  }

  private log(line: string): void {
    (this.deps.log ?? console.log)(line);
  }

  private async update(): Promise<void> {
    const { fetch: fetchFn = fetch } = this.deps;
    const { signal } = this.controller;
    const response = await fetchFn(LATEST, {
      headers: { accept: "application/vnd.github+json", "user-agent": "model-switchboard" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    // Nothing is published yet.
    if (response.status === 404) return;
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    const release = parseRelease(await response.json(), archiveName());
    const current = readCurrent(this.paths.current);
    if (!current) throw new Error(`${this.paths.current} is missing or damaged`);
    if (!isNewer(release.version, current.version) || release.version === current.failed) return;

    const folder = path.join(this.paths.versions, release.version);
    if (!existsSync(folder)) await this.download(release, folder);
    if (!this.deps.idle()) this.log(`Version ${release.version} goes in once nothing is running.`);
    while (!this.deps.idle()) {
      await new Promise((resolve) => setTimeout(resolve, this.deps.idlePollMs ?? IDLE_POLL_MS));
      if (signal.aborted) return;
    }
    // Nothing may be awaited from here on, or a run could start and be cut short.
    // Read again, since the version running may have passed its trial meanwhile.
    const now = readCurrent(this.paths.current) ?? current;
    writeCurrent(this.paths.current, {
      version: release.version,
      // One still on trial hasn't shown that it can be gone back to.
      previous: (now.pending && now.previous) || now.version,
      pending: true,
      failed: now.failed,
    });
    this.log(`Updating from ${current.version} to ${release.version}.`);
    this.deps.restart();
  }

  /** Downloads a release and puts it at `folder`, whole and checked, or not at all. */
  private async download(release: Release, folder: string): Promise<void> {
    const { fetch: fetchFn = fetch } = this.deps;
    rmSync(this.paths.downloads, { recursive: true, force: true });
    mkdirSync(this.paths.downloads, { recursive: true });
    const archive = path.join(this.paths.downloads, archiveName());
    try {
      const response = await fetchFn(release.url, {
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
      });
      if (!response.ok || !response.body)
        throw new Error(`the download answered ${response.status}`);
      const hash = createHash("sha256");
      let size = 0;
      await pipeline(
        Readable.fromWeb(response.body as ReadableStream),
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            size += chunk.length;
            hash.update(chunk);
            done(size > MAX_DOWNLOAD_BYTES ? new Error("the download is too large") : null, chunk);
          },
        }),
        createWriteStream(archive),
      );
      if (hash.digest("hex") !== release.sha256) {
        throw new Error(`version ${release.version} didn't match its SHA-256`);
      }
      await untar(archive);
      const unpacked = path.join(this.paths.downloads, ARCHIVE_FOLDER);
      const { version } = JSON.parse(readFileSync(path.join(unpacked, "package.json"), "utf8")) as {
        version?: unknown;
      };
      if (version !== release.version || !existsSync(path.join(unpacked, nodeName()))) {
        throw new Error(`the download isn't version ${release.version}`);
      }
      mkdirSync(this.paths.versions, { recursive: true });
      await renameOnceFreeAsync(unpacked, folder, this.controller.signal);
    } finally {
      try {
        rmSync(this.paths.downloads, { recursive: true, force: true });
      } catch {
        // Locked as well. The next download removes it, and an error above says more.
      }
    }
  }

  /** Removes versions that are neither running nor the one to go back to, and a replaced Node. */
  private prune(): void {
    const current = readCurrent(this.paths.current);
    if (!current) return;
    const keep = new Set([current.version, current.previous]);
    for (const name of readdirSync(this.paths.versions)) {
      if (keep.has(name)) continue;
      let folder = path.join(this.paths.versions, name);
      try {
        // Renamed first, so a version that can only be removed in part isn't taken for a whole one.
        if (VERSION.test(name)) {
          renameSync(folder, `${folder}.old`);
          folder += ".old";
        }
        rmSync(folder, { recursive: true, force: true });
      } catch {
        // Still in use, as Windows does with a program that just ended. The next start tries again.
      }
    }
    try {
      rmSync(`${this.paths.node}.old`, { force: true });
    } catch {
      // The same.
    }
  }
}
