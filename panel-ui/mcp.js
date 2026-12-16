// MCP uses the same navigation, modals, context menu and API client as Skills and presets.
window.createMcpTab = function createMcpTab({ api, toast, escapeHtml: esc, showSkillsModal, popSkillsContextMenu, revealStackedDetail }) {

  const $ = id => document.getElementById(id);
  const ui = id => $("mcp" + id);
  const save = (key, value) => { try { localStorage.setItem("panel-mcp-" + key, value); } catch {} };
  const read = key => { try { return localStorage.getItem("panel-mcp-" + key); } catch { return null; } };
  const badge = (label, tone = "neutral") => `<span class="badge badge-${tone}">${esc(label)}</span>`;
  const btn = (act, label, style = "", attr = "") => `<button type="button" class="btn ${style}" data-act="${act}" ${attr}>${label}</button>`;
  const note = text => `<div class="skills-detail-relpath">${esc(text)}</div>`;
  const hint = text => `<div class="empty-hint">${esc(text)}</div>`;
  const message = e => e.code || e.message || "操作失败";
  const post = (action, body, signal) => api("POST", "/api/mcp/" + action, { revision: data.revision, ...body }, signal);
  const status = { connected: "连接成功", auth: "需要认证", timeout: "检测超时", invalid: "响应无效",
    start: "启动失败或进程已退出", failed: "连接失败", cancelled: "检测已取消", testing: "检测中…" };
  let data = { servers: [], endpoints: [], failures: [], local: [] };
  let agentMode = read("mode") === "agents", agent = read("agent") || "";
  let expanded = read("fold") === "open", busy = false, epoch = 0, dragging, focus;
  const selected = new Set(), results = new Map();
  let probeController;
  const current = () => data.servers.find(s => s.id === focus);
  const endpoint = id => data.endpoints.find(ep => ep.id === id);
  const relevant = id => !agentMode || agent === id;
  const label = id => endpoint(id)?.label || id;
  const owned = s => Object.entries(s.links).filter(([id]) => relevant(id));
  const issues = link => link.conflict || link.error;
  const localRows = () => data.local.filter(item => relevant(item.agent));
  function visible() {
    const filter = ui("Filter").value.toLowerCase().trim();
    return data.servers.filter(s => (!agentMode || s.links[agent]) &&
      [s.name, s.description, s.tags, s.info.type, s.info.address].join(" ").toLowerCase().includes(filter));
  }
  function select(id) {
    selected.clear();
    if (id) selected.add(id);
    focus = id;
  }
  function render() {
    if (!endpoint(agent)) agent = data.endpoints[0]?.id || "";
    ui("Agent").innerHTML = data.endpoints.map(ep => `<option value="${ep.id}">${esc(ep.label)}</option>`).join("");
    ui("Agent").value = agent;
    ui("AgentRow").hidden = !agentMode;
    ui("Mode").querySelectorAll("button").forEach(b => {
      const on = (b.dataset.mcpMode === "agents") === agentMode;
      b.setAttribute("aria-checked", String(on));
      b.setAttribute("aria-pressed", String(on));
    });
    ui("Add").textContent = agentMode ? "添加已有" : "新增服务器";
    ui("Add").disabled = agentMode && (!agent || !!endpoint(agent)?.error);
    const rows = visible();
    const ids = new Set(rows.map(s => s.id));
    for (const id of selected) if (!ids.has(id)) selected.delete(id);
    if (!selected.has(focus)) focus = [...selected].at(-1);
    if (!focus) select(rows[0]?.id);
    ui("Count").textContent = rows.length;
    const mult = selected.size > 1;
    ui("Selection").hidden = !mult;
    ui("Selection").innerHTML = mult ? `已选 ${selected.size} 项 ` + (agentMode
      ? btn("disableMany", "批量停用", "btn-mini btn-warn")
      : btn("pauseMany", "停用", "btn-mini") + btn("resumeMany", "恢复", "btn-mini") + btn("removeMany", "删除", "btn-mini btn-danger")) : "";
    ui("List").innerHTML = rows.map(s => {
      const links = owned(s);
      const count = links.filter(([, l]) => l.enabled).length;
      const info = !s.enabled ? badge("已停用") : agentMode
        ? badge(s.links[agent].active ? "已配置" : "未启用", s.links[agent].active ? "ok" : "neutral")
        : badge(count ? count + " 个 Agent" : "未分配", count ? "ok" : "neutral");
      return `<button type="button" class="skills-list-row${selected.has(s.id) ? " selected" : ""}" data-id="${esc(s.id)}"
        draggable="${!agentMode && !ui("Filter").value && !mult}" aria-pressed="${selected.has(s.id)}">
        <span class="skills-list-line1"><span class="skills-list-name">${esc(s.name)}</span>
          <span class="skills-ep-dots">${links.some(([, l]) => issues(l)) ? badge("待处理", "warn") : ""}${info}</span></span>
        <span class="skills-list-desc">${esc([s.info.type, s.tags, s.description || s.info.address].filter(Boolean).join(" · "))}</span>
      </button>`;
    }).join("") || hint(ui("Filter").value ? "没有符合条件的服务器" : agentMode ? "可从服务器库添加已有配置" : "新增服务器或从本机导入已有配置");
    renderDetail();
    renderIssues();
  }

  function summary(info) {
    if (!info) return "未找到该配置";
    return [info.address, info.args ? info.args + " 个参数" : "", info.fields.length ? info.fields.join("、") + " · 值已隐藏" : ""]
      .filter(Boolean).join(" · ");
  }
  function renderDetail() {
    const s = current();
    ui("Type").innerHTML = s ? badge(s.info.type === "http" ? "Streamable HTTP" : s.info.type) : "";
    if (!s) { ui("DetailBody").innerHTML = hint("选择服务器，查看连接配置和 Agent 分配"); return; }
    const buttons = agentMode ? "" : btn("edit", "编辑") + btn("pause", s.enabled ? "停用" : "恢复") + btn("remove", "删除", "btn-danger");
    const controls = data.endpoints.filter(ep => relevant(ep.id)).map(ep => {
      const link = s.links[ep.id], error = link?.error || ep.error;
      const native = !link && data.local.some(r => r.name === s.name && r.agent === ep.id);
      const warning = error || (link?.conflict ? "本机已修改" : native ? "本机已有" : "");
      const tag = warning ? badge(error ? "无法同步" : warning, "warn") :
        badge(link?.active ? "已配置" : !s.enabled && link?.enabled ? "已暂停" : "未配置", link?.active ? "ok" : "neutral");
      const key = link?.key && link.key !== s.name ? " · " + link.key : "";
      const ctl = link?.conflict || (error && link) ? btn("diff", "处理", "btn-mini", `data-ep="${ep.id}"`)
        : native ? btn("import", "导入", "btn-mini")
        : `<label class="toggle"><input type="checkbox" aria-label="${esc(ep.label)}" data-target="${ep.id}"
          ${link?.enabled ? "checked" : ""} ${!s.enabled || error || busy ? "disabled" : ""}><span class="slider"></span></label>`;
      return `<div class="skills-skill-row"><div><span class="skills-skill-name">${esc(ep.label + key)} ${tag}</span>
        ${note(error || ep.path)}</div>${ctl}</div>`;
    }).join("");
    const result = results.get(s.id);
    ui("DetailBody").innerHTML = `<div class="skills-detail-head"><div class="skills-detail-name">${esc(s.name)}</div>
      <div class="skills-detail-actions">${buttons}</div></div>
      <div class="skills-detail-desc">${esc([s.tags, s.description].filter(Boolean).join(" · "))}</div>
      <div class="mcp-summary">${note(s.info.type === "stdio" ? "启动命令" : "服务地址")}${esc(summary(s.info))}</div>
      <div class="skills-group-title-row">${result ? badge(status[result], result === "connected" ? "ok" : "warn") : note("尚未检测连接")}
        ${btn("test", "检测连接", "btn-mini", probeController ? "disabled" : "")}</div>
      <div class="skills-group-title">配置到 Agent</div>${controls || hint("未检测到可用的 Agent")}
      ${note(s.enabled ? "已配置表示已写入。运行中的客户端可能需要重新加载。" : "服务器已停用，恢复后按原分配重新写入。")}`;
  }

  function renderIssues() {
    const local = localRows();
    const rows = data.failures.filter(f => relevant(f.agent)).map(f =>
      `<div class="skills-skill-row"><span>${esc(label(f.agent))} · ${esc(f.name || "")} ${esc(f.error)}</span></div>`);
    for (const s of data.servers) for (const [id, link] of owned(s)) {
      if (issues(link)) rows.push(`<div class="skills-skill-row"><span>${esc(s.name)} · ${esc(label(id))} ${esc(link.error || "配置有差异")}</span>
        ${btn("diff", "处理", "btn-mini", `data-server="${esc(s.id)}" data-ep="${esc(id)}"`)}</div>`);
    }
    const count = rows.length + local.length;
    if (local.length) rows.unshift(`<div class="skills-skill-row"><span>发现 ${local.length} 条未托管的配置</span>${btn("import", "选择导入", "btn-mini")}</div>`);
    ui("IssueCount").textContent = count;
    ui("IssueCount").hidden = !count;
    ui("Fold").textContent = expanded ? "收起 ▴" : "展开 ▾";
    ui("Fold").setAttribute("aria-expanded", String(expanded));
    ui("Issues").classList.toggle("folded", !expanded);
    ui("IssueBody").hidden = !expanded;
    ui("IssueBody").innerHTML = rows.join("") || hint("暂无待处理项");
  }

  async function refresh() {
    if (busy) return;
    const seq = ++epoch;
    try {
      const next = await api("GET", "/api/mcp/state");
      if (seq === epoch) { data = next; render(); }
    } catch (e) { toast(message(e), true); }
  }
  async function change(action, payload) {
    if (busy) throw new Error("请等待当前操作完成");
    busy = true; epoch++;
    try {
      data = await post(action, payload);
      if (data.focus) { ui("Filter").value = ""; select(data.focus); }
      if (action === "edit") results.delete(payload.id);
    } finally { busy = false; render(); }
  }
  function dialog(title, html, confirmText, fn, options = {}) {
    const revision = data.revision;
    showSkillsModal({ title, wide: true, ...options, confirmText,
      bodyHtml: `<div class="mcp-stack" id="mcpDialog">${html}<div class="mcp-err" role="alert" id="mcpError"></div></div>`,
      onConfirm: async () => {
        try {
          if (data.revision !== revision) throw new Error("配置已变化，请关闭后重新打开");
          return await fn();
        } catch (e) { ui("Error").textContent = message(e); return false; }
      },
    });
  }
  const sensitive = "客户端可能自动运行本地命令，并以明文保存参数、环境变量和请求头。仅启用来自可信来源的配置。";
  function toggle(ids, target, enabled) {
    renderDetail();
    const names = ids.map(id => data.servers.find(s => s.id === id).name);
    const apply = () => change("toggle", { ids, agent: target, enabled });
    if (!enabled && ids.length === 1) return apply().catch(e => toast(message(e), true));
    dialog((enabled ? "配置到 " : "从以下 Agent 撤下 · ") + label(target),
      `<div>${esc(names.join("、"))}</div>${enabled ? esc(sensitive) : ""}`, enabled ? "写入配置" : "撤下", apply);
  }
  function enable(ids, enabled) {
    dialog(enabled ? "恢复服务器" : "停用服务器", enabled ? esc(sensitive) : "从所有关联 Agent 撤下配置，保留分配关系。",
      enabled ? "恢复" : "停用", () => change("enable", { ids, enabled }));
  }
  function remove(ids) {
    const names = data.servers.filter(s => ids.includes(s.id)).map(s => s.name);
    dialog("删除服务器", `<div>将从服务器库移除 ${ids.length} 项。未勾选时保留客户端现有配置。</div>
      <div class="mcp-summary">${esc(names.join("、"))}</div>
      <label class="mcp-check"><input type="checkbox" id="mcpWithdraw">同时撤下已托管的客户端配置</label>`,
      "删除", () => change("delete", { ids, withdraw: ui("Withdraw").checked }), { danger: true });
  }
  async function diff(s, id) {
    const link = s.links[id];
    let changed = [];
    if (!link.error) {
      const result = await post("diff", { id: s.id, agent: id, hash: link.hash });
      if (!data.servers.includes(s) || ui("View").hidden) return;
      changed = result.changed;
    }
    dialog("配置差异 · " + label(id), `<strong>${esc(s.name)}</strong>
      <div>服务器库<div class="mcp-summary">${esc(summary(s.info))}</div></div>
      <div>本机配置<div class="mcp-summary">${esc(link.error || summary(link.info))}</div></div>
      ${changed.length ? badge("变化项 · " + changed.join("、"), "warn") : ""}
      ${note("参数和凭据已隐藏。仅处理当前 Agent。")}
      <label>处理方式<select class="skills-path-input" id="mcpResolution"><option value="detach">保留本机配置，解除托管</option>
      ${link.error ? "" : `<option value="overwrite">${s.enabled && link.enabled ? "用库中配置覆盖本机" : "撤下本机配置"}</option>`}</select></label>`,
      "确认处理", () => change("resolve", { id: s.id, agent: id, hash: link.hash, mode: ui("Resolution").value }));
  }

  function choose() {
    const rows = data.servers.filter(s => !s.links[agent]?.enabled && s.enabled);
    if (!rows.length) return toast("没有可添加的服务器");
    dialog("添加到 " + label(agent), rows.map(s => `<label class="mcp-check"><input type="checkbox" name="mcpExisting" value="${esc(s.id)}">
      ${esc(s.name)} · ${esc(summary(s.info))}</label>`).join("") + note(sensitive), "添加", () => {
      const ids = [...document.querySelectorAll('[name="mcpExisting"]:checked')].map(b => b.value);
      if (!ids.length) throw new Error("请至少选择一项");
      return change("toggle", { ids, agent, enabled: true });
    });
  }
  function importLocal() {
    const rows = localRows();
    if (!rows.length) return toast("未发现可导入的本机配置");
    const digests = new Map();
    dialog("从本机导入", `<div>只将所选配置纳入管理，保留各端启停状态。同名同配置会合并。</div>` +
      rows.map((r, i) => {
        const clash = r.match === "different" || (digests.has(r.name) && digests.get(r.name) !== r.digest);
        digests.set(r.name, r.digest);
        return `<div class="mcp-pick"><label class="mcp-check"><input type="checkbox" data-index="${i}">
          ${esc(label(r.agent))} · ${esc(r.name)} ${badge(clash ? "同名不同配置" : r.active ? "已启用" : "已停用", clash ? "warn" : "neutral")}</label>
          ${note(r.info.type + " · " + summary(r.info))}
          <input class="skills-path-input" aria-label="库内名称" id="mcpAlias${i}" value="${esc(clash ? r.name + "-" + r.agent : r.name)}"></div>`;
      }).join(""), "导入所选", () => {
      const items = [...ui("Dialog").querySelectorAll("[data-index]:checked")].map(el => {
        const i = Number(el.dataset.index);
        const { agent, name, hash } = rows[i];
        return { agent, name, hash, alias: ui("Alias" + i).value.trim() };
      });
      if (!items.length) throw new Error("请至少选择一项");
      return change("import", { items });
    });
  }

  function parseJson(text) {
    try { return JSON.parse(text); } catch { throw new Error("JSON 格式不正确，请检查引号和逗号"); }
  }
  function fromJson(text, name) {
    const obj = parseJson(text);
    if (!obj || Array.isArray(obj) || typeof obj !== "object") throw new Error("请输入服务器配置对象");
    const group = obj.mcpServers ?? obj.mcp_servers ?? obj.mcp;
    const list = group ? Object.entries(group) : [[name, obj]];
    if (!list.length || list.some(([key, value]) => !key || !value || Array.isArray(value) || typeof value !== "object")) {
      throw new Error("请填写服务器名称并检查配置");
    }
    return list.map(([key, spec]) => ({ name: key, spec }));
  }
  const pretty = value => JSON.stringify(value, null, 2);
  const input = (key, label, value = "", props = "") => `<label>${label}<input id="mcp${key}" class="skills-path-input"
    value="${esc(value)}" autocomplete="off" spellcheck="false" ${props}></label>`;
  const area = (key, label, value, rows = 3) => `<label>${label}<textarea class="skills-path-input" id="mcp${key}" rows="${rows}"
    spellcheck="false">${esc(value)}</textarea></label>`;
  function editor(s, initial = { type: "stdio" }) {
    let jsonMode = false;
    const locked = s && Object.keys(s.links).length;
    const name = () => ui("Name").value.trim();
    const linked = s ? Object.keys(s.links).filter(id => s.links[id].enabled).map(label) : [];
    const body = `<div class="seg-switch mcp-seg"><button type="button" class="seg-switch-btn" id="mcpFormTab" aria-checked="true">表单</button>
      <button type="button" class="seg-switch-btn" id="mcpJsonTab" aria-checked="false">JSON</button></div>
      <div class="mcp-columns">${input("Name","服务器名称",s?.name,locked ? "readonly" : "")}${input("Tags","标签",s?.tags)}</div>
      ${input("Desc","描述",s?.description)}
      <div class="mcp-stack" id="mcpForm"></div>
      <div class="mcp-stack" id="mcpJsonBox" hidden>${area("JSON","支持单个配置对象或包含多台服务器的 mcpServers 对象","",11)}
        <div id="mcpPreview"></div></div>
      <div class="mcp-warn">${linked.length ? "关联的 Agent · " + esc(linked.join("、")) + "。保存将同步已启用的配置。" : "仅保存到服务器库。"}
        ${esc(sensitive)}</div>`;
    function fill(spec) {
      const { type, command, args, cwd, env, headers, url, environment, transport, http_headers, ...extra } = spec;
      const kind = type || transport || (url ? "http" : "stdio");
      ui("Form").innerHTML = `<label>传输方式<select id="mcpTransport" class="skills-path-input">
        <option value="stdio">stdio · 本地命令</option><option value="http">Streamable HTTP</option><option value="sse">SSE</option></select></label>
        <div class="mcp-stack" id="mcpLocal"><div class="mcp-columns">
          ${input("Command","启动命令",Array.isArray(command) ? command[0] : command,'placeholder="npx"')}
          ${input("Cwd","工作目录（可选）",cwd)}</div>
          ${area("Args","参数（JSON 字符串数组）",pretty(args || (Array.isArray(command) ? command.slice(1) : [])))}
          ${area("Env","环境变量（JSON 对象）",pretty(env || environment || {}))}</div>
        <div class="mcp-stack" id="mcpRemote">${input("Url","服务器地址",url,'placeholder="https://example.com/mcp"')}
          ${area("Headers","请求头（JSON 对象）",pretty(headers || http_headers || {}))}</div>
        <details ${Object.keys(extra).length ? "open" : ""}><summary>高级选项</summary>
          ${area("Extra",'扩展配置（例如 {"overrides":{"codex":{"tool_timeout_sec":60}}}）',pretty(extra),4)}
          ${note("使用 overrides 按 Agent 设置原生字段。支持 bearer_token_env_var 等 Codex 凭据引用。")}</details>`;
      const select = ui("Transport");
      select.value = kind === "local" ? "stdio" : kind === "remote" || kind === "streamable-http" ? "http" : kind;
      select.onchange = () => {
        ui("Local").hidden = select.value !== "stdio";
        ui("Remote").hidden = !ui("Local").hidden;
      };
      select.onchange();
    }
    function formValue() {
      const type = ui("Transport").value;
      const extra = parseJson(ui("Extra").value.trim() || "{}");
      if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error("扩展配置须为 JSON 对象");
      if (type === "stdio") {
        const cwd = ui("Cwd").value.trim();
        return { ...extra, type, command: ui("Command").value.trim(), ...(cwd ? { cwd } : {}),
          args: parseJson(ui("Args").value.trim() || "[]"), env: parseJson(ui("Env").value.trim() || "{}") };
      }
      return { ...extra, type, url: ui("Url").value.trim(), headers: parseJson(ui("Headers").value.trim() || "{}") };
    }
    const jsonRows = () => fromJson(ui("JSON").value, name());
    function preview() {
      try { ui("Preview").textContent = "将保存 · " + jsonRows().map(r => r.name).join("、"); }
      catch (e) { ui("Preview").textContent = e.message; }
    }
    dialog(s ? "编辑服务器" : "新增服务器", body, "保存", async () => {
      const list = jsonMode ? jsonRows() : [{ name: name(), spec: formValue() }];
      const rows = list.map(row => ({ ...row, description: ui("Desc").value.trim(), tags: ui("Tags").value.trim() }));
      if (s && rows.length !== 1) throw new Error("编辑时只能保存一台服务器");
      await change(s ? "edit" : "add", s ? { id: s.id, ...rows[0] } : { rows });
    });
    fill(initial);
    ui("JSON").oninput = preview;
    ui("Name").oninput = preview;
    function switchMode(toJson) {
      if (toJson === jsonMode) return;
      try {
        if (toJson) { ui("JSON").value = pretty(formValue()); preview(); }
        else {
          const list = jsonRows();
          if (list.length !== 1) throw new Error("多台服务器请使用 JSON 模式保存");
          if (!locked) ui("Name").value = list[0].name;
          fill(list[0].spec);
        }
        jsonMode = toJson;
        ui("JsonBox").hidden = !toJson; ui("Form").hidden = toJson;
        ui("FormTab").setAttribute("aria-checked", String(!toJson));
        ui("JsonTab").setAttribute("aria-checked", String(toJson));
        ui("Error").textContent = "";
      } catch (e) { ui("Error").textContent = message(e); }
    }
    ui("FormTab").onclick = () => switchMode(false);
    ui("JsonTab").onclick = () => switchMode(true);
  }
  async function edit(s) {
    try {
      const { spec } = await post("spec", { id: s.id });
      if (!ui("View").hidden && current() === s) editor(s, spec);
    } catch (e) { toast(message(e), true); }
  }
  async function test(s) {
    if (probeController) return;
    probeController = new AbortController();
    results.set(s.id, "testing");
    renderDetail();
    try {
      const { result } = await post("test", { id: s.id, confirmed: true }, probeController.signal);
      results.set(s.id, result);
    } catch (e) {
      results.set(s.id, probeController.signal.aborted ? "cancelled" : "failed");
      if (!probeController.signal.aborted) toast(message(e), true);
    } finally { probeController = null; renderDetail(); }
  }
  async function confirmTest(s) {
    const { spec } = await post("spec", { id: s.id });
    if (current() !== s || ui("View").hidden) return;
    const local = spec.type === "stdio";
    const detail = local ? JSON.stringify([spec.command, ...(spec.args || [])]) : s.info.address;
    dialog("检测连接 · " + s.name, `<div>${local ? "将临时运行以下命令，可能下载并执行软件包。请确认来源可信。" : "将向此地址发送 MCP 请求及已配置的认证信息。"}</div>
      <div class="mcp-summary">${esc(detail)}</div>${note("仅检测协议连接，不调用工具。最长等待 30 秒。")}`,
      local ? "运行并检测" : "检测连接", () => { void test(s); });
  }

  ui("Mode").onclick = e => {
    const mode = e.target.closest("[data-mcp-mode]")?.dataset.mcpMode;
    if (!mode) return;
    agentMode = mode === "agents"; save("mode", mode); select(focus); render();
  };
  ui("Agent").onchange = e => { agent = e.target.value; save("agent", agent); select(null); render(); };
  ui("Fold").onclick = () => { expanded = !expanded; save("fold", expanded ? "open" : "closed"); renderIssues(); };
  ui("Filter").oninput = render;
  ui("Add").onclick = () => agentMode ? choose() : editor();
  ui("Refresh").onclick = refresh;
  ui("Import").onclick = importLocal;
  ui("View").addEventListener("change", e => {
    const target = e.target.dataset.target;
    if (target) toggle([focus], target, e.target.checked);
  });
  ui("View").addEventListener("click", e => {
    const b = e.target.closest("[data-act]");
    if (!b || busy) return;
    const s = data.servers.find(row => row.id === b.dataset.server) || current();
    switch (b.dataset.act) {
      case "edit": return edit(s);
      case "remove": return remove([s.id]);
      case "removeMany": return remove([...selected]);
      case "pause": return enable([s.id], !s.enabled);
      case "pauseMany": return enable([...selected], false);
      case "resumeMany": return enable([...selected], true);
      case "disableMany": return toggle([...selected], agent, false);
      case "diff": return diff(s, b.dataset.ep).catch(err => toast(message(err), true));
      case "import": return importLocal();
      case "test": return confirmTest(s).catch(err => toast(message(err), true));
    }
  });
  const list = ui("List");
  list.onclick = e => {
    const id = e.target.closest("[data-id]")?.dataset.id;
    if (!id) return;
    if (e.ctrlKey || e.metaKey) {
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
      focus = [...selected].at(-1);
    } else select(id);
    render();
    list.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
    if (selected.size === 1) revealStackedDetail("mcpDetailBody");
  };
  list.oncontextmenu = e => {
    const id = e.target.closest("[data-id]")?.dataset.id;
    if (!id) return;
    e.preventDefault();
    if (!selected.has(id)) select(id);
    focus = id; render();
    const ids = [...selected], s = current();
    const actions = agentMode ? [
      { label: "启用", fn: () => toggle(ids, agent, true) },
      { label: "停用", fn: () => toggle(ids, agent, false) },
    ] : [
      ...(ids.length === 1 ? [{ label: "编辑", fn: () => edit(s) }] : []),
      { label: "恢复", fn: () => enable(ids, true) },
      { label: "停用", fn: () => enable(ids, false) },
      { label: "删除", danger: true, fn: () => remove(ids) },
    ];
    popSkillsContextMenu(e.clientX, e.clientY, ids.length === 1 ? s.name : "已选 " + ids.length + " 项", actions);
  };
  list.onkeydown = e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      e.preventDefault(); visible().forEach(s => selected.add(s.id)); render();
    }
  };
  const clearDrag = () => list.querySelectorAll("[data-id]").forEach(el => el.classList.remove("mcp-drop", "mcp-drop-after"));
  list.ondragstart = e => {
    const row = e.target.closest('[draggable="true"]');
    if (!row) return e.preventDefault();
    dragging = row.dataset.id;
    e.dataTransfer.setData("text/plain", dragging);
    e.dataTransfer.effectAllowed = "move";
  };
  const after = (e, row) => e.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
  list.ondragover = e => {
    const row = e.target.closest("[data-id]");
    if (!dragging || !row) return;
    e.preventDefault(); clearDrag();
    row.classList.add(after(e, row) ? "mcp-drop-after" : "mcp-drop");
  };
  list.ondragend = () => { dragging = null; clearDrag(); };
  list.ondrop = e => {
    const row = e.target.closest("[data-id]");
    if (!dragging || !row || row.dataset.id === dragging) return;
    e.preventDefault();
    const ids = data.servers.map(s => s.id).filter(id => id !== dragging);
    ids.splice(ids.indexOf(row.dataset.id) + Number(after(e, row)), 0, dragging);
    select(dragging); dragging = null; clearDrag();
    change("order", { ids }).catch(err => toast(message(err), true));
  };
  return { refresh, leave() { probeController?.abort(); } };
};
