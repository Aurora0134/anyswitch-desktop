import { isPlainObject, nonEmptyString, flatToolName, responseOutputText, responsesArgumentsToChat, ResponsesRequestError } from "./responses-common.mjs";

// ── request tools ───────────────────────────────────────────────────────────

function toolKey(namespace, name, kind) {
  return JSON.stringify([namespace, name, kind === "tool_search"]);
}

// Responses Lite carries declarations in the input prefix instead of tools.
// Both directions need the same declaration order for namespace aliases.
function toolDeclarations(request, input) {
  const declared = [];
  function collect(tools, path) {
    if (!Array.isArray(tools)) return;
    for (const [index, tool] of tools.entries()) {
      if (tool?.type === "tool_search" && (tool.execution ?? "server") === "server") {
        throw new ResponsesRequestError("Chat cannot execute server tool_search. Use client execution instead.", `${path}[${index}].execution`);
      }
      declared.push(tool);
    }
  }
  collect(request.tools, "tools");
  for (const [index, item] of input.entries()) {
    if (item?.type === "additional_tools") collect(item.tools, `input[${index}].tools`);
  }
  return declared;
}

function toolEntries(request) {
  const entries = new Map();
  const input = Array.isArray(request.input) ? request.input : [request.input];
  const declared = toolDeclarations(request, input);
  const canSearch = declared.some(tool => tool?.type === "tool_search" && tool.execution === "client");
  function add(tool, group, discovered) {
    if (tool?.type === "namespace") {
      if (!group && nonEmptyString(tool.name) && Array.isArray(tool.tools)) {
        for (const nested of tool.tools) add(nested, tool, discovered);
      }
      return;
    }
    const namespace = group?.name ?? (nonEmptyString(tool?.namespace) ? tool.namespace : "");
    let name = nonEmptyString(tool?.name) ? tool.name : tool?.function?.name;
    let kind = "custom";
    if (typeof tool === "string") {
      name = tool;
    } else if (tool?.type === "function") {
      kind = "function";
    } else if (tool?.type === "tool_search" && tool.execution === "client") {
      kind = name = "tool_search";
    } else if (["custom", "local_shell", "computer_use"].includes(tool?.type)) {
      if (!namespace && !name) name = tool.type;
    } else {
      return;
    }
    if (!nonEmptyString(name)) return;
    const key = toolKey(namespace, name, kind);
    const existing = entries.get(key);
    if (existing) {
      if (discovered) {
        existing.deferred = false;
        existing.groupDescription ??= group?.description;
        // A deferred declaration may omit its schema until search returns it.
        if (existing.kind === kind && isPlainObject(tool) && isPlainObject(existing.tool)) {
          existing.tool = { ...tool, ...existing.tool };
        }
      }
      return;
    }
    const deferred = canSearch && !discovered && (group?.defer_loading === true || tool.defer_loading === true);
    entries.set(key, { tool, namespace, name, kind, deferred, groupDescription: group?.description });
  }
  for (const tool of declared) add(tool, null, false);
  for (const item of input) {
    if (item?.type !== "tool_search_output" || !Array.isArray(item.tools)) continue;
    for (const tool of item.tools) add(tool, null, true);
  }
  for (const tool of allowedTools(request.tool_choice) ?? [request.tool_choice]) {
    const choice = choiceTarget(tool);
    if (!choice) continue;
    const selected = entries.get(toolKey(choice.namespace, choice.name, choice.kind));
    if (selected) selected.deferred = false;
  }
  const active = [...entries.values()].filter(entry => !entry.deferred);
  if (!active.length && request.tool_choice === "required" && declared.some(hostedWebSearch)) {
    throw new ResponsesRequestError("Chat cannot execute hosted web_search.", "tool_choice");
  }
  return active;
}

// Reserve literal function names first, regardless of declaration order. The
// request and response sides must make the same choice without splitting '__'.
function toolMap(request) {
  const entries = toolEntries(request);
  const literal = entry => !entry.namespace && entry.kind !== "tool_search";
  const used = new Set(entries.filter(literal).map(entry => entry.name));
  const aliases = new Map();
  for (const entry of entries) {
    const { namespace, name } = entry;
    if (literal(entry)) {
      entry.flatName = name;
      continue;
    }
    const base = flatToolName(namespace, name);
    let flatName = base.slice(0, 64);
    for (let index = 2; used.has(flatName); index++) {
      const suffix = `__${index}`;
      flatName = base.slice(0, 64 - suffix.length) + suffix;
    }
    used.add(flatName);
    entry.flatName = flatName;
    aliases.set(toolKey(namespace, name, entry.kind), flatName);
  }
  const lookup = (namespace, name, kind) => aliases.get(toolKey(namespace, name, kind)) ?? flatToolName(namespace, name);
  return { entries, lookup };
}

