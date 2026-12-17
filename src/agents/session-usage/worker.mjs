import { parentPort, workerData } from "node:worker_threads";
import { createRequestFold, detailCutoff, foldRequestRows, trimRequestDetail } from "../../shared/usage-rollup.mjs";
import { dayKey } from "../../shared/usage-journal.mjs";
import { createUsageIndex } from "./index.mjs";

const index = createUsageIndex(workerData);
parentPort.on("message", () => {
  const { changed, errors } = index.sync();
  const cutoff = detailCutoff(dayKey(Date.now()));
  for (const day of changed) {
    day.fold = createRequestFold();
    foldRequestRows(day.fold, day.rows);
    if (day.day < cutoff) trimRequestDetail(day.fold);
  }
  parentPort.postMessage({ changed, errors, cutoff });
});
