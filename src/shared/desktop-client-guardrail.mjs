import { homedir } from "node:os";
import { join } from "node:path";

// The production transition is complete: external clients and the desktop install
// share the real user configuration directories. The mirroring code is retained but disabled.
export const DESKTOP_CLIENT_ISOLATION_GUARDRAIL = false;
const GUARDED_DESKTOP_ROOT = Symbol("anyswitch.guardedDesktopRoot");

export function isDesktopClientGuardrailActive(env = process.env) {
  return env.ANYSWITCH_DESKTOP_RUNTIME === "1" && DESKTOP_CLIENT_ISOLATION_GUARDRAIL;
}

function desktopRoot(env = process.env) {
  if (env?.[GUARDED_DESKTOP_ROOT]) return env[GUARDED_DESKTOP_ROOT];
  const localAppData = env.LOCALAPPDATA ?? join(env.USERPROFILE ?? "", "AppData", "Local");
  return join(localAppData, "Anyswitch Desktop");
}

export function desktopMirrorRoot(env = process.env) { return join(desktopRoot(env), "client-mirror"); }
export function desktopMirrorHomeDir(env = process.env) { return join(desktopMirrorRoot(env), "home"); }
export function desktopMirrorLocalAppDataDir(env = process.env) { return join(desktopMirrorRoot(env), "local"); }
export function desktopMirrorAppDataDir(env = process.env) { return join(desktopMirrorRoot(env), "roaming"); }

export function guardedClientEnv(base = process.env) {
  if (base?.[GUARDED_DESKTOP_ROOT]) return base;
  if (!isDesktopClientGuardrailActive(base)) return base;
  const desktopDir = desktopRoot(base);
  const root = desktopMirrorRoot(base);
  const env = { ...base,
    USERPROFILE: desktopMirrorHomeDir(base),
    HOME: desktopMirrorHomeDir(base),
    LOCALAPPDATA: desktopMirrorLocalAppDataDir(base),
    APPDATA: desktopMirrorAppDataDir(base),
  };
  Object.defineProperty(env, GUARDED_DESKTOP_ROOT, { value: desktopDir });
  for (const name of ["DSH_HOME", "KIMI_CODE_HOME", "WORKBUDDY_CONFIG_DIR", "CODEBUDDY_CONFIG_DIR"]) {
    if (base[name]) env[name] = join(root, "overrides", name);
  }
  return env;
}

export function guardedHomeDir(explicitHomeDir, env = process.env) {
  if (!isDesktopClientGuardrailActive(env)) return explicitHomeDir ?? homedir();
  const actualHomes = [homedir(), env?.USERPROFILE].filter((value) => typeof value === "string");
  const isActualHome = typeof explicitHomeDir === "string" && actualHomes.some((actualHome) =>
    process.platform === "win32"
      ? explicitHomeDir.toLowerCase() === actualHome.toLowerCase()
      : explicitHomeDir === actualHome);
  return explicitHomeDir === undefined || isActualHome
    ? desktopMirrorHomeDir(env)
    : explicitHomeDir;
}