function chatTool({ tool, kind, flatName, namespace, groupDescription }) {
  if (kind === "tool_search") {
    return functionToolToChat({
      type: "function", name: flatName,
      description: tool.description ?? "Search the client's available tools before calling them.",
      parameters: tool.parameters ?? { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    });
  }
  const converted = kind === "function"
    ? functionToolToChat(tool)
    : genericCustomProxyTool(flatName, typeof tool.description === "string" ? tool.description : "", tool.format);
  converted.function.name = flatName;
  if (nonEmptyString(groupDescription)) {
    converted.function.description = [`Namespace ${namespace}: ${groupDescription}`, converted.function.description].filter(Boolean).join("\n\n");
  }
  return converted;
}

export function prepareResponseTools(body) {
  const { entries, lookup } = toolMap(body);
  // Server-executed searches can omit call_id on both history items.
  const pendingSearches = [];
  function history(item, index = 0) {
    if (item?.type === "tool_search_call") {
      const callId = item.call_id ?? item.id ?? `search_${index}`;
      if (item.call_id == null) pendingSearches.push(callId);
      return {
        type: "function_call", call_id: callId,
        name: lookup("", "tool_search", "tool_search"), arguments: responsesArgumentsToChat(item.arguments),
      };
    }
    if (item?.type === "tool_search_output") {
      const callId = item.call_id ?? pendingSearches.shift() ?? item.id ?? `search_${index}`;
      return { type: "function_call_output", call_id: callId, output: JSON.stringify({ tools: item.tools ?? [] }) };
    }
    if ((item?.type === "function_call" || item?.type === "custom_tool_call") && nonEmptyString(item.namespace) && nonEmptyString(item.name)) {
      const { namespace, ...call } = item;
      return { ...call, name: lookup(namespace, item.name) };
    }
    return item;
  }
  return {
    tools: entries.map(chatTool),
    toolChoice: responsesToolChoiceToChat(body.tool_choice, lookup),
    input: Array.isArray(body.input) ? body.input.map(history) : history(body.input),
  };
}

export function responsesToolToChatTools(tool) {
  return prepareResponseTools({ tools: [tool] }).tools;
}

function functionToolToChat(tool) {
  if (tool?.type !== "function") return null;
  if (isPlainObject(tool.function)) {
    const chatTool = { ...tool, function: { ...tool.function } };
    delete chatTool.defer_loading;
    delete chatTool.namespace;
    if (tool.strict !== undefined) {
      chatTool.function.strict ??= tool.strict;
      delete chatTool.strict;
    }
    chatTool.function.parameters = normalizeChatToolParameters(chatTool.function.parameters ?? {});
    return chatTool;
  }
  const fn = {
    name: nonEmptyString(tool.name) ? tool.name : "",
    description: tool.description ?? null,
    parameters: normalizeChatToolParameters(tool.parameters ?? {}),
  };
  if (tool.strict !== undefined) fn.strict = tool.strict;
  return { type: "function", function: fn };
}

// Freeform custom tools ride upstream as a generic function taking one raw
// text argument; the response side unwraps {"input": ...} back into text.
function genericCustomProxyTool(name, description, format) {
  const instructions = [
    description.trim() || `FREEFORM custom tool: ${name}.`,
    'Pass a JSON object {"input":"..."}. Its input string must contain the raw tool text without extra JSON encoding or Markdown fences.',
  ];
  const input = { type: "string", description: "Raw freeform input for this custom tool." };
  if (format?.type === "grammar" && nonEmptyString(format.definition)) {
    if (format.syntax === "regex") input.pattern = format.definition;
    instructions.push(`The decoded input string must follow this ${format.syntax} grammar:\n${format.definition}`);
  }
  return {
    type: "function",
    function: {
      name,
      description: instructions.join("\n\n"),
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { input },
        required: ["input"],
      },
    },
  };
}

function normalizeChatToolParameters(parameters) {
  const normalized = isPlainObject(parameters) ? { ...parameters } : {};
  // A bare $ref is already a complete schema; adding defaults would
  // manufacture siblings.
  const isBareRef = Object.keys(normalized).length === 1 && "$ref" in normalized;
  if (!isBareRef) {
    normalized.type ??= "object";
    normalized.properties ??= {};
    normalized.required ??= [];
  }
  return inlineLocalRefs(normalized);
}

// Inline local "#/$defs/<name>" refs that carry sibling keys (chat upstreams
// drop the siblings otherwise); a bare $ref stays as-is. Cycles or missing
// defs hand the root back unchanged rather than failing the request.
function inlineLocalRefs(root) {
  const defs = isPlainObject(root?.$defs) ? root.$defs : null;
  const localName = (reference) => {
    if (typeof reference !== "string" || !reference.startsWith("#/$defs/")) return null;
    const name = reference.slice("#/$defs/".length);
    return name && !name.includes("/") ? name : null;
  };
  const bareRefName = (node) => (isPlainObject(node) && Object.keys(node).length === 1 ? localName(node.$ref) : null);
  const resolveDef = (name, resolving) => {
    if (!defs || !isPlainObject(defs[name])) return null;
    if (resolving.includes(name)) throw new Error("cycle");
    resolving.push(name);
    try {
      const alias = bareRefName(defs[name]);
      return alias ? resolveDef(alias, resolving) : normalizeNode(defs[name], resolving);
    } finally {
      resolving.pop();
    }
  };
  const normalizeNode = (node, resolving) => {
    if (Array.isArray(node)) return node.map((item) => normalizeNode(item, resolving));
    if (!isPlainObject(node)) return node;
    const keys = Object.keys(node);
    if (keys.length > 1) {
      const name = localName(node.$ref);
      if (name) {
        const resolved = resolveDef(name, resolving);
        if (isPlainObject(resolved) && resolved.$ref === undefined) {
          const merged = { ...resolved };
          for (const key of keys) {
            if (key !== "$ref") merged[key] = normalizeNode(node[key], resolving);
          }
          return merged;
        }
      }
    }
    const out = {};
    for (const key of keys) out[key] = normalizeNode(node[key], resolving);
    return out;
  };
  try {
    return normalizeNode(root, []);
  } catch {
    return root;
  }
}

