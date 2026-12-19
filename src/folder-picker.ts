import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { hasScreen, launcherEnv } from "./open-browser.ts";

type Env = Record<string, string | undefined>;

const TITLE = "Choose a folder to work in";
const NO_SCREEN = "There is no screen here to show a folder picker on. Enter the path instead.";

/** Why no folder came back. `unavailable` means this machine has no picker to show. */
export class FolderPickerError extends Error {
  readonly unavailable: boolean;

  constructor(message: string, unavailable = false) {
    super(message);
    this.unavailable = unavailable;
  }
}

export interface PickFolderOptions {
  /** The folder the picker opens in. */
  start?: string;
  /** Aborting closes the picker. */
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  env?: Env;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

interface Picker {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** True when the system doesn't come with it, so it may not be installed. */
  optional?: boolean;
  /** True when the exit means the user closed the picker without choosing. */
  cancelled(code: number | null, stderr: string): boolean;
  /** The folder from what the picker printed. */
  clean(stdout: string): string;
}

/**
 * Shows the native folder picker on this machine. The server is loopback-only, so this is the
 * screen the dashboard is on. Resolves to the folder chosen, or null when the user cancels.
 */
export async function pickFolder(options: PickFolderOptions = {}): Promise<string | null> {
  const {
    start,
    signal,
    platform = process.platform,
    env = process.env,
    spawn = nodeSpawn,
  } = options;
  if (!canPickFolder(platform, env)) {
    throw new FolderPickerError(NO_SCREEN, true);
  }
  const { pickers, missing } = pickersFor(platform, env, start);
  for (const picker of pickers) {
    const folder = await run(picker, env, spawn, signal);
    if (folder !== MISSING) return folder;
  }
  throw new FolderPickerError(missing, true);
}

/** True when there is a screen here to show a folder picker on. */
export function canPickFolder(platform: NodeJS.Platform, env: Env): boolean {
  return hasScreen(platform, env);
}

function pickersFor(
  platform: NodeJS.Platform,
  env: Env,
  start: string | undefined,
): { pickers: Picker[]; missing: string } {
  const plain = (stdout: string) => stdout;
  if (platform === "win32") {
    return {
      pickers: [
        {
          command: "powershell",
          args: [
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-EncodedCommand",
            Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64"),
          ],
          // The start folder goes in as data, so no path can be read as code.
          env: start ? { SWITCHBOARD_PICKER_START: start } : {},
          // Cancelling exits cleanly with nothing printed.
          cancelled: () => false,
          clean: plain,
        },
      ],
      missing: "Could not find PowerShell to show a folder picker. Enter the path instead.",
    };
  }
  if (platform === "darwin") {
    return {
      pickers: [
        {
          command: "osascript",
          // Arguments after the script reach its run handler as data.
          args: [...MAC_SCRIPT.flatMap((line) => ["-e", line]), ...(start ? [start] : [])],
          cancelled: (code, stderr) => code === 1 && stderr.includes("(-128)"),
          // POSIX paths of folders end in a slash.
          clean: (stdout) => stdout.replace(/\/+$/, "") || "/",
        },
      ],
      missing: "Could not find osascript to show a folder picker. Enter the path instead.",
    };
  }
  const zenity: Picker = {
    command: "zenity",
    args: [
      "--file-selection",
      "--directory",
      `--title=${TITLE}`,
      ...(start ? [`--filename=${start.endsWith("/") ? start : `${start}/`}`] : []),
    ],
    optional: true,
    cancelled: (code) => code === 1,
    clean: plain,
  };
  const kdialog: Picker = {
    command: "kdialog",
    args: ["--title", TITLE, "--getexistingdirectory", ...(start ? [start] : [])],
    optional: true,
    cancelled: (code) => code === 1,
    clean: plain,
  };
  const kde = /kde/i.test(env.XDG_CURRENT_DESKTOP ?? "");
  return {
    pickers: kde ? [kdialog, zenity] : [zenity, kdialog],
    missing: "No folder picker found. Install zenity or kdialog, or enter the path.",
  };
}

const MISSING = Symbol("missing");

function run(
  picker: Picker,
  env: Env,
  spawn: NonNullable<PickFolderOptions["spawn"]>,
  signal: AbortSignal | undefined,
): Promise<string | null | typeof MISSING> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve(null);
    let child: ChildProcess;
    try {
      child = spawn(picker.command, picker.args, {
        env: { ...launcherEnv(env), ...picker.env },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return reject(new FolderPickerError(`The folder picker could not start: ${reason}`));
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const close = () => child.kill();
    signal?.addEventListener("abort", close, { once: true });

    let settled = false;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", close);
      done();
    };
    child.on("error", (error: NodeJS.ErrnoException) =>
      settle(() =>
        // Linux answers EACCES for a missing program when a folder on PATH can't be searched.
        error.code === "ENOENT" || (picker.optional && error.code === "EACCES")
          ? resolve(MISSING)
          : reject(new FolderPickerError(`The folder picker could not start: ${error.message}`)),
      ),
    );
    child.on("close", (code: number | null) =>
      settle(() => {
        if (signal?.aborted) return resolve(null);
        let out = Buffer.concat(stdout)
          .toString("utf8")
          .replace(/\r?\n$/, "");
        // PowerShell can lead with a byte order mark.
        if (out.charCodeAt(0) === 0xfeff) out = out.slice(1);
        const err = Buffer.concat(stderr).toString("utf8");
        if (code === 0) return resolve(out ? picker.clean(out) : null);
        // GTK exits with 1 here, the same as for Cancel, and Qt is stopped by a signal.
        if (/(open|connect to) display/i.test(err)) {
          return reject(new FolderPickerError(NO_SCREEN, true));
        }
        if (picker.cancelled(code, err)) return resolve(null);
        const reason =
          err
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find(Boolean) ?? `${picker.command} ended with exit code ${code}`;
        reject(new FolderPickerError(`The folder picker failed: ${reason}`));
      }),
    );
  });
}

