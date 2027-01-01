// A gateway may populate one spelling and leave zero placeholders in the
// others. Aliases describe the same tokens; never add them together.
function tokenCount(...values) {
  let count = null;
  for (let n of values) {
    if (typeof n === "string" && /^\d+$/.test(n)) n = Number(n);
    if (!Number.isSafeInteger(n) || n < 0) continue;
    if (n > 0) return n;
    count = 0;
  }
  return count;
}

// Chat and Responses input includes cache reads and writes. Keep missing
// fields distinct from reported zeros when gateways split usage over SSE.
export function tokenUsage(usage) {
  const u = usage ?? {};
  return {
    prompt: tokenCount(u.prompt_tokens, u.input_tokens),
    completion: tokenCount(u.completion_tokens, u.output_tokens),
    cached: tokenCount(u.prompt_tokens_details?.cached_tokens, u.input_tokens_details?.cached_tokens,
      u.prompt_cache_hit_tokens, u.cache_read_input_tokens, u.cached_tokens, u.cached_input_tokens),
    written: tokenCount(u.input_tokens_details?.cache_write_tokens, u.prompt_tokens_details?.cache_write_tokens,
      u.cache_creation_input_tokens, u.cache_write_input_tokens, u.cache_write_tokens),
  };
}

export function chatUsageToAnthropic(usage) {
  const { prompt, completion, cached, written } = tokenUsage(usage);
  return {
    input_tokens: Math.max(0, (prompt ?? 0) - (cached ?? 0) - (written ?? 0)),
    output_tokens: completion ?? 0,
    ...(cached != null ? { cache_read_input_tokens: cached } : {}),
    ...(written != null ? { cache_creation_input_tokens: written } : {}),
  };
}

// Preserve native details such as audio tokens when a gateway uses aliases.
export function setResponsesCacheDetails(usage, { cached, written }) {
  if (cached == null && written == null) return;
  usage.input_tokens_details = {
    ...usage.input_tokens_details,
    cached_tokens: cached ?? 0,
    ...(written != null ? { cache_write_tokens: written } : {}),
  };
}

export function anthropicUsageToOpenAI(usage) {
  if (!usage || typeof usage !== "object") return usage;
  const { prompt, completion, cached, written } = tokenUsage(usage);
  return {
    prompt_tokens: (prompt ?? 0) + (usage.prompt_tokens == null ? (cached ?? 0) + (written ?? 0) : 0),
    completion_tokens: completion ?? 0,
    ...(cached > 0 ? { cached_tokens: cached } : {}),
    ...(written > 0 ? { cache_write_input_tokens: written } : {}),
  };
}

// Within a generation the last reported value wins for each counter. Only
// a continuation starts a new generation whose counters add to the baseline.
export function mergeChatUsage(previous, next, { continuation = false } = {}) {
  if (!previous || !next) return next ?? previous;
  const before = tokenUsage(previous);
  const after = tokenUsage(next);
  const combine = (a, b) => continuation && a != null && b != null ? a + b : b ?? a;
  const prompt = combine(before.prompt, after.prompt);
  const completion = combine(before.completion, after.completion);
  const cached = combine(before.cached, after.cached);
  const written = combine(before.written, after.written);
  const oldDetails = previous.completion_tokens_details ?? previous.output_tokens_details;
  const newDetails = next.completion_tokens_details ?? next.output_tokens_details;
  const result = {
    prompt_tokens: prompt ?? 0,
    completion_tokens: completion ?? 0,
    total_tokens: (prompt ?? 0) + (completion ?? 0) || combine(previous.total_tokens, next.total_tokens) || 0,
  };
  if (cached != null) result.cached_tokens = cached;
  if (written != null) result.cache_write_input_tokens = written;
  if (oldDetails || newDetails) {
    result.completion_tokens_details = {
      ...oldDetails, ...newDetails,
      reasoning_tokens: combine(tokenCount(oldDetails?.reasoning_tokens), tokenCount(newDetails?.reasoning_tokens)) ?? 0,
    };
  }
  return result;
}
