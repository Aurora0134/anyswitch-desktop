import { isPlainObject, nonEmptyString, flatToolName, responseOutputText } from "./responses-common.mjs";

// ── request tools ───────────────────────────────────────────────────────────

function namespaceNestedToolKind(tool) {
  if (typeof tool === "string") return "custom";
  switch (tool?.type) {
    case "function":
      return "function";
    case "custom":
    case "web_search":
    case "local_shell":
    case "computer_use":
      return "custom";
    default:
      return null;
  }
}

function namespaceToolEntries(tool) {
  if (!isPlainObject(tool) || tool.type !== "namespace" || !nonEmptyString(tool.name) || !Array.isArray(tool.tools)) {
    return [];
  }
  const entries = [];
  for (const nested of tool.tools) {
    const name = typeof nested === "string"
      ? nested
      : nonEmptyString(nested?.name)
        ? nested.name
        : nonEmptyString(nested?.function?.name)
          ? nested.function.name
          : "";
    const kind = namespaceNestedToolKind(nested);
    if (!name || !kind) continue;
    entries.push({ namespace: tool.name, name, flatName: flatToolName(tool.name, name), tool: nested, kind });
  }
  return entries;
}

export function responsesToolToChatTools(tool) {
  if (typeof tool === "string") return tool ? [genericCustomProxyTool(tool, "")] : [];
  switch (tool?.type) {
    case "function": {
      const chatTool = functionToolToChat(tool);
      return chatTool ? [chatTool] : [];
    }
    case "custom":
    case "web_search":
    case "local_shell":
    case "computer_use": {
      const name = nonEmptyString(tool.name) ? tool.name : tool.type;
      return [genericCustomProxyTool(name, typeof tool.description === "string" ? tool.description : "")];
    }
    case "namespace": {
      const tools = [];
      for (const entry of namespaceToolEntries(tool)) {
        if (entry.kind === "function") {
          const renamed = { ...entry.tool, name: entry.flatName };
          if (isPlainObject(entry.tool.function)) {
            renamed.function = { ...entry.tool.function, name: entry.flatName };
          }
          const chatTool = functionToolToChat(renamed);
          if (chatTool) tools.push(chatTool);
          continue;
        }
        const description = typeof entry.tool.description === "string" ? entry.tool.description : "";
        tools.push(genericCustomProxyTool(entry.flatName, description));
      }
      return tools;
    }
    default:
      return [];
  }
}

function functionToolToChat(tool) {
  if (tool?.type !== "function") return null;
  if (isPlainObject(tool.function)) {
    const chatTool = { ...tool, function: { ...tool.function } };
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
function genericCustomProxyTool(name, description) {
  return {
    type: "function",
    function: {
      name,
      description: description.trim().length === 0
        ? `FREEFORM custom tool: ${name}. Put only the tool input text here.`
        : `${description.trim()}\n\nThis is a FREEFORM tool. Do not wrap the input in JSON or markdown.`,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { input: { type: "string", description: "Raw freeform input for this custom tool." } },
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

export function responsesToolChoiceToChat(toolChoice) {
  if (toolChoice === undefined || toolChoice === null) return undefined;
  if (isPlainObject(toolChoice) && (toolChoice.type === "function" || toolChoice.type === "custom")) {
    const name = nonEmptyString(toolChoice.name) ? toolChoice.name : nonEmptyString(toolChoice.function?.name) ? toolChoice.function.name : "";
    const namespace = nonEmptyString(toolChoice.namespace) ? toolChoice.namespace : nonEmptyString(toolChoice.function?.namespace) ? toolChoice.function.namespace : "";
    return { type: "function", function: { name: flatToolName(namespace, name) } };
  }
  return toolChoice;
}

// ── response context ────────────────────────────────────────────────────────

// The response side needs two things from the original request: which tool
// names are freeform custom proxies (their {"input": ...} arguments unwrap
// back into text), and the fields echoed onto the response object. `ctx`
// everywhere below is either the original Responses request body or
// { request: <that body> }.
export function normalizeContext(ctx) {
  const request = isPlainObject(ctx?.request) ? ctx.request : isPlainObject(ctx) ? ctx : {};
  const customTools = new Set();
  const namespacedTools = new Map();
  if (Array.isArray(request.tools)) {
    for (const tool of request.tools) {
      if (typeof tool === "string") {
        if (tool) customTools.add(tool);
        continue;
      }
      if (tool?.type === "custom" || tool?.type === "web_search" || tool?.type === "local_shell" || tool?.type === "computer_use") {
        customTools.add(nonEmptyString(tool.name) ? tool.name : tool.type);
        continue;
      }
      if (tool?.type === "namespace") {
        for (const entry of namespaceToolEntries(tool)) {
          namespacedTools.set(entry.flatName, { namespace: entry.namespace, name: entry.name, kind: entry.kind });
          if (entry.kind === "custom") customTools.add(entry.flatName);
        }
      }
    }
  }
  return {
    request,
    customTools,
    hasCustomTools: customTools.size > 0,
    namespacedTools,
    hasNamespaceTools: namespacedTools.size > 0,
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
  const namespaced = context.namespacedTools?.get(name);
  if (namespaced) return namespaced;
  return { name, namespace: "", kind: context.customTools.has(name) ? "custom" : "function" };
}

export function responseToolCallItem(callId, name, argumentsText, context) {
  const target = responseToolTarget(context, name);
  const namespace = target.namespace ? { namespace: target.namespace } : {};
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
