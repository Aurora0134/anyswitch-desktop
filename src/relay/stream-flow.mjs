// Downstream failures are terminal cancellations. They must never reach the
// upstream retry / continuation policy, including failures writing its tail.
export class DownstreamClosed extends Error {}

// Diagnostics only on a terminal resource fault. Never log payloads.
export function memoryContext(res) {
  const { heapUsed, external, rss } = process.memoryUsage();
  return `pid=${process.pid} heap=${heapUsed} external=${external} rss=${rss} queued=${res.writableLength ?? 0}`;
}

function waitForDrain(res, { signal, logger, drainTimeoutMs = 60_000 }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      logger?.warn?.(`relay downstream stalled for ${drainTimeoutMs}ms, ${memoryContext(res)}`);
      closed();
    }, drainTimeoutMs);
    function cleanup() {
      clearTimeout(timer);
      res.off("drain", drained);
      res.off("close", closed);
      res.off("error", closed);
      signal?.removeEventListener("abort", closed);
    }
    function drained() { cleanup(); resolve(); }
    function closed() { cleanup(); reject(new DownstreamClosed()); }
    res.once("drain", drained);
    res.once("close", closed);
    res.once("error", closed);
    signal?.addEventListener("abort", closed, { once: true });
    if (signal?.aborted || res.destroyed || res.writableEnded) closed();
  });
}

// Divide a large SSE frame into transport writes without inserting separators
// or splitting a UTF-16 surrogate pair. One oversized write can swamp a socket
// even if the caller waits for drain immediately afterwards.
export async function writeStream(res, text, options) {
  const { signal } = options;
  for (let start = 0; start < text.length;) {
    if (signal?.aborted || res.destroyed || res.writableEnded) throw new DownstreamClosed();
    let end = Math.min(start + 16 * 1024, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    let ready;
    try {
      ready = res.write(text.slice(start, end));
    } catch (cause) {
      throw new DownstreamClosed("client write failed", { cause });
    }
    if (ready === false) await waitForDrain(res, options);
    start = end;
  }
}

// Time only the pending upstream read. Time spent waiting on the client
// belongs to the independent drain deadline. Drop listeners on every exit.
export function readStream(reader, iterator, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`upstream stream idle for ${timeoutMs}ms`));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    function abort() {
      cleanup();
      reject(new DownstreamClosed());
    }
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      Promise.resolve(reader ? reader.read() : iterator.next()).then(
        part => { cleanup(); resolve(part); },
        err => { cleanup(); reject(err); },
      );
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}

// Terminal frames outside the pipe (e.g. a failed continuation) use the
// same flow control. The request's final status has already been recorded.
export async function endStream(res, text, abortController, logger) {
  try {
    await writeStream(res, text, { signal: abortController?.signal, logger });
    res.end();
  } catch (err) {
    if (!(err instanceof DownstreamClosed)) throw err;
    if (!res.destroyed) res.destroy();
  }
}
