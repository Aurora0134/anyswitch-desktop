// Remember only the native scalar a managed selection can displace. When a
// client rewrites its own config, edits outside these fields always win.
const fields = {
  codex: { key: "model", managed: value => value.includes("~") },
  kimi: { key: "default_model", managed: value => /^_[^/]+\//.test(value) },
  secondary: { key: "default_model", section: "secondary_model", managed: value => /^_[^/]+\//.test(value) },
  grok: { key: "default", section: "models", managed: value => value.startsWith("anyswitch-") },
};

function field(lines, key, section) {
  let active = !section;
  const assignment = new RegExp("^\\s*(?:" + key + "|'" + key + "'|\"" + key + "\")\\s*=\\s*");
  for (const [index, line] of lines.entries()) {
    if (/^\s*\[/.test(line)) {
      if (active) break;
      active = line.replace(/\s*(?:#.*)?$/, "").trim() === "[" + section + "]";
    } else if (active && assignment.test(line)) {
      return { index, raw: line.replace(assignment, "") };
    }
  }
  return null;
}

function selection(agent, text, previous) {
  const lines = text.split(/\r?\n/);
  const { key, section, managed } = fields[agent];
  const item = field(lines, key, section);
  const value = item?.raw.match(/^(["'])([^'"]+)\1\s*(?:#.*)?$/)?.[2];
  // Bare Codex aliases (auto and virtual models) are managed only while our
  // provider/catalog is active. Never infer ownership from a bare name alone.
  const codexManaged = agent === "codex" && (
    /^["']anyswitch-/.test(field(lines, "model_provider")?.raw ?? "") ||
    /^["']model-catalogs[\\/]anyswitch-models\.json["']/.test(field(lines, "model_catalog_json")?.raw ?? "") ||
    /^\s*\[model_providers\.["']?anyswitch-/m.test(text)
  );
  const kimiManaged = previous.providers.length > 0 || /^\s*\[(providers|models)\."?_/m.test(text);
  const ours = value && (agent !== "codex" ? managed(value) && (agent === "grok" || kimiManaged) :
    (codexManaged || previous.providers.length > 0) &&
      (managed(value) || (Array.isArray(previous.aliases) && previous.aliases.includes(value))));
  return { item, value, ours, lines };
}

export function nativeModelState(agent, text, previous, merged) {
  const { value, ours } = selection(agent, text, previous);
  const state = {};
  if (ours && previous.nativeModel) state.nativeModel = previous.nativeModel;
  if (value && !ours) state.nativeModel = value;
  if (agent === "codex" && merged.catalogPointer === "ours") {
    const aliases = [...merged.catalogModels.keys()].filter(key => !key.includes("~") && key !== state.nativeModel);
    if (aliases.length || state.nativeModel) state.aliases = aliases;
  }
  if (agent === "kimi") {
    const secondary = selection("secondary", text, previous);
    const native = secondary.ours ? previous.secondary : secondary.value;
    if (native) state.secondary = native;
    const status = merged.thinking?.status;
    if (status === "updated" || status === "added") state.thinking = status;
    else if (previous.thinking) state.thinking = previous.thinking;
  }
  return state;
}

export function restoreNativeModel(agent, text, previous) {
  if (agent === "kimi") text = restoreNativeModel("secondary", text, { ...previous, nativeModel: previous.secondary });
  const { item, value, ours, lines } = selection(agent, text, previous);
  if (ours) {
    const native = previous.nativeModel;
    if (typeof native === "string" && native && !/["'\\\r\n]/.test(native)) {
      const prefix = lines[item.index].slice(0, -item.raw.length);
      lines[item.index] = prefix + item.raw[0] + native + item.raw.slice(value.length + 1);
    } else {
      lines.splice(item.index, 1);
    }
  }
  if (agent === "kimi" && previous.thinking) {
    const enabled = field(lines, "enabled", "thinking");
    if (/^true\s*(?:#.*)?$/.test(enabled?.raw ?? "")) {
      if (previous.thinking === "added") lines.splice(enabled.index, 1);
      if (previous.thinking === "updated") lines[enabled.index] = lines[enabled.index].replace(/(=\s*)true/, "$1false");
    }
  }
  if (!ours && !(agent === "kimi" && previous.thinking)) return text;
  return lines.join(text.includes("\r\n") ? "\r\n" : "\n");
}
