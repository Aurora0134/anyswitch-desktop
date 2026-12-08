import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import verification from './update-manifest.cjs';

const { INSTALLED_SETUP, assertDirectoryIdentity, assertLocalPath, atomicJson, compareVersions, digestInstaller, readSetupRecord, samePath,
  validateIdentity, validateInstallerSnapshot, validateReleaseRecord, validateRestartArgs, validateSetupRecord } = verification;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const APP_EXE = 'AnyswitchDesktop.exe';
const FAILED = '更新失败，请重新检查更新';
const RESTORED = '新面板未能启动，已恢复到更新前版本';
const RESTORED_NOT_RUNNING = '已恢复到更新前版本，但服务未能自动恢复。请从开始菜单启动 Anyswitch Desktop。';
const READY_MS = 60_000;
const APP_EXIT_MS = 30_000;
const HEALTH_MS = 35_000;
const DESKTOP_SANDBOX_ENV = new Set([
  'ANYSWITCH_DESKTOP_SANDBOX_ROOT', 'ANYSWITCH_DESKTOP_PANEL_PORT',
  'ANYSWITCH_DESKTOP_RELAY_PORT', 'ANYSWITCH_DESKTOP_TERMINAL_PORT',
]);

// Hold a no-write/no-delete handle while verifying and executing the same file.
// Directory handles keep the path bound while CreateProcess resolves it.
const INSTALL_COMMAND = String.raw`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class DesktopSetup {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfoData info);

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfoData {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime, LastAccessTime, LastWriteTime;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr security, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref JobLimits limits, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out Accounting info, int size, IntPtr sizeOut);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeFileHandle process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint code);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(SafeFileHandle process, uint code);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(SafeFileHandle thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string app, StringBuilder command, IntPtr processSecurity,
        IntPtr threadSecurity, bool inheritHandles, uint flags, IntPtr env, string cwd, ref Startup startup, out Spawned info);

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, Processes, ActiveProcesses, TerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Cols, Rows, Fill, Flags;
        public ushort Show, ReservedLength;
        public IntPtr ReservedBytes, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Spawned {
        public IntPtr Process, Thread;
        public uint Pid, Tid;
    }

    private static bool JobStopped(SafeFileHandle job, int timeout) {
        var elapsed = Stopwatch.StartNew();
        do {
            Accounting info;
            if (!QueryInformationJobObject(job, 1, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) return false;
            if (info.ActiveProcesses == 0) return true;
            System.Threading.Thread.Sleep(100);
        } while (elapsed.ElapsedMilliseconds < timeout);
        return false;
    }

    private static int RunInJob(string setup, string destination) {
        using (var job = CreateJobObject(IntPtr.Zero, null)) {
            var limits = new JobLimits { Flags = 0x2000 }; // Kill children if the verifier exits.
            if (job.IsInvalid || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JobLimits))))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            var startup = new Startup { Size = Marshal.SizeOf(typeof(Startup)) };
            var args = new StringBuilder("\"" + setup + "\" /S /currentuser /D=" + destination);
            Spawned child;
            const uint CreateSuspended = 4, NoWindow = 0x08000000;
            if (!CreateProcess(setup, args, IntPtr.Zero, IntPtr.Zero, false, CreateSuspended | NoWindow,
                IntPtr.Zero, destination, ref startup, out child)) throw new Win32Exception(Marshal.GetLastWin32Error());
            using (var process = new SafeFileHandle(child.Process, true))
            using (var thread = new SafeFileHandle(child.Thread, true)) {
                if (!AssignProcessToJobObject(job, process) || ResumeThread(thread) == UInt32.MaxValue) {
                    int error = Marshal.GetLastWin32Error();
                    TerminateProcess(process, 1);
                    throw new Win32Exception(error);
                }
                if (!JobStopped(job, 90000)) {
                    TerminateJobObject(job, 1);
                    return JobStopped(job, 15000) ? 42 : 43;
                }
                uint code;
                return GetExitCodeProcess(process, out code) && code == 0 ? 0 : 42;
            }
        }
    }

    private static SafeFileHandle OpenLocked(string path, bool directory, uint share = 1) {
        const uint OpenExisting = 3, OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;
        const uint ReadAttributes = 0x80, GenericRead = 0x80000000;
        SafeFileHandle handle = CreateFile(path, directory ? ReadAttributes : GenericRead, share, IntPtr.Zero,
            OpenExisting, OpenReparsePoint | (directory ? BackupSemantics : 0), IntPtr.Zero);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        FileInfoData info;
        if (!GetFileInformationByHandle(handle, out info) || (info.Attributes & 0x400) != 0 ||
            (((info.Attributes & 0x10) != 0) != directory)) {
            handle.Dispose();
            throw new IOException("Unexpected update path");
        }
        return handle;
    }

    private static void AssertDirectoryIdentity(SafeFileHandle handle, string expectedVolume, string expectedFileId) {
        FileInfoData info;
        if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        ulong fileId = ((ulong)info.IndexHigh << 32) | info.IndexLow;
        if (info.Volume.ToString(System.Globalization.CultureInfo.InvariantCulture) != expectedVolume ||
            fileId.ToString(System.Globalization.CultureInfo.InvariantCulture) != expectedFileId)
            throw new IOException("Desktop install directory instance changed");
    }

    private static void ReplaceFile(string temporary, string destination) {
        if (File.Exists(destination)) File.Replace(temporary, destination, null);
        else File.Move(temporary, destination);
    }

    private static void WriteStagedText(string path, string text) {
        using (var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
            byte[] bytes = new UTF8Encoding(false).GetBytes(text);
            output.Write(bytes, 0, bytes.Length);
            output.Flush(true);
        }
    }

    private static void PreparePreviousPair(FileStream input, string destination, string receipt,
        string journalPath, string journal) {
        string retained = Path.Combine(destination, "desktop-installed-setup.exe");
        string retainedTemp = retained + "." + Guid.NewGuid().ToString("N") + ".tmp";
        string receiptPath = Path.Combine(destination, "desktop-installed-setup.json");
        string receiptTemp = receiptPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        string journalTemp = journalPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            input.Position = 0;
            using (var output = new FileStream(retainedTemp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                input.CopyTo(output);
                output.Flush(true);
            }
            WriteStagedText(receiptTemp, receipt);
            Directory.CreateDirectory(Path.GetDirectoryName(journalPath));
            WriteStagedText(journalTemp, journal);
            ReplaceFile(journalTemp, journalPath);
            ReplaceFile(retainedTemp, retained);
            ReplaceFile(receiptTemp, receiptPath);
        } finally {
            try { File.Delete(retainedTemp); } catch { }
            try { File.Delete(receiptTemp); } catch { }
            try { File.Delete(journalTemp); } catch { }
        }
    }

    public static int Run(string setup, string destination, long expectedSize, string expectedHash,
        string expectedVolume, string expectedFileId, string pairReceipt, string journalPath, string journal) {
        var locks = new Stack<SafeFileHandle>();
        try {
            var paths = String.IsNullOrEmpty(pairReceipt) ? new[] { setup, destination } : new[] { setup, destination, journalPath };
            foreach (string path in paths) {
                var parents = new Stack<string>();
                for (var current = Directory.GetParent(path); current != null && current.Parent != null; current = current.Parent)
                    parents.Push(current.FullName);
                foreach (string parent in parents) locks.Push(OpenLocked(parent, true, 3));
            }
            using (var installDirectory = OpenLocked(destination, true, 3)) {
                AssertDirectoryIdentity(installDirectory, expectedVolume, expectedFileId);
                using (var stream = new FileStream(OpenLocked(setup, false), FileAccess.Read))
                using (var sha = SHA512.Create()) {
                    if (stream.Length != expectedSize || Convert.ToBase64String(sha.ComputeHash(stream)) != expectedHash)
                        throw new IOException("Desktop installer failed execution-time verification");
                    if (!String.IsNullOrEmpty(pairReceipt)) PreparePreviousPair(stream, destination, pairReceipt, journalPath, journal);
                    int result = RunInJob(setup, destination);
                    if (result == 0 && !String.IsNullOrEmpty(pairReceipt)) {
                        try {
                            if (File.ReadAllText(journalPath) == journal) File.Delete(journalPath);
                        } catch (IOException) { }
                        catch (UnauthorizedAccessException) { }
                    }
                    return result;
                }
            }
        } finally {
            foreach (SafeFileHandle handle in locks) handle.Dispose();
        }
    }
}
'@
  function Test-PathWithin([string]$Path, [string]$Parent) {
    return $Path.Equals($Parent, [StringComparison]::OrdinalIgnoreCase) -or
      $Path.StartsWith($Parent.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)
  }
  $root = $env:ANYSWITCH_UPDATE_DESTINATION
  if ($root -notmatch '^[a-z]:\\.+' -or $root -ine [IO.Path]::GetFullPath($root)) {
    throw 'Unexpected Desktop installation path.'
  }
  # Check Windows' known folders again before running either installer.
  foreach ($folder in @('ProgramFiles', 'ProgramFilesX86')) {
    $protected = [Environment]::GetFolderPath($folder)
    if ($protected -and ((Test-PathWithin $root $protected) -or (Test-PathWithin $protected $root))) {
      throw 'Unexpected Desktop installation path.'
    }
  }
  $receipt = $env:ANYSWITCH_UPDATE_PAIR_RECEIPT
  $incoming = $null
  $journalPath = ''
  $journal = ''
  if ($env:ANYSWITCH_UPDATE_INCOMING_RECEIPT) {
    $incoming = ConvertFrom-Json $env:ANYSWITCH_UPDATE_INCOMING_RECEIPT
  }
  if ($receipt) {
    $local = [Environment]::GetFolderPath('LocalApplicationData')
    if (-not $local) { throw 'Unexpected Desktop rollback path.' }
    $data = Join-Path $local 'Anyswitch Desktop'
    if ((Test-PathWithin $root $data) -or (Test-PathWithin $data $root)) {
      throw 'Unexpected Desktop rollback path.'
    }
    $journalPath = Join-Path $data 'desktop-install\desktop-install-transaction.json'
    $journal = @{
      schema = 1; sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; installRoot = $root;
      instance = 'vol-' + $env:ANYSWITCH_UPDATE_EXPECTED_VOLUME + '-file-' + $env:ANYSWITCH_UPDATE_EXPECTED_FILE_ID;
      phase = 'rollback'; old = ConvertFrom-Json $receipt; new = $incoming
    } | ConvertTo-Json -Compress -Depth 4
  }
  exit [DesktopSetup]::Run($env:ANYSWITCH_UPDATE_SETUP, $root,
    [long]$env:ANYSWITCH_UPDATE_SIZE, $env:ANYSWITCH_UPDATE_SHA512,
    $env:ANYSWITCH_UPDATE_EXPECTED_VOLUME, $env:ANYSWITCH_UPDATE_EXPECTED_FILE_ID, $receipt, $journalPath, $journal)
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 41
}
`;

