import { spawn } from "node:child_process";
import path from "node:path";
import { withoutSecrets } from "model-backends";

/**
 * A Windows job object that holds one process and everything it starts, whatever becomes of the
 * processes in between. `taskkill /T` finds a tree by parent pid, so it misses a process whose
 * parent has already exited; a job doesn't, because a process joins its parent's job when it
 * starts and stays in it.
 *
 * Node has no job API, so a small PowerShell program makes the job and holds it. It is asked
 * questions one line at a time on its stdin and answers on its stdout. The job ends everything in
 * it when its last handle closes, so the processes also end if that program does, for whatever
 * reason, including this server ending.
 */
export interface Job {
  /** True once the process is in the job, false if it couldn't be put there. */
  readonly ready: Promise<boolean>;
  /** Ends every process in the job. False when there is no job to do it with. */
  end(): Promise<boolean>;
  /** Whether any process in the job still runs, or null when there is no job to ask. */
  running(): Promise<boolean | null>;
  /** Lets the job go, which ends anything still in it. */
  close(): void;
}

/** How long the job may take to be made before the check goes on without one. */
const READY_TIMEOUT_MS = 60_000;

// C#, since only the Windows API makes a job, and PowerShell reaches that through Add-Type. Run
// answers "ready" once the process is in the job, then "ended" to "end" and the number of
// processes still running in the job to "count".
const PROGRAM = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class SwitchboardJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public BasicLimits Basic;
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
  }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits info, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, uint size, IntPtr written);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  const int ExtendedLimitInformation = 9;
  const int BasicAccountingInformation = 1;
  const uint KillOnJobClose = 0x2000;
  const uint SetQuotaAndTerminate = 0x0101;

  public static void Run(uint pid) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    ExtendedLimits limits = new ExtendedLimits();
    limits.Basic.LimitFlags = KillOnJobClose;
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(limits))) {
      throw new Win32Exception();
    }
    IntPtr process = OpenProcess(SetQuotaAndTerminate, false, pid);
    if (process == IntPtr.Zero) throw new Win32Exception();
    bool joined = AssignProcessToJobObject(job, process);
    int error = Marshal.GetLastWin32Error();
    CloseHandle(process);
    if (!joined) throw new Win32Exception(error);
    Console.Out.WriteLine("ready");
    Console.Out.Flush();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      if (line == "end") {
        TerminateJobObject(job, 1);
        Console.Out.WriteLine("ended");
      } else if (line == "count") {
        Accounting info;
        QueryInformationJobObject(job, BasicAccountingInformation, out info, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero);
        Console.Out.WriteLine(info.ActiveProcesses);
      }
      Console.Out.Flush();
    }
    // The job's handle closes as this program ends, and that ends whatever is left in it.
  }
}
`;

function script(pid: number): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `Add-Type -TypeDefinition @'\n${PROGRAM}\n'@`,
    `[SwitchboardJob]::Run(${pid})`,
  ].join("\n");
}

/**
 * Puts the process `pid` in a job of its own. It must not have started anything yet: what it
 * started before joining isn't in the job.
 */
export function holdInJob(pid: number, env: Record<string, string | undefined>): Job {
  const root = env.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
  const powershell = path.win32.join(
    root,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const keeper = spawn(
    powershell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script(pid), "utf16le").toString("base64"),
    ],
    { env: withoutSecrets(env), windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
  );
  // Answers come back in the order the questions went, one line each.
  const waiting: ((answer: string | null) => void)[] = [];
  let gone = false;
  let markReady: (ready: boolean) => void = () => {};
  const ready = new Promise<boolean>((resolve) => (markReady = resolve));
  const timer = setTimeout(() => {
    markReady(false);
    keeper.kill();
  }, READY_TIMEOUT_MS);
  let buffered = "";
  let started = false;
  keeper.stdout.setEncoding("utf8");
  keeper.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    let newline: number;
    while ((newline = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (!started) {
        started = line === "ready";
        clearTimeout(timer);
        markReady(started);
      } else {
        waiting.shift()?.(line);
      }
    }
  });
  const stop = () => {
    gone = true;
    clearTimeout(timer);
    markReady(false);
    for (const answer of waiting.splice(0)) answer(null);
  };
  keeper.on("error", stop);
  keeper.on("close", stop);
  // A closed pipe to a program that has ended says no more than its exit does.
  keeper.stdin.on("error", () => {});

  const ask = async (question: string): Promise<string | null> => {
    if (!(await ready) || gone) return null;
    return new Promise((resolve) => {
      waiting.push(resolve);
      keeper.stdin.write(`${question}\n`);
    });
  };
  return {
    ready,
    end: async () => (await ask("end")) === "ended",
    running: async () => {
      const count = await ask("count");
      return count === null ? null : Number(count) > 0;
    },
    close: () => {
      clearTimeout(timer);
      keeper.stdin.end();
    },
  };
}