/**
 * The server runs in the background, so osascript brings itself forward through AppKit first.
 * Without that, or with `tell me to activate`, the browser keeps the keyboard and Escape never
 * reaches the dialog. AppKit needs no Automation permission, as activating another app would, and
 * if it fails the dialog still opens.
 */
const MAC_SCRIPT = [
  'use framework "AppKit"',
  "use scripting additions",
  "on run argv",
  "try",
  "current application's NSApplication's sharedApplication()'s activateIgnoringOtherApps:true",
  "end try",
  // With AppKit loaded, a start folder that isn't an alias is ignored. With none, or one that is
  // gone, the picker opens in its usual place.
  "try",
  "set start to (POSIX file (item 1 of argv)) as alias",
  "on error",
  `return POSIX path of (choose folder with prompt "${TITLE}")`,
  "end try",
  `return POSIX path of (choose folder with prompt "${TITLE}" default location start)`,
  "end run",
];

/**
 * Shows the Explorer-style folder picker (IFileOpenDialog with FOS_PICKFOLDERS). Prints the
 * folder, or nothing if the user cancels.
 */
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class SwitchboardFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialog {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint count, IntPtr filters);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem item);
    void SetFolder(IShellItem item);
    void GetFolder(out IShellItem item);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetResult(out IShellItem item);
  }

  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr context, [MarshalAs(UnmanagedType.LPStruct)] Guid handler, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IntPtr result);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  private static extern void SHCreateItemFromParsingName(string path, IntPtr context, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem item);

  [StructLayout(LayoutKind.Sequential)]
  private struct Rect { public int Left, Top, Right, Bottom; }

  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr CreateWindowEx(uint exStyle, string className, string name, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  [DllImport("user32.dll")] private static extern bool DestroyWindow(IntPtr window);

  private const uint PickFolders = 0x20, ForceFileSystem = 0x40, PathMustExist = 0x800;
  private const uint FileSystemPath = 0x80058000;
  private const int Cancelled = unchecked((int)0x800704C7);
  private const uint TopMost = 0x8, ToolWindow = 0x80, Popup = 0x80000000;

  public static string Pick(string title, string start) {
    // An unseen topmost window owns the dialog, so it opens in front of the browser, near the
    // middle of it: the dialog opens at its owner's corner and is about 960 by 540. Owning it
    // by the browser itself would disable the browser until the dialog closes.
    Rect area;
    if (!GetWindowRect(GetForegroundWindow(), out area)) area = new Rect();
    int x = Math.Max(area.Left, (area.Left + area.Right - 960) / 2);
    int y = Math.Max(area.Top, (area.Top + area.Bottom - 540) / 2);
    IntPtr owner = CreateWindowEx(TopMost | ToolWindow, "STATIC", "", Popup, x, y, 0, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    IFileDialog dialog = (IFileDialog)new FileOpenDialog();
    try {
      uint options;
      dialog.GetOptions(out options);
      dialog.SetOptions(options | PickFolders | ForceFileSystem | PathMustExist);
      dialog.SetTitle(title);
      if (!String.IsNullOrEmpty(start)) {
        try {
          IShellItem folder;
          SHCreateItemFromParsingName(start, IntPtr.Zero, typeof(IShellItem).GUID, out folder);
          dialog.SetFolder(folder);
        } catch (Exception) {
          // A start folder that is gone just opens the picker in its usual place.
        }
      }
      int result = dialog.Show(owner);
      if (result == Cancelled) return null;
      if (result != 0) Marshal.ThrowExceptionForHR(result);
      IShellItem chosen;
      dialog.GetResult(out chosen);
      string path;
      chosen.GetDisplayName(FileSystemPath, out path);
      return path;
    } finally {
      Marshal.ReleaseComObject(dialog);
      if (owner != IntPtr.Zero) DestroyWindow(owner);
    }
  }
}
'@
$folder = [SwitchboardFolderPicker]::Pick('${TITLE}', $env:SWITCHBOARD_PICKER_START)
if ($folder) { [Console]::Out.Write($folder) }
`;
