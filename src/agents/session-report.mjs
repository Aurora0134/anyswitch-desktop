import { readJsonBody, sendJson } from "../shared/panel-http.mjs";

export function createSessionReportHandler({ metricsCollector, usageJournalLazy, sessionNowFn = Date.now }) {
  // Session-end journaling. The per-launch reporter POSTs cumulative
  // snapshots and a final { ended:true }; that final report is the session's
  // durable end record for the usage stats (the requests journal only covers
  // the resident relay paths, so there is no double counting). Dedupe key is
  // PID + relay token: the token distinguishes a recycled PID's new session,
  // and repeat ended reports for the same session journal exactly one row.
  // 只接受显式非空 agentId，避免把其他端点归入 Claude 会话。
  const journaledSessions = new Set();
  const sessionFirstSeen = new Map();
  function journalSessionEnd(token, body) {
    const pid = Number(body?.pid);
    if (!Number.isFinite(pid) || pid <= 0) return;
    const key = `${pid}:${token}`;
    if (body.ended !== true) {
      if (!sessionFirstSeen.has(key)) sessionFirstSeen.set(key, sessionNowFn());
      return;
    }
    if (journaledSessions.has(key)) return;
    if (journaledSessions.size >= 4096) journaledSessions.clear(); // bound; ended fires once per session
    journaledSessions.add(key);
    const endTs = sessionNowFn();
    const startTs = sessionFirstSeen.get(key) ?? endTs;
    sessionFirstSeen.delete(key);
    const agentId = typeof body?.agentId === "string" ? body.agentId.trim() : "";
    if (!agentId) return;
    usageJournalLazy().appendSession({
      ts: endTs,
      agentId,
      event: "end",
      startTs,
      durationMs: Math.max(0, endTs - startTs),
      prompt: Number(body.promptTokens) || 0,
      completion: Number(body.completionTokens) || 0,
      cached: Number(body.cachedTokens) || 0,
    });
  }

  return async function handleSessionReport(req, res) {
    try {
      const body = await readJsonBody(req);
      const authHeader = req.headers["authorization"] || "";
      const token = authHeader.replace(/^Bearer\s+/i, "");
      if (token) {
        journalSessionEnd(token, body);
        metricsCollector?.reportSession?.(token, body);
      }
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, err.statusCode ?? 400, { ok: false, error: err.message });
    }
  };
}
