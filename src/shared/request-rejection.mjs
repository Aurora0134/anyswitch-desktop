// Prefer a gateway's structured location. Otherwise look for the field next
// to the rejection, never in an echoed request or a list of allowed fields.
function rejectedField(message) {
  const before = /(?:\b(?:unsupported|unknown|unexpected|unrecogni[sz]ed|extra|invalid|cannot (?:specify|use)|does not support)\b|不支持|未知)\s*(?:(?:request )?(?:parameter|field|argument|key|property|keyword argument)\b|参数|字段)?\s*[:：]?\s*['"`]?([\w-]+(?:\.[\w-]+)*)/i;
  const after = /(?:^|[^\w.-])([\w-]+(?:\.[\w-]+)*)['"`]?\s+(?:is\s+)?(?:unsupported|not (?:supported|allowed|permitted)|不支持)/i;
  return (after.exec(message) ?? before.exec(message))?.[1];
}

const supportList = /\b(?:supported|allowed|valid)\s+(?:parameters?|fields?|arguments?|properties|values?)\s*[:=]|(?:^|[.;,\n])\s*(?:allowed|supported):/i;

export function rejectionDiagnostics(detail) {
  let data;
  try { data = JSON.parse(detail); } catch { data = detail; }
  const errors = data?.error ?? data?.detail ?? data;
  return (Array.isArray(errors) ? errors : [errors]).map(error => {
    const raw = typeof error === "string" ? error : error?.message ?? error?.msg;
    const message = typeof raw === "string" ? raw.split(supportList, 1)[0] : "";
    const location = Array.isArray(error?.loc) ? error.loc.filter(key => key !== "body").join(".") : null;
    const param = error?.param || location || rejectedField(message);
    return { param, message, code: error?.code };
  });
}
