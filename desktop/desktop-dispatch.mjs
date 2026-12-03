import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const dispatcherDir = dirname(fileURLToPath(import.meta.url));
const serviceRoot = dirname(dispatcherDir);
const resources = dirname(serviceRoot);
const installRoot = dirname(resources);
const nodeExe = process.execPath;
const [launcher, ...args] = process.argv.slice(2);
if (!launcher || isAbsolute(launcher) || !/^src\/.+\.mjs$/i.test(launcher.replaceAll("\\", "/")) || launcher.split(/[\\/]/).includes("..")) {
  console.error("Expected a relative src/.../*.mjs launcher path");
  process.exit(2);
}
let resolved;
try {
  resolved = realpathSync(join(serviceRoot, launcher));
  const rel = relative(serviceRoot, resolved);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || !statSync(resolved).isFile()) throw new Error("outside service root");
} catch {
  console.error("Launcher path is invalid or outside the service root");
  process.exit(2);
}
const buildFile = join(resources, "desktop-build.json");
let build = null;
try {
  const identityPath = existsSync(buildFile) ? buildFile : join(serviceRoot, "package.json");
  const identity = JSON.parse(readFileSync(identityPath, "utf8"));
  if (typeof identity.version === "string" && typeof identity.buildId === "string") build = identity;
} catch { /* Invalid or missing build metadata is rejected by identity probes. */ }
const env = { ...process.env,
  ANYSWITCH_INSTALL_ROOT: installRoot,
  ANYSWITCH_APP_ROOT: serviceRoot,
  ...(build ? { ANYSWITCH_DESKTOP_VERSION: build.version, ANYSWITCH_DESKTOP_BUILD_ID: build.buildId } : {}),
  ANYSWITCH_NODE_PATH: nodeExe,
  ANYSWITCH_DESKTOP_RUNTIME: "1",
  ANYSWITCH_DESKTOP_PANEL_PORT: "47920",
  ANYSWITCH_DESKTOP_RELAY_PORT: "47921",
  ANYSWITCH_DESKTOP_TERMINAL_PORT: "47923",
};
const child = spawnSync(nodeExe, [resolved, ...args], { stdio: "inherit", env, windowsHide: false });
if (child.error) { console.error(child.error.message); process.exit(1); }
process.exit(child.status ?? 1);
