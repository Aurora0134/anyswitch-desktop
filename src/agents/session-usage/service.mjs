import { Worker } from "node:worker_threads";
import { trimRequestDetail } from "../../shared/usage-rollup.mjs";

// Only the resident panel starts a worker. The relay, terminal attribution and
// live health metrics continue to consume the unmodified relay journal.
export function createSessionUsage({ dir, roots, interval = 30_000 }) {
  const days = new Map();
  let worker;
  let timer;
  let closed = false;
  let status = "loading";
  let logger;
  function schedule() {
    if (!closed) timer = setTimeout(scan, interval).unref();
  }
  function scan() {
    if (closed) return;
    if (!worker) {
      try {
        worker = new Worker(new URL("./worker.mjs", import.meta.url), { name: "session-usage", workerData: { dir, roots } });
      } catch {
        status = "error";
        schedule();
        return;
      }
      let first = true;
      worker.on("message", ({ changed, errors, cutoff }) => {
        if (first) days.clear();
        first = false;
        for (const { day, rows, fold } of changed) {
          if (rows.length) days.set(day, { rows, fold });
          else days.delete(day);
        }
        for (const [day, entry] of days) if (day < cutoff) trimRequestDetail(entry.fold);
        if (errors && status !== "partial") logger?.warn?.("部分客户端的会话用量暂时无法读取，将自动重试。");
        status = errors ? "partial" : "ready";
        schedule();
      });
      worker.on("error", () => {
        status = "error";
        logger?.warn?.("会话用量同步中断，将自动重试。");
      });
      worker.on("exit", () => {
        worker = null;
        clearTimeout(timer);
        schedule();
      });
      worker.unref();
    }
    worker.postMessage("scan");
  }
  return {
    start(log) {
      if (worker || timer) return;
      logger = log;
      scan();
    },
    get status() { return status; },
    folds(from, to) {
      return [...days].filter(([day]) => day >= from && day <= to).map(([, entry]) => entry.fold);
    },
    rows(from, to) {
      return [...days].filter(([day]) => day >= from && day <= to).map(([, entry]) => entry.rows);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      return worker?.terminate();
    },
  };
}