async function readJson(path) {
  const info = await assertLocalPath(path);
  if (info.size > 64 * 1024) throw new Error('unexpected desktop update record size');
  return JSON.parse(await readFile(path, 'utf8'));
}

async function optionalJson(path) {
  try { return await readJson(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function waitUntil(ms, check) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  return null;
}

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function start(exe, args, options) {
  const child = spawn(exe, args, options);
  const closed = new Promise(done => {
    child.once('exit', (code, signal) => done({ code, signal }));
    child.once('error', error => done({ error }));
  });
  return { child, closed };
}

function validateTransaction(dir, tx) {
  const { run, before, backup, appExe, installDir, parentPid } = tx;
  const location = relative(installDir, dir);
  if (tx.schema !== 1 || !UUID.test(run?.runId) || !UUID.test(run.transactionId) || basename(dir) !== run.transactionId ||
      basename(dirname(dir)) !== 'transactions' || basename(dirname(dirname(dir))) !== 'desktop-updates' ||
      run.state !== 'running' || run.step !== 'apply' || parentPid !== process.ppid || parentPid <= 0 ||
      !(location === '..' || location.startsWith('..' + sep) || isAbsolute(location)) ||
      !/^[a-z]:\\/i.test(installDir) || /["\r\n]/.test(installDir) || resolve(installDir) !== installDir ||
      !samePath(appExe, join(installDir, APP_EXE)) || !tx.installIdentity ||
      typeof tx.installIdentity.volume !== 'string' || typeof tx.installIdentity.fileId !== 'string') {
    throw new Error('invalid desktop update transaction');
  }
  checkedPanelUrl(tx.panelUrl);
  validateIdentity(before);
  const release = validateReleaseRecord(tx.release, { channel: run.channel });
  const installer = validateInstallerSnapshot(tx.installer, release);
  if (run.targetVersion !== release.version || run.targetTag !== release.tag || run.channel !== release.channel) {
    throw new Error('invalid desktop update transaction');
  }
  if (compareVersions(release.version, before.version) <= 0) throw new Error('desktop update is not newer');
  validateSetupRecord(backup, before);
  return { release, installer };
}

export async function runPowerShellStdin(powershell, script, options = {}, spawnFn = spawn) {
  const ack = randomUUID();
  // JavaScript and .NET both count UTF-16 code units. Only the wrapper goes on the command line.
  const command = [
    '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false);',
    '$s = [Console]::In.ReadToEnd();',
    `if ($s.Length -ne ${script.length}) { throw 'Incomplete desktop install command' };`,
    `[Console]::Out.Write('${ack}'); & ([ScriptBlock]::Create($s))`,
  ].join(' ');
  const child = spawnFn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    ...options, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = new Promise(done => {
    // Wait for both output streams before checking the acknowledgement and diagnostics.
    child.once('close', code => done({ code }));
    child.once('error', error => done({ error }));
  });
  let stdoutText = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdoutText = (stdoutText + chunk).slice(0, 256); });
  let errorText = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errorText = (errorText + chunk).slice(0, 4096); });
  let stdinError;
  let stdinFinished = false;
  child.stdin.on('error', err => { stdinError ??= err; });
  child.stdin.end(script, 'utf8', err => {
    if (err) stdinError ??= err;
    else stdinFinished = true;
  });
  const timeout = setTimeout(() => child.kill(), 130_000);
  try {
    const result = await closed;
    if (result.error) throw result.error;
    if (result.code === 41) throw new Error(errorText.trim() || stdinError?.message || 'desktop installer did not start');
    if (stdinError || !stdinFinished || stdoutText !== ack) {
      throw stdinError || new Error('desktop installer exited before consuming install command');
    }
    if (result.code === 0) return 'ok';
    if (result.code === 42) return 'failed';
    return 'unknown';
  } finally { clearTimeout(timeout); }
}

