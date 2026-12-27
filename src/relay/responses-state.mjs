import { createHash, randomUUID } from "node:crypto";
import { ResponsesRequestError } from "./responses-common.mjs";
import { limitResolvedHistory } from "./request-body.mjs";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_TURNS = 64;
const TTL_MS = 10 * 60_000;

function itemsOf(input) {
  if (typeof input === "string") return [{ role: "user", content: input }];
  return Array.isArray(input) ? input : input == null ? [] : [input];
}

// The upstream sees Chat only. Keep resolved inputs and completed outputs
// in this server's memory, never instructions, credentials or whole requests.
// Serialized snapshots also isolate an old turn from later image eviction.
export class ResponsesState {
  turns = new Map();
  bytes = 0;

  forget(id) {
    const entry = this.turns.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.bytes -= entry.bytes;
    this.turns.delete(id);
  }

  clear() {
    for (const id of this.turns.keys()) this.forget(id);
  }

  save(scope, input, response) {
    const history = Buffer.from(JSON.stringify(itemsOf(input)));
    let bytes = history.length;
    const output = [];
    for (const item of response.output) {
      const data = Buffer.from(JSON.stringify(item));
      bytes += data.length;
      if (bytes > MAX_BYTES) return;
      output.push({ id: item.id, data });
    }
    if (bytes > MAX_BYTES) return;
    const id = response.id;
    this.forget(id);
    while (this.turns.size >= MAX_TURNS || this.bytes + bytes > MAX_BYTES) {
      this.forget(this.turns.keys().next().value);
    }
    const timer = setTimeout(() => this.forget(id), TTL_MS).unref();
    this.turns.set(id, { scope, history, output, bytes, timer });
    this.bytes += bytes;
  }

  resolve(body, scope, compact, logger) {
    const prior = this.turns.get(body.previous_response_id);
    const input = [];
    if (body.previous_response_id != null) {
      if (!prior || prior.scope !== scope) {
        throw new ResponsesRequestError("Previous response unavailable. Resend the full history.", "previous_response_id");
      }
      for (const item of JSON.parse(prior.history)) input.push(item);
      for (const item of prior.output) input.push(JSON.parse(item.data));
    }
    let expanded = 0;
    const items = itemsOf(body.input);
    for (const [index, item] of items.entries()) {
      if (item?.type !== "item_reference") {
        input.push(item);
        continue;
      }
      let match;
      for (const turn of this.turns.values()) {
        if (turn.scope !== scope) continue;
        const hit = turn.output.find(part => part.id === item.id);
        if (!hit) continue;
        if (match && !match.equals(hit.data)) {
          throw new ResponsesRequestError("Ambiguous item reference. Resend its full contents.", `input[${index}]`);
        }
        match = hit.data;
      }
      if (!match) throw new ResponsesRequestError("Referenced item unavailable. Resend its full contents.", `input[${index}]`);
      expanded += match.length;
      if (expanded > MAX_BYTES) throw new ResponsesRequestError("Too many referenced items. Shorten the history.", "input");
      input.push(JSON.parse(match));
    }
    return limitResolvedHistory({ ...body, input }, compact, logger);
  }

  prepare(body, { presented, route, agent, instance, compact, logger }) {
    const referenced = body.previous_response_id != null || itemsOf(body.input).some(item => item?.type === "item_reference");
    if (!referenced && body.store === false) return { request: body };
    const scope = createHash("sha256").update(JSON.stringify([presented, route, body.model, agent, instance, body.prompt_cache_key])).digest("hex");
    const request = referenced ? this.resolve(body, scope, compact, logger) : body;
    const ctx = { request };
    if (body.store !== false) {
      ctx.responseId = `resp_${randomUUID().replaceAll("-", "")}`;
      ctx.onCompleted = response => this.save(scope, request.input, response);
    }
    return ctx;
  }
}
