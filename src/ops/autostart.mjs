import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, relative } from "node:path";

export const DESKTOP_PANEL_TASK_NAME = "Anyswitch Desktop Panel";

export function readCommittedDesktopEntry({ exe, installRoot, restricted } = {}) {
  if (restricted || !isAbsolute(exe ?? "") || !isAbsolute(installRoot ?? "")
      || basename(exe).toLowerCase() !== "anyswitchdesktop.exe" || relative(installRoot, dirname(exe)) !== ""
      || !existsSync(exe)) return null;
  return { schema: 1, installRoot, exe };
}
// Desktop's login toggle is independent of source-mode Relay/watchdog tasks.
// The payload passes through stdin, and each operation checks the same SID
// and executable the installer recorded at commit.
export async function desktopAutostart(action, { spawnFn = spawn, ...options } = {}) {
  const entry = readCommittedDesktopEntry(options);
  if (!entry || process.platform !== "win32") {
    return action === "status" ? false : { ok: false, error: "unavailable" };
  }
  const result = await runPS([
    PS_CONSOLE_UTF8,
    "$ErrorActionPreference = 'Stop'",
    "$p = [Console]::In.ReadToEnd() | ConvertFrom-Json",
    "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    String.raw`$t = Get-ScheduledTask -TaskPath '\' -TaskName $p.name -ErrorAction SilentlyContinue`,
    "$owned = $false",
    "$sameUser = { param($u) if ($u -eq $sid) { return $true }; if (-not $u) { return $false }; try { return ([Security.Principal.NTAccount]::new($u).Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid) } catch [Security.Principal.IdentityNotMappedException] { return $false } }",
    "if ($t) { $a = @($t.Actions); $owned = $a.Count -eq 1 -and $a[0].Execute -eq $p.exe -and $a[0].Arguments -eq '--tray' -and $a[0].WorkingDirectory -eq $p.installRoot -and (& $sameUser $t.Principal.UserId) }",
    "if ($p.action -eq 'status') { if ($owned -and $t.Settings.Enabled) { 'ENABLED' }; exit 0 }",
    "if ($t -and !$owned) { throw 'Login task is unavailable' }",
    "if ($p.action -eq 'disable') { if ($t) { Disable-ScheduledTask -InputObject $t | Out-Null }; exit 0 }",
    "if ($p.action -ne 'enable') { throw 'Invalid login operation' }",
    "if ($t) { Enable-ScheduledTask -InputObject $t | Out-Null; exit 0 }",
    "$a = New-ScheduledTaskAction -Execute $p.exe -Argument '--tray' -WorkingDirectory $p.installRoot",
    "$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited",
    "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $sid",
    "$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew",
    String.raw`Register-ScheduledTask -TaskPath '\' -TaskName $p.name -Action $a -Principal $principal -Trigger $trigger -Settings $settings | Out-Null`,
  ].join("; "), JSON.stringify({ action, name: DESKTOP_PANEL_TASK_NAME,
    exe: options.exe, installRoot: options.installRoot }), spawnFn);
  return action === "status" ? result.ok && result.stdout.trim() === "ENABLED"
    : { ok: result.ok, error: result.error ?? null };
}

const PS_CONSOLE_UTF8 =
  "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)";

function runPS(script, stdin, spawnFn = spawn) {
  return new Promise((resolve) => {
    const child = spawnFn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c) => (stdout += c));
    child.stderr?.on("data", (c) => (stderr += c));
    child.on("error", (error) => resolve({ ok: false, error: error.message }));
    child.on("close", (code) => {
      if (code === 0) resolve({ ok: true, stdout });
      else resolve({ ok: false, error: stderr.trim() || `powershell exited ${code}` });
    });
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}