export async function install(file, expected, tx, options = {}) {
  const { incomingReceipt = null, rollback = false, runStdin = runPowerShellStdin } = options;
  const { installDir, installIdentity } = tx;
  await assertLocalPath(file);
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !/^[a-z]:\\/i.test(systemRoot)) throw new Error('Windows directory unavailable');
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const installerEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !DESKTOP_SANDBOX_ENV.has(name.toUpperCase())));
  return runStdin(powershell, INSTALL_COMMAND, {
    cwd: dirname(file),
    env: { ...installerEnv, ANYSWITCH_UPDATE_SETUP: file, ANYSWITCH_UPDATE_DESTINATION: installDir,
      ANYSWITCH_UPDATE_SIZE: String(expected.size), ANYSWITCH_UPDATE_SHA512: expected.sha512,
      ANYSWITCH_UPDATE_EXPECTED_VOLUME: installIdentity.volume, ANYSWITCH_UPDATE_EXPECTED_FILE_ID: installIdentity.fileId,
      ANYSWITCH_UPDATE_PAIR_RECEIPT: rollback ? JSON.stringify(tx.backup) : '',
      ANYSWITCH_UPDATE_INCOMING_RECEIPT: rollback && incomingReceipt ? JSON.stringify(incomingReceipt) : '' },
  });
}

