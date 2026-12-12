import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { withAsyncFileLock } from "../store/atomic-write.mjs";

// Launchers and the short-lived sync runners are separate processes. A stop
// waits for earlier writers and later writers check Relay again under the lock.
export function withModelSyncLock(root, action) {
  mkdirSync(root, { recursive: true });
  return withAsyncFileLock(join(root, "model-sync"), action, { waitMs: 20_000 });
}
