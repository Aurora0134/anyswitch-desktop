import { isAbsolute, join } from "node:path";

// execFile cannot dispatch Windows batch files directly. Never interpolate
// user-controlled arguments or accept expansion/metacharacters in a shim path.
export function clientCommand(path, action) {
  if (!/\.(cmd|bat)$/i.test(path)) return { file: path, args: [action], options: {} };
  if (!isAbsolute(path) || /[%!"&|<>^\r\n]/.test(path) || !["--version", "update"].includes(action)) return null;
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) return null;
  return {
    file: join(root, "System32", "cmd.exe"),
    args: ["/d", "/v:off", "/s", "/c", `""${path}" ${action}"`],
    options: { windowsVerbatimArguments: true },
  };
}
