import { delimiter, isAbsolute, join, normalize } from "node:path";
import { readFileSync } from "node:fs";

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

// Discovery only. npm prefix -g determines which installation can be updated.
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