export async function readInstalledIdentity(installDir) {
  const current = await readJson(join(installDir, 'resources', 'desktop-build.json'));
  validateIdentity(current);
  return { version: current.version, buildId: current.buildId };
}

async function installedIdentity(installDir, identity, setup) {
  const current = await readInstalledIdentity(installDir);
  if (current.version !== identity.version || current.buildId !== identity.buildId) {
    throw new Error('installed desktop build differs from transaction');
  }
  const record = await readSetupRecord(installDir, identity);
  if (record.size !== setup.size || record.sha512 !== setup.sha512) throw new Error('unexpected desktop installer record');
  await digestInstaller(join(installDir, INSTALLED_SETUP), { expected: setup });
}

export async function verifiedInstalledIdentity(installDir, release, installer) {
  const identity = await readInstalledIdentity(installDir);
  if (identity.version !== release.version) throw new Error('installed desktop build differs from the update');
  await installedIdentity(installDir, identity, installer);
  return identity;
}

export async function candidateReceipt(installDir, release, installer) {
  try {
    const identity = await readInstalledIdentity(installDir);
    if (identity.version !== release.version) return null;
    const record = await readSetupRecord(installDir, identity);
    if (record.size !== installer.size || record.sha512 !== installer.sha512) return null;
    return { version: record.version, buildId: record.buildId, size: record.size, sha512: record.sha512 };
  } catch { return null; }
}

