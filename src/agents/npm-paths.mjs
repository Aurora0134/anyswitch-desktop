import { delimiter, isAbsolute, join, normalize } from "node:path";
import { existsSync, readFileSync } from "node:fs";

export function envValue(base, name) {
  if (base[name] != null) return base[name];
  const key = Object.keys(base).find(candidate => candidate.toLowerCase() === name.toLowerCase());
  return key ? base[key] : undefined;
}

export function directories(paths) {
  const unique = new Map();
  for (const path of paths) {
    if (!path || typeof path !== "string") continue;
    const dir = normalize(path.trim().replace(/^"|"$/g, ""));
    if (!isAbsolute(dir) || /(?:^|[\\/])anyswitch-bin(?:[\\/]|$)/i.test(dir)) continue;
    unique.set(dir.toLowerCase(), dir);
  }
  return [...unique.values()];
}

export function pathDirs(base) {
  return directories((envValue(base, "PATH") ?? "").split(delimiter));
}

export function defaultPrefix(base) {
  return join(base.APPDATA ?? join(base.USERPROFILE ?? "", "AppData", "Roaming"), "npm");
}

// The launcher is synchronous. Respect explicit prefixes even if the GUI
// inherited a stale PATH. The worker separately confirms npm prefix -g.
function configuredPrefix(base) {
  const explicit = envValue(base, "npm_config_prefix");
  if (explicit) return explicit;
  const config = envValue(base, "npm_config_userconfig") ?? join(base.USERPROFILE ?? "", ".npmrc");
  if (!isAbsolute(config)) return null;
  try {
    const line = readFileSync(config, "utf8").match(/^\s*prefix\s*=\s*(.+?)\s*$/mi);
    return line?.[1].replace(/\$\{([^}]+)\}/g, (_, key) => envValue(base, key) ?? "")
      .replace(/^~(?=[\\/])/, base.USERPROFILE ?? "");
  } catch { return null; }
}

export function npmRoots(base) {
  return directories([configuredPrefix(base), ...pathDirs(base), defaultPrefix(base)]);
}

export function npmRoot(base, command, io = { existsSync }) {
  for (const root of npmRoots(base)) {
    try {
      if (io.existsSync(join(root, `${command}.cmd`))
        || (command === "claude" && io.existsSync(join(root, "node_modules/@anthropic-ai/claude-code/bin/claude.exe")))
        || (command === "opencode" && io.existsSync(join(root, "node_modules/@opencode/cli/package.json")))
        || (command === "dsh" && io.existsSync(join(root, "dsh")))) return root;
    } catch (error) { if (io.strictErrors) throw error; }
  }
  return defaultPrefix(base);
}
