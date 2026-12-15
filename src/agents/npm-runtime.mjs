import { dirname, isAbsolute, join, delimiter } from "node:path";
import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import semver from "semver";
import { directories, envValue, npmRoots, pathDirs } from "./npm-paths.mjs";

export function toolEnvironment(base, nodePath) {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) =>
    !/^(?:ANYSWITCH_|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$|PATH$|npm_(?:node_)?execpath$)/i.test(key)));
  env.PATH = [dirname(nodePath), ...pathDirs(base)].join(delimiter);
  return env;
}

async function runProbe(file, args, base) {
  const { stdout } = await promisify(execFile)(file, args, {
    windowsHide: true, timeout: 5000, maxBuffer: 65536, cwd: dirname(file), env: toolEnvironment(base, file),
  });
  return stdout.trim();
}

function images(io, dir, nested) {
  if (!dir || !isAbsolute(dir)) return [];
  try {
    return io.readdirSync(dir).filter(name => semver.valid(name)).sort(semver.rcompare)
      .map(name => join(dir, name, nested));
  } catch { return []; }
}

const cliAt = root => join(root, "node_modules", "npm", "bin", "npm-cli.js");

function nodeDirs(base, io, execPath) {
  const hint = envValue(base, "npm_node_execpath");
  const local = base.LOCALAPPDATA;
  const home = base.USERPROFILE;
  const nvm = base.NVM_HOME ?? (base.APPDATA && join(base.APPDATA, "nvm"));
  const fnm = base.FNM_DIR ?? (local && join(local, "fnm"));
  const volta = base.VOLTA_HOME ?? (local && join(local, "Volta"));
  return directories([
    hint && dirname(hint), ...pathDirs(base), base.NVM_SYMLINK, base.FNM_MULTISHELL_PATH, base.NODE_HOME,
    ...["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA"].map(key =>
      envValue(base, key) && join(envValue(base, key), "nodejs")),
    local && join(local, "Programs", "nodejs"),
    home && join(home, "scoop", "apps", "nodejs", "current"),
    home && join(home, "scoop", "apps", "nodejs-lts", "current"),
    ...images(io, nvm, ""),
    ...images(io, fnm && join(fnm, "node-versions"), "installation"),
    ...images(io, volta && join(volta, "tools/image/node"), ""),
    base === process.env && dirname(execPath),
  ]);
}

// With a sparse GUI PATH, npm's Windows shims otherwise fall back to the
// packaged service runtime. Only change the child session's environment.
export function shimNodePath(base, io = fs) {
  const service = base.ANYSWITCH_NODE_PATH;
  if (!service || base.ANYSWITCH_DESKTOP_SANDBOX_ROOT) return null;
  const dir = nodeDirs(base, io, service).find(root => {
    const exe = join(root, "node.exe");
    return exe.toLowerCase() !== service.toLowerCase() && io.existsSync(exe);
  });
  if (!dir) return null;
  return [dir, envValue(base, "PATH")].filter(Boolean).join(delimiter);
}

// Only run node.exe with a recognized npm entry. No shell dispatch through
// npm.cmd, no assumption that the bundled service runtime ships with npm.
export async function resolveNodeTools({ base = process.env, io = fs, execPath = process.execPath,
  probe = runProbe, onNode } = {}) {
  if (base.ANYSWITCH_DESKTOP_SANDBOX_ROOT) return null;
  const npmHint = envValue(base, "npm_execpath");
  const dirs = nodeDirs(base, io, execPath);
  const roots = directories([...npmRoots(base), ...dirs]);
  const hinted = npmHint && isAbsolute(npmHint) && /[\\/]npm-cli\.js$/i.test(npmHint) ? [npmHint] : [];
  for (const dir of dirs) {
    const nodePath = join(dir, "node.exe");
    const sibling = cliAt(dir);
    if (!io.existsSync(nodePath) || (nodePath.toLowerCase() === execPath.toLowerCase() && !io.existsSync(sibling))) continue;
    let nodeVersion;
    try { nodeVersion = semver.valid(await probe(nodePath, ["--version"], base)); } catch { continue; }
    if (!nodeVersion) continue;
    onNode?.({ nodePath, nodeVersion });
    const entries = new Set([...hinted, sibling, ...roots.map(cliAt)]);
    for (let npmCli of entries) {
      if (!io.existsSync(npmCli)) continue;
      try {
        // npm.cmd prefers the npm installed in its effective global prefix.
        for (let hop = 0; hop < 2; hop++) {
          const pkg = JSON.parse(io.readFileSync(join(dirname(npmCli), "../package.json"), "utf8"));
          if (pkg.name !== "npm" || !semver.valid(pkg.version)
            || (pkg.engines?.node && !semver.satisfies(nodeVersion, pkg.engines.node))) break;
          const prefix = await probe(nodePath, [npmCli, "prefix", "--global"], base);
          if (!isAbsolute(prefix) || /[\r\n]/.test(prefix)) break;
          const globalCli = cliAt(prefix);
          if (!hop && globalCli.toLowerCase() !== npmCli.toLowerCase() && io.existsSync(globalCli)) {
            npmCli = globalCli;
            continue;
          }
          const npmVersion = await probe(nodePath, [npmCli, "--version"], base);
          if (npmVersion === pkg.version) return { nodePath, nodeVersion, npmCli, npmVersion, prefix };
          break;
        }
      } catch { /* An incomplete candidate must not hide other working installations. */ }
    }
  }
  return null;
}