function allowedTools(choice) {
  return choice?.type === "allowed_tools" && Array.isArray(choice.tools) ? choice.tools : null;
}

function hostedWebSearch(tool) {
  return tool?.type === "web_search" || tool?.type === "web_search_preview";
}

function choiceTarget(choice) {
  if (choice?.type === "tool_search") return { namespace: "", name: "tool_search", kind: "tool_search" };
  if (choice?.type !== "function" && choice?.type !== "custom") return null;
  const name = nonEmptyString(choice.name) ? choice.name : choice.function?.name ?? "";
  const namespace = nonEmptyString(choice.namespace) ? choice.namespace : choice.function?.namespace ?? "";
  return { namespace, name, kind: choice.type };
}

export function responsesToolChoiceToChat(toolChoice, lookup = flatToolName) {
  function convert(choice) {
    const target = choiceTarget(choice);
    if (!target) return choice ?? undefined;
    return { type: "function", function: { name: lookup(target.namespace, target.name, target.kind) } };
  }
  // Hosted search runs on the Responses server, not as a client tool. Keep
  // any allowed client tools, never widen an empty allowlist to 'auto'.
  const allowed = allowedTools(toolChoice)?.filter(tool => !hostedWebSearch(tool));
  if (hostedWebSearch(toolChoice) || (allowed?.length === 0 && toolChoice.mode === "required")) {
    throw new ResponsesRequestError("Chat cannot execute hosted web_search.", "tool_choice");
  }
  if (allowed?.length === 0) return "none";
  if (allowed) return { type: "allowed_tools", allowed_tools: { mode: toolChoice.mode, tools: allowed.map(convert) } };
  return convert(toolChoice);
}

// ── response context ────────────────────────────────────────────────────────

// ctx is the original Responses request or { request: <that body> }.
export function normalizeContext(ctx) {
  const request = isPlainObject(ctx?.request) ? ctx.request : isPlainObject(ctx) ? ctx : {};
  const customTools = new Set();
  const namespacedTools = new Map();
  let toolSearchName;
  for (const { namespace, name, kind, flatName } of toolMap(request).entries) {
    if (namespace) namespacedTools.set(flatName, { namespace, name, kind });
    if (kind === "custom") customTools.add(flatName);
    if (kind === "tool_search") toolSearchName = flatName;
  }
  return {
    request,
    customTools,
    hasCustomTools: customTools.size > 0,
    namespacedTools,
    hasNamespaceTools: namespacedTools.size > 0,
    toolSearchName,
    hasToolSearch: !!toolSearchName,
  };
}

export function reconstructCustomToolInput(argumentsText) {
  try {
    const parsed = JSON.parse(argumentsText);
    if (isPlainObject(parsed) && parsed.input !== undefined) return responseOutputText(parsed.input);
  } catch {
    // not JSON — the raw text is the input
  }
  return argumentsText;
}

export function responseToolTarget(context, name) {
  if (name && name === context.toolSearchName) return { name: "tool_search", namespace: "", kind: "tool_search" };
  const namespaced = context.namespacedTools?.get(name);
  if (namespaced) return namespaced;
  return { name, namespace: "", kind: context.customTools.has(name) ? "custom" : "function" };
}

export function responseToolCallItem(callId, name, argumentsText, context) {
  const target = responseToolTarget(context, name);
  const namespace = target.namespace ? { namespace: target.namespace } : {};
  if (target.kind === "tool_search") {
    return {
      id: `ts_${callId}`,
      type: "tool_search_call",
      execution: "client",
      call_id: callId,
      arguments: JSON.parse(responsesArgumentsToChat(argumentsText)),
      status: "completed",
    };
  }
  if (target.kind === "custom") {
    return {
      id: `ctc_${callId}`,
      type: "custom_tool_call",
      status: "completed",
      call_id: callId,
      name: target.name,
      ...namespace,
      input: reconstructCustomToolInput(argumentsText),
    };
  }
  return {
    id: `fc_${callId}`,
    type: "function_call",
    status: "completed",
    call_id: callId,
    name: target.name,
    ...namespace,
    arguments: argumentsText,
  };
}
