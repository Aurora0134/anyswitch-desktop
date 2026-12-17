import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Assign the host itself before it launches the worker. Its non-inheritable
// handle is the only one keeping this job alive, even if a launcher exits
// before its children. No PID lookup, and no uncontained fallback.
const host = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ProbeJob {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong Reads, Writes, Others, ReadBytes, WrittenBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }
    [DllImport("kernel32.dll")]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    public static void Enter() {
        var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits))
            || !AssignProcessToJobObject(job, GetCurrentProcess()))
            throw new InvalidOperationException();
        // Keep the handle open until this short-lived host exits.
    }
}
'@
[ProbeJob]::Enter()
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.FileName = $env:ANYSWITCH_PROBE_NODE
$info.Arguments = '"' + $env:ANYSWITCH_PROBE_WORKER + '"'
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardInput = $true
$worker = [System.Diagnostics.Process]::Start($info)
$worker.StandardInput.WriteLine([Console]::ReadLine())
$worker.StandardInput.Close()
if (!$worker.WaitForExit(35000)) { exit 1 }
exit $worker.ExitCode
`;

// The static host receives only trusted paths in its environment. The command,
// arguments and filtered server environment travel exclusively over stdin.
export function runProbeJob(launch, signal) {
  const exe = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", host], {
      windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, ANYSWITCH_PROBE_NODE: process.execPath,
        ANYSWITCH_PROBE_WORKER: fileURLToPath(new URL("./probe-worker.mjs", import.meta.url)) },
    });
    const stop = () => child.kill();
    signal.addEventListener("abort", stop, { once: true });
    child.stdin.on("error", stop);
    child.on("error", stop);
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      if (code === 21) resolve();
      else reject(Object.assign(new Error("MCP probe"), { reason: code === 22 ? "invalid" : "start" }));
    });
    child.stdin.end(Buffer.from(JSON.stringify(launch)).toString("base64") + "\n");
  });
}