async function stopCandidate(child, closed, healthFile, token) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return false;
  let graceful = false;
  try {
    await atomicJson(healthFile + '.stop', { token, pid: child.pid });
    const result = await Promise.race([closed, delay(15_000, null, { ref: false })]);
    graceful = result?.code === 0;
  } catch {
    // Failure to write the stop request still requires ending the owned candidate.
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      if (!await Promise.race([closed, delay(5_000, null, { ref: false })])) throw new Error('desktop candidate did not exit');
    }
  }
  return graceful;
}

function checkedPanelUrl(value) {
  const panel = new URL(value);
  if (panel.protocol !== 'http:' || panel.hostname !== '127.0.0.1' || !panel.port ||
      panel.username || panel.password || !['/panel', '/panel/'].includes(panel.pathname) || panel.search || panel.hash) {
    throw new Error('unexpected desktop panel address');
  }
  return panel;
}

async function healthyStart(dir, tx, identity) {
  await assertDirectoryIdentity(tx.installDir, tx.installIdentity);
  if (!await assertLocalPath(tx.appExe).catch(() => false)) return false;
  const token = randomUUID();
  const healthFile = join(dir, 'health-' + token + '.json');
  const args = [...tx.restartArgs, '--desktop-verify-installed',
    '--desktop-health-file=' + healthFile, '--desktop-health-token=' + token];
  const { child, closed } = start(tx.appExe, args, {
    cwd: tx.installDir, detached: true, stdio: 'ignore', windowsHide: true,
  });
  let exited = false;
  let kept = false;
  void closed.then(() => { exited = true; });
  try {
    const found = await waitUntil(HEALTH_MS, async () => {
      if (exited) return 'exited';
      const health = await optionalJson(healthFile);
      if (!health) return null;
      let panel;
      try { panel = checkedPanelUrl(health.panelUrl); } catch { return 'invalid'; }
      return health.token === token && health.pid === child.pid && health.edition === 'desktop' &&
        health.version === identity.version && health.buildId === identity.buildId &&
        panel.origin === checkedPanelUrl(tx.panelUrl).origin ? 'ok' : 'invalid';
    });
    if (found === 'ok' && !exited && processIsAlive(child.pid)) {
      await atomicJson(healthFile + '.accepted', { token, pid: child.pid });
      child.unref();
      kept = true;
    }
  } catch (error) {
    await recordFailure(dir, error);
  } finally {
    if (!kept && !exited) await stopCandidate(child, closed, healthFile, token);
    await Promise.all([healthFile, healthFile + '.stop'].map(file => rm(file, { force: true }).catch(() => {})));
  }
  return kept;
}

