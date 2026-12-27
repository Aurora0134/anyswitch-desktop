import { parentPort, workerData } from "node:worker_threads";
import { createRequestFold, detailCutoff, foldRequestRows, trimRequestDetail } from "../../shared/usage-rollup.mjs";
import { dayKey } from "../../shared/usage-journal.mjs";
import { createUsageIndex } from "./index.mjs";
import { usageRoots, watchSources } from "./sources.mjs";

const roots = workerData.roots ?? usageRoots();
const index = createUsageIndex({ ...workerData, roots });
let pending = {};
let timer;
const refreshWatches = watchSources(roots, (agent, path) => {
  (pending[agent] ??= new Set()).add(path);
  // Throttle from the first notification: a continuous stream must not
  // postpone the scan indefinitely. Both paths share one writer and cursors.
  timer ??= setTimeout(() => {
    const batch = pending;
    pending = {};
    timer = null;
    publish(batch);
  }, 900);
});

let activityKey;
let titlesKey;
function publish(batch) {
  const { changed, errors, activity, titles } = index.sync(batch);
  const key = JSON.stringify(activity);
  const nextTitlesKey = JSON.stringify([...(titles ?? [])]);
  if (batch && !changed.length && !errors && activityKey === key && titlesKey === nextTitlesKey) return;
  activityKey = key;
  titlesKey = nextTitlesKey;
  const cutoff = detailCutoff(dayKey(Date.now()));
  for (const day of changed) {
    day.fold = createRequestFold();
    // 会话锚与中继日志是同一笔流量：聚合只吃非锚行，锚行只作看板会话视图。
    foldRequestRows(day.fold, day.rows.filter(row => !row.relayAnchor));
    if (day.day < cutoff) trimRequestDetail(day.fold);
  }
  parentPort.postMessage({ changed, errors, cutoff, activity, titles, incremental: !!batch });
}

parentPort.on("message", () => {
  refreshWatches();
  publish();
});
