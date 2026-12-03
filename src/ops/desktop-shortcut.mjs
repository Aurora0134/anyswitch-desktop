import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, relative } from "node:path";

const PS_CONSOLE_UTF8 =
  "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)";

function runPS(script, stdin, spawnFn = spawn) {
  return new Promise((resolve) => {
    const child = spawnFn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"], shell: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => (stdout += chunk));
    child.stderr?.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => resolve({ ok: false, error: error.message }));
    child.on("close", (code) => resolve(code === 0 ? { ok: true, stdout } : { ok: false, error: stderr.trim() || `powershell exited ${code}` }));
    child.stdin.end(stdin);
  });
}

export async function createInstalledDesktopShortcut({ spawnFn = spawn, ...options } = {}) {
  const { exe, installRoot } = options;
  const valid = !options.restricted && process.platform === "win32"
    && typeof exe === "string" && typeof installRoot === "string"
    && isAbsolute(exe) && isAbsolute(installRoot)
    && basename(exe).toLowerCase() === "anyswitchdesktop.exe"
    && relative(installRoot, dirname(exe)) === "" && existsSync(exe);
  if (!valid) return { ok: false, error: "unavailable" };
  const result = await runPS([
    PS_CONSOLE_UTF8,
    "$ErrorActionPreference = 'Stop'",
    "$p = [Console]::In.ReadToEnd() | ConvertFrom-Json",
    "$desktop = [Environment]::GetFolderPath('Desktop')",
    "if (!$desktop) { throw 'Desktop is unavailable' }",
    "$path = Join-Path $desktop 'Anyswitch Desktop.lnk'",
    "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($path)",
    "if ((Test-Path -LiteralPath $path) -and ($s.TargetPath -ne $p.exe -or $s.Arguments)) { throw 'Shortcut is unavailable' }",
    "$s.TargetPath = $p.exe",
    "$s.Arguments = ''",
    "$s.IconLocation = $p.icon",
    "$s.WorkingDirectory = $p.installRoot",
    "$s.Description = 'Anyswitch Desktop'",
    "$s.Save()",
  ].join("; "), JSON.stringify({ exe, icon: exe + ",0", installRoot }), spawnFn);
  return { ok: result.ok, error: result.error ?? null };
}