async function cleanPriorBackups(dir) {
  const residual = [];
  for (const entry of await readdir(dirname(dir), { withFileTypes: true })) {
    if (!entry.isDirectory() || !UUID.test(entry.name) || entry.name === basename(dir)) continue;
    const old = join(dirname(dir), entry.name);
    try {
      await assertLocalPath(old, true);
      await rm(old, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    } catch { residual.push(old); }
  }
  return residual;
}

async function recordFailure(dir, error) {
  await writeFile(join(dir, 'failure.log'), String(error.message).slice(0, 4096) + '\n', { mode: 0o600 }).catch(() => {});
}

export async function recover(dir, tx, release, installer, status, staged, {
  installFn = install,
  healthyStartFn = healthyStart,
} = {}) {
  const beforeVersion = tx.before.version;
  const latestVersion = release.version;
  const failed = { outcome: 'failed', message: FAILED, beforeVersion, latestVersion };
  const previousSetup = join(dir, 'previous-setup.exe');
  let installResult;
  let installRootTrusted = false;
  try {
    const applying = await optionalJson(status);
    if (applying?.runId !== tx.run.runId || applying.transactionId !== tx.run.transactionId || applying.state !== 'running') {
      throw new Error('desktop update was not queued');
    }
    await rm(staged, { force: true }).catch(error => recordFailure(dir, error));
    await assertDirectoryIdentity(tx.installDir, tx.installIdentity);
    installRootTrusted = true;
    await installedIdentity(tx.installDir, tx.before, tx.backup);
    await digestInstaller(previousSetup, { expected: tx.backup });
    installResult = await installFn(join(dir, 'update-setup.exe'), installer, tx);
  } catch (error) {
    await recordFailure(dir, error);
    if (!installRootTrusted) return failed;
    // No installer ran. Authenticate the intact previous application on restart.
    await assertDirectoryIdentity(tx.installDir, tx.installIdentity);
    await installedIdentity(tx.installDir, tx.before, tx.backup);
    await healthyStartFn(dir, tx, tx.before);
    return failed;
  }
  if (installResult === 'unknown') return { ...failed, installerState: 'unconfirmed' };
  if (installResult === 'ok') {
    let candidateInstalled = null;
    try {
      await assertDirectoryIdentity(tx.installDir, tx.installIdentity);
      candidateInstalled = await verifiedInstalledIdentity(tx.installDir, release, installer);
    } catch (error) { await recordFailure(dir, error); }
    // If the exact candidate cannot be stopped, preserve its files.
    if (candidateInstalled && await healthyStartFn(dir, tx, candidateInstalled)) {
      return { outcome: 'updated', message: '已更新到 ' + latestVersion, beforeVersion, latestVersion, afterVersion: candidateInstalled.version };
    }
  }
  // A rollback always records the old pair. Only a candidate receipt that
  // matches the downloaded installer may name the incoming build; otherwise
  // journal.new stays null and the old installer restores the real old pair.
  const incomingReceipt = await candidateReceipt(tx.installDir, release, installer);
  const restored = await installFn(previousSetup, tx.backup, tx, { rollback: true, incomingReceipt });
  if (restored === 'unknown') return { ...failed, installerState: 'unconfirmed' };
  if (restored !== 'ok') return failed;
  await assertDirectoryIdentity(tx.installDir, tx.installIdentity);
  await installedIdentity(tx.installDir, tx.before, tx.backup);
  const previousHealthy = await healthyStartFn(dir, tx, tx.before);
  return { outcome: previousHealthy ? 'rolled_back' : 'failed', message: previousHealthy ? RESTORED : RESTORED_NOT_RUNNING,
    beforeVersion, latestVersion, afterVersion: beforeVersion, ...(!previousHealthy && { panelRelaunchFailed: true }) };
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('desktop recovery requires Windows x64');
  const dir = dirname(fileURLToPath(import.meta.url));
  await assertLocalPath(dir, true);
  const transactionFile = join(dir, 'transaction.json');
  const info = await assertLocalPath(transactionFile);
  if (info.size > 64 * 1024) throw new Error('invalid desktop transaction size');
  const bytes = await readFile(transactionFile);
  const transactionHash = process.argv[2];
  if (createHash('sha512').update(bytes).digest('base64') !== transactionHash) throw new Error('desktop transaction integrity mismatch');
  const tx = JSON.parse(bytes);
  const { release, installer } = validateTransaction(dir, tx);
  const paths = dirname(dirname(dir));
  const status = join(paths, 'apply.json');
  if (!process.send || !process.connected) throw new Error('desktop recovery requires the app IPC channel');
  let prepared = false;
  let permitted = false;
  let cancelled = false;
  process.on('message', message => {
    if (message?.type === 'cancel') cancelled = true;
    if (message?.transactionHash !== transactionHash || cancelled) return;
    if (message.type === 'prepare-exit' && !prepared) {
      prepared = true;
      process.send({ type: 'accepted', transactionHash }, error => { if (error) cancelled = true; });
    }
    if (message.type === 'commit' && prepared && !permitted) {
      try { tx.restartArgs = validateRestartArgs(message.restartArgs); }
      catch { cancelled = true; return; }
      permitted = true;
    }
  });
  process.on('disconnect', () => { if (!permitted) cancelled = true; });
  await new Promise((done, reject) => process.send({ type: 'ready', transactionHash }, error => error ? reject(error) : done()));
  let result = { outcome: 'failed', message: FAILED };
  let released = false;
  try {
    const gate = await waitUntil(READY_MS, async () => {
      if (cancelled) return 'cancelled';
      return permitted ? 'proceed' : null;
    });
    if (gate === 'proceed' && await waitUntil(APP_EXIT_MS, async () => {
      if (cancelled) return 'cancelled';
      return processIsAlive(tx.parentPid) ? null : 'exited';
    }) === 'exited') {
      released = true;
      result = await recover(dir, tx, release, installer, status, join(paths, 'staged.json'));
    }
  } catch (error) { await recordFailure(dir, error); }

  const residual = [];
  if (process.connected) process.disconnect();
  const files = result.installerState === 'unconfirmed' ? [] : ['update-setup.exe'];
  if (!released) files.push('previous-setup.exe');
  for (const name of files) {
    try { await rm(join(dir, name), { force: true, maxRetries: 2, retryDelay: 100 }); }
    catch { residual.push(dir); }
  }
  if (result.afterVersion) residual.push(...await cleanPriorBackups(dir));
  if (residual.length && [RESTORED, RESTORED_NOT_RUNNING].includes(result.message)) {
    result.residue = [...new Set(residual)];
    if (!result.message.endsWith('。')) result.message += '。';
    result.message += '残留目录未清走：' + result.residue.join('、') + '，可手动删除。';
  }
  const current = await optionalJson(status);
  if (current?.runId === tx.run.runId && current.transactionId === tx.run.transactionId && current.state === 'running') {
    await atomicJson(status, { ...tx.run, workerPid: process.pid, state: 'done', phase: released ? 'waiting-panel' : 'installing',
      finishedAt: new Date().toISOString(), ...result });
  }
}

if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch(() => { process.exitCode = 1; });
}
