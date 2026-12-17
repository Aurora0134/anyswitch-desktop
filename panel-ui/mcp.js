// MCP uses the same navigation, modals, context menu and API client as Skills and presets.
window.createMcpTab = function createMcpTab({
  api, toast, escapeHtml: esc, showSkillsModal, popSkillsContextMenu, hideSkillsContextMenu,
  revealStackedDetail, initManagementListDrag, playSkillsListCascade, cascadeDuration,
}) {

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
  let expanded = read("fold") === "open", busy = false, epoch = 0, focus;
  let firstLoad = true, planning = false;
  const selected = new Set(), results = new Map();
  let probeController;
  const current = () => {
    const rows = visible();
    return rows.find(s => s.id === focus) ?? rows.findLast(s => selected.has(s.id));
  };
  const selectedIds = () => visible().filter(s => selected.has(s.id)).map(s => s.id);
  const canDrag = () => !agentMode && !ui("Filter").value.trim() && selected.size <= 1 && !busy;
  const endpoint = id => data.endpoints.find(ep => ep.id === id);
  const relevant = id => !agentMode || agent === id;
  const label = id => endpoint(id)?.label || id;
  const owned = s => Object.entries(s.links).filter(([id]) => relevant(id));
  const clientManaged = (ep, name) => ep?.clientManaged?.includes(name);
  const linkError = (id, link) => link.error && endpoint(id)?.ready !== false && !clientManaged(endpoint(id), link.key);
  const localGroups = {
    same: { title: "与服务器库一致", action: "转为托管", batch: "批量转托管" },
    different: { title: "同名不同配置", action: "另名导入", batch: "批量另名导入" },
    new: { title: "本地独有", action: "导入服务器库", batch: "批量导入" },
  };
  // Keep the local selection independent of the server list. A changed item needs a fresh selection.
  const openGroups = new Set(), picked = new Set();
  const rowKey = r => JSON.stringify([r.agent, r.name, r.hash, r.match]);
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
  function deploymentCount(s) {
    const available = data.endpoints.filter(ep => ep.ready !== false);
    if (!available.length) return "";
    const assigned = available.filter(ep => s.links[ep.id]?.enabled);
    const count = assigned.length, total = available.length;
    const title = `已分配 ${count}/${total} 个 Agent` + (count ? " · " + assigned.map(ep => ep.label).join("、") : "");
    return `<span class="skills-ep-count${count === total ? " full" : count ? " some" : ""}"
      title="${esc(title)}">${count}/${total}</span>`;
  }
  function render(chooseFirst = false) {
    if (!endpoint(agent)) agent = data.endpoints[0]?.id || "";
    ui("Agent").innerHTML = data.endpoints.map(ep => `<option value="${ep.id}">${esc(ep.label)}</option>`).join("") ||
      '<option value="">暂无可用 Agent</option>';
    ui("Agent").disabled = !agent;
    ui("Agent").value = agent;
    ui("Agent").title = label(agent);
    ui("AgentRow").hidden = !agentMode;
    ui("Mode").querySelectorAll("button").forEach(b => {
      const on = (b.dataset.mcpMode === "agents") === agentMode;
      b.setAttribute("aria-checked", String(on));
      b.setAttribute("aria-pressed", String(on));
    });
    ui("Add").textContent = agentMode ? "添加已有" : "新增服务器";
    ui("Add").disabled = agentMode && (!agent || !!endpoint(agent)?.error);
    const rows = visible();
    // Filtering can temporarily hide a selection. Only visible rows participate in batch actions.
    const ids = new Set(data.servers.filter(s => !agentMode || s.links[agent]).map(s => s.id));
    for (const id of selected) if (!ids.has(id)) selected.delete(id);
    if (!selected.has(focus)) focus = [...selected].at(-1);
    if (chooseFirst && !focus) select(rows[0]?.id);
    ui("Count").textContent = rows.length;
    const count = rows.filter(s => selected.has(s.id)).length;
    const mult = count > 1;
    ui("Selection").hidden = !mult;
    ui("Selection").innerHTML = mult ? `已选 ${count} 项 ` + (agentMode
      ? btn("disableMany", "批量停用", "btn-mini btn-warn")
      : btn("pauseMany", "停用", "btn-mini") + btn("resumeMany", "恢复", "btn-mini") + btn("removeMany", "删除", "btn-mini btn-danger")) : "";
    ui("List").innerHTML = rows.map(s => {
      const links = owned(s);
      const problem = links.some(([id, l]) => linkError(id, l)) ? "配置异常"
        : links.some(([, l]) => l.conflict) ? "配置有差异" : "";
      const info = agentMode
        ? !s.enabled ? badge("已停用") : badge(s.links[agent].active ? "已配置" : "未启用", s.links[agent].active ? "ok" : "neutral")
        : (s.enabled ? "" : badge("已停用")) + deploymentCount(s);
      return `<button type="button" class="skills-list-row${selected.has(s.id) ? " selected" : ""}${s.enabled ? "" : " mcp-inactive"}" data-id="${esc(s.id)}"
        draggable="${canDrag()}" aria-pressed="${selected.has(s.id)}">
        <span class="skills-list-line1"><span class="skills-list-name" title="${esc(s.name)}">${esc(s.name)}</span>
          <span class="skills-ep-dots">${problem ? badge(problem, "warn") : ""}${info}</span></span>
        <span class="skills-list-desc">${esc([s.info.type, s.tags, s.description || s.info.address].filter(Boolean).join(" · "))}</span>
      </button>`;
    }).join("") || hint(ui("Filter").value ? "没有符合条件的服务器" : agentMode
      ? "可从服务器库添加已有配置，或在「Agent 条目与异常」中导入本地配置。"
      : "暂无服务器，可新增服务器或在「Agent 条目与异常」中导入已有配置。");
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
    ui("DetailCard").hidden = !s;
    ui("Type").innerHTML = s ? badge(s.info.type === "http" ? "Streamable HTTP" : s.info.type) : "";
    if (!s) { ui("DetailBody").innerHTML = hint("选择服务器，查看连接配置和 Agent 分配"); return; }
    const buttons = agentMode ? "" : btn("edit", "编辑") + btn("pause", s.enabled ? "停用" : "恢复") + btn("remove", "删除", "btn-danger");
    const controls = data.endpoints.filter(ep => relevant(ep.id)).map(ep => {
      const link = s.links[ep.id], error = link?.error || ep.error;
      const native = !link && data.local.find(r => r.name === s.name && r.agent === ep.id);
      const protectedEntry = clientManaged(ep, link?.key ?? s.name);
      const tag = protectedEntry ? badge("客户端管理") : ep.ready === false ? badge("未初始化")
        : error ? badge("配置异常", "warn") : link?.conflict ? badge("配置有差异", "warn")
        : native ? badge("本机已有")
        : badge(link?.active ? "已配置" : !s.enabled && link?.enabled ? "已暂停" : "未配置", link?.active ? "ok" : "neutral");
      const key = link?.key && link.key !== s.name ? " · " + link.key : "";
      const attr = `data-ep="${ep.id}"`;
      const ctl = link?.conflict || (error && link) ? btn("diff", error ? "查看详情" : "查看差异", "btn-mini", attr)
        : protectedEntry ? ""
        : native ? btn("import", localGroups[native.match].action, "btn-mini", attr)
        : `<label class="toggle"><input type="checkbox" aria-label="${esc(ep.label)}" data-target="${ep.id}"
          ${link?.enabled ? "checked" : ""} ${!s.enabled || error || busy ? "disabled" : ""}><span class="slider"></span></label>`;
      return `<div class="skills-skill-row"><div><span class="skills-skill-name">${esc(ep.label + key)} ${tag}</span>
        ${note(error || ep.path)}</div>${ctl}</div>`;
    }).join("");
    const result = results.get(s.id);
    const disabled = !s.enabled ? 'disabled title="请先恢复服务器"' : busy || planning ? "disabled" : "";
    const all = agentMode ? "" : `<span class="skills-batch-actions">
      ${btn("deployAll", "全部部署", "btn-mini btn-accent", disabled)}
      ${btn("withdrawAll", "全部解除", "btn-mini btn-warn", disabled)}</span>`;
    ui("DetailBody").innerHTML = `<div class="skills-detail-head"><div class="skills-detail-name">${esc(s.name)}</div>
      <div class="skills-detail-actions">${buttons}</div></div>
      <div class="skills-detail-desc">${esc([s.tags, s.description].filter(Boolean).join(" · "))}</div>
      <div class="mcp-summary">${note(s.info.type === "stdio" ? "启动命令" : "服务地址")}${esc(summary(s.info))}</div>
      <div class="skills-group-title-row">${result ? badge(status[result], result === "connected" ? "ok" : "warn") : note("尚未检测连接")}
        ${btn("test", "检测连接", "btn-mini", probeController ? "disabled" : "")}</div>
      <div class="skills-group-title skills-group-title-row"><span>配置到 Agent</span>${all}</div>${controls || hint("未检测到可用的 Agent")}
      ${note(s.enabled ? "已配置表示已写入。运行中的客户端可能需要重新加载。" : "服务器已停用，恢复后按原分配重新写入。")}`;
  }

  function entryLabel(id, name, tag = "") {
    return `<span class="skills-anomaly-ep">${esc(label(id))}</span>
      <span class="skills-anomaly-name" title="${esc(name)}">${esc(name)}</span>${tag}`;
  }

  function localSection(group, rows) {
    const { title, action, batch } = localGroups[group];
    const open = openGroups.has(group);
    const count = rows.filter(r => picked.has(rowKey(r))).length;
    const all = count === rows.length;
    const bar = open && count ? `<span class="skills-anomaly-batch">已选 ${count} 项
      <button class="btn btn-mini" data-entry-action="batch">${batch}</button></span>` : "";
    const selectAll = open ? `<button class="skills-anomaly-selectall${all ? " on" : ""}"
      data-entry-action="all">${all ? "取消全选" : "全选"}</button>` : "";
    const header = `<div class="skills-group-title skills-anomaly-fold" data-group="${group}" data-entry-action="fold">
      <button class="mcp-fold-title" aria-expanded="${open}">${title}</button>
      <span class="skills-anomaly-fold-side">${bar}${selectAll}
        <span class="skills-anomaly-fold-hint">${open ? "▾ 收起" : "▸ 展开 · " + rows.length + " 项"}</span>
      </span></div>`;
    if (!open) return header;
    const body = rows.map((r, i) => {
      const on = picked.has(rowKey(r));
      const compare = group === "different" ? '<button class="btn btn-mini" data-entry-action="compare">查看差异</button>' : "";
      return `<div class="skills-anomaly-row skills-anomaly-task${on ? " selected" : ""}" data-index="${i}" data-entry-action="pick">
        <button class="skills-anomaly-label" aria-pressed="${on}">${entryLabel(r.agent, r.name)}</button>
        <span class="skills-anomaly-actions">${compare}<button class="btn btn-mini" data-entry-action="adopt">${action}</button></span>
      </div>`;
    }).join("");
    return header + `<div class="skills-anomaly-fold-body" data-group="${group}">${body}</div>`;
  }

  function renderIssues() {
    const local = localRows();
    const valid = new Set(local.map(rowKey));
    for (const key of picked) if (!valid.has(key)) picked.delete(key);
    const failures = data.failures.filter(f => relevant(f.agent));
    const sections = [], errors = [], changes = [];
    function row(id, name, status, actions) {
      return `<div class="skills-anomaly-row"><span class="skills-anomaly-label">${entryLabel(id, name, badge(status, "warn"))}</span>
        <span class="skills-anomaly-actions">${actions}</span></div>`;
    }
    failures.forEach((f, i) => errors.push(row(f.agent, f.name || "配置文件", f.name ? "配置异常" : "读取失败",
      `<button class="btn btn-mini" data-entry-action="details" data-index="${i}">查看详情</button>`)));
    for (const s of data.servers) for (const [id, link] of owned(s)) {
      const attr = `data-server="${esc(s.id)}" data-ep="${esc(id)}"`;
      // A file-level failure applies to every link in it. Show it once above.
      if (linkError(id, link) && !endpoint(id)?.error) {
        errors.push(row(id, s.name, "配置异常", btn("diff", "查看详情", "btn-mini", attr)));
      } else if (link.conflict) {
        changes.push(row(id, s.name, link.hash ? "本地已修改" : "本地已移除", btn("diff", "查看差异", "btn-mini", attr)));
      }
    }
    if (errors.length) sections.push('<div class="skills-group-title">配置异常</div>' + errors.join(""));
    if (changes.length) sections.push('<div class="skills-group-title">已托管配置变更</div>' + changes.join(""));
    const groups = new Map();
    for (const group of Object.keys(localGroups)) {
      const rows = local.filter(r => r.match === group);
      if (!rows.length) { openGroups.delete(group); continue; }
      groups.set(group, rows);
      sections.push(localSection(group, rows));
    }
    const warnings = errors.length + changes.length;
    const count = warnings + local.length;
    ui("IssueCount").textContent = count + " 项";
    ui("IssueCount").hidden = !count;
    ui("IssueCount").className = "badge " + (warnings ? "badge-warn" : "badge-neutral");
    ui("Fold").textContent = expanded ? "收起 ▴" : "展开 ▾";
    ui("Fold").setAttribute("aria-expanded", String(expanded));
    ui("Issues").classList.toggle("folded", !expanded);
    const body = ui("IssueBody");
    body.hidden = !expanded;
    body.innerHTML = sections.join("") || hint("没有异常或 Agent 条目");
    body.onclick = e => {
      const control = e.target.closest("[data-entry-action]");
      if (!control || busy) return;
      const action = control.dataset.entryAction;
      if (action === "details") {
        const f = failures[control.dataset.index];
        return showSkillsModal({ title: "配置异常 · " + label(f.agent), hideCancel: true, confirmText: "关闭",
          bodyHtml: `<div class="mcp-stack"><strong>${esc(f.name || "配置文件")}</strong>${esc(f.error)}
            ${note(endpoint(f.agent)?.path || "")}</div>` });
      }
      const group = control.closest("[data-group]").dataset.group;
      const rows = groups.get(group);
      const item = rows[control.closest("[data-index]")?.dataset.index];
      if (action === "adopt") return importLocal([item]);
      if (action === "batch") return importLocal(rows.filter(r => picked.has(rowKey(r))));
      if (action === "compare") return compareLocal(item).catch(err => toast(message(err), true));
      if (action === "fold") {
        if (openGroups.delete(group)) rows.forEach(r => picked.delete(rowKey(r)));
        else openGroups.add(group);
      } else if (action === "all") {
        const all = rows.every(r => picked.has(rowKey(r)));
        rows.forEach(r => all ? picked.delete(rowKey(r)) : picked.add(rowKey(r)));
      } else if (action === "pick") {
        const key = rowKey(item);
        if (!picked.delete(key)) picked.add(key);
      }
      renderIssues();
      if (e.detail === 0) {
        const selector = action === "pick" ? `[data-index="${rows.indexOf(item)}"] button`
          : action === "fold" ? ".mcp-fold-title" : ".skills-anomaly-selectall";
        body.querySelector(`[data-group="${group}"] ${selector}`)?.focus({ preventScroll: true });
      }
    };
  }

  async function refresh() {
    if (busy) return;
    const seq = ++epoch;
    try {
      const next = await api("GET", "/api/mcp/state");
      if (seq !== epoch) return;
      data = next;
      render(firstLoad);
      firstLoad = false;
      return true;
    } catch (e) { toast(message(e), true); }
  }
  async function refreshList() {
    const button = ui("Refresh"), list = ui("List");
    if (busy || button.disabled) return;
    const scrollTop = list.scrollTop;
    button.disabled = true;
    list.classList.add("is-blank");
    try {
      if (!await refresh()) return;
      list.classList.remove("is-blank");
      list.scrollTop = scrollTop;
      if (!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches && visible().length) {
        playSkillsListCascade(list, list.scrollTop);
        await new Promise(resolve => setTimeout(resolve, cascadeDuration));
      }
    } finally {
      list.classList.remove("is-blank");
      button.disabled = false;
    }
  }

  async function change(action, payload) {
    if (busy) throw new Error("请等待当前操作完成");
    busy = true; epoch++;
    try {
      // Let the reordered DOM finish the same landing animation as presets.
      const landed = action === "order" ? new Promise(resolve => setTimeout(resolve, 300)) : null;
      const next = await post(action, payload);
      if (landed) await landed;
      data = next;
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
  async function toggleAll(s, enabled) {
    if (planning || agentMode || !s.enabled) return;
    planning = true;
    renderDetail();
    try {
      const request = { id: s.id, enabled };
      const { targets, skipped, token } = await post("planAll", request);
      if (current() !== s || agentMode || ui("View").hidden || $("skillsModal").classList.contains("show")) return;
      const title = (enabled ? "全部部署" : "全部解除") + " · " + s.name;
      const reasons = skipped.map(item => `<div class="skills-skill-row"><span>${esc(label(item.agent))}</span>
        <span class="skills-detail-relpath">${esc(item.reason)}</span></div>`).join("");
      const excluded = reasons ? `<div class="skills-group-title">跳过 ${skipped.length} 个 Agent</div>${reasons}` : "";
      if (!targets.length) {
        return showSkillsModal({ title, wide: true, hideCancel: true, confirmText: "关闭",
          bodyHtml: note("没有需要更改的 Agent。") + excluded });
      }
      const action = enabled ? "部署" : "解除";
      const description = enabled ? "将服务器部署到以下" : "将从以下";
      dialog(title, `<div>${description} ${targets.length} 个 Agent${enabled ? "" : " 撤下服务器配置"}</div>
        <div class="mcp-summary">${esc(targets.map(label).join("、"))}</div>
        ${note(enabled ? sensitive : "仅撤下所列 Agent 的托管配置，保留服务器库中的定义。")}
        ${excluded}`, "确认" + action, async () => {
          await change("toggleAll", { ...request, token });
          toast(enabled ? `已部署到 ${targets.length} 个 Agent` : `已从 ${targets.length} 个 Agent 撤下配置`);
        });
    } finally { planning = false; renderDetail(); }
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
  function comparison(name, info, localInfo, changed, managed) {
    return `<strong>${esc(name)}</strong>
      <div>服务器库<div class="mcp-summary">${esc(summary(info))}</div></div>
      <div>本地配置<div class="mcp-summary">${esc(summary(localInfo))}</div></div>
      ${badge("差异项 · " + changed.join("、"), managed ? "warn" : "neutral")}`;
  }
  async function diff(s, id) {
    const link = s.links[id];
    if (link.error) {
      return dialog("配置详情 · " + label(id), `<strong>${esc(s.name)}</strong><div>${esc(link.error)}</div>
        ${note(endpoint(id)?.path || "")}${note("解除托管会保留 Agent 的本地配置。")}`,
        "解除托管", () => change("resolve", { id: s.id, agent: id, mode: "detach" }), { cancelText: "关闭" });
    }
    const { changed } = await post("diff", { id: s.id, agent: id, hash: link.hash });
    if (!data.servers.includes(s) || ui("View").hidden) return;
    dialog("配置差异 · " + label(id), comparison(s.name, s.info, link.info, changed, true) + `
      ${note("参数和凭据已隐藏。仅对当前 Agent 生效。")}
      <label>选择操作<select class="skills-path-input" id="mcpResolution"><option value="detach">保留本机配置，解除托管</option>
      <option value="overwrite">${s.enabled && link.enabled ? "用库中配置覆盖本机" : "撤下本机配置"}</option></select></label>`,
      "确认", () => change("resolve", { id: s.id, agent: id, hash: link.hash, mode: ui("Resolution").value }));
  }

  async function compareLocal(item) {
    const server = data.servers.find(s => s.name === item.name);
    const { changed } = await post("localDiff", { id: server.id, agent: item.agent, hash: item.hash });
    if (!data.local.includes(item) || !relevant(item.agent) || ui("View").hidden) return;
    dialog("配置差异 · " + label(item.agent), comparison(item.name, server.info, item.info, changed, false) +
      note("参数和凭据已隐藏。可继续在 Agent 中独立使用，另名导入会保留本地配置。"),
      "另名导入", () => importLocal([item]), { cancelText: "关闭" });
  }

  function choose() {
    const target = agent;
    const rows = data.servers.filter(s => !s.links[target]?.enabled && s.enabled &&
      !clientManaged(endpoint(target), s.links[target]?.key ?? s.name));
    const checked = new Set();
    dialog("添加已有服务器", `<div>勾选要添加到「${esc(label(target))}」的服务器</div>
      <input type="search" class="skills-path-input" id="mcpChooseFilter" placeholder="过滤名称 / 标签 / 描述…" aria-label="过滤已有服务器">
      <div class="byok-import-groups" id="mcpChooseList"></div>${note(sensitive)}`,
      "添加所选（0）", () => {
        if (!checked.size) throw new Error("请至少选择一项");
        return change("toggle", { ids: [...checked], agent: target, enabled: true });
      });
    const box = ui("ChooseList"), filter = ui("ChooseFilter");
    const update = () => {
      const button = $("skillsModalConfirmBtn");
      button.textContent = `添加所选（${checked.size}）`;
      button.disabled = !checked.size || busy;
    };
    function draw() {
      const term = filter.value.trim().toLowerCase();
      const shown = rows.filter(s => [s.name, s.tags, s.description].join(" ").toLowerCase().includes(term));
      box.innerHTML = shown.map(s => `<label class="byok-import-row">
        <input type="checkbox" value="${esc(s.id)}" ${checked.has(s.id) ? "checked" : ""}>
        <span class="byok-import-row-main">${esc(s.name)} ${s.tags ? badge(s.tags) : ""}
          <span class="skills-detail-relpath">${esc([s.description, summary(s.info)].filter(Boolean).join(" · "))}</span></span>
        ${badge(s.info.type)}</label>`).join("") || hint(rows.length ? "没有匹配的服务器" : "没有可添加的服务器");
      update();
    }
    box.onchange = e => {
      const cb = e.target;
      if (cb.checked) checked.add(cb.value);
      else checked.delete(cb.value);
      update();
    };
    filter.oninput = draw;
    draw();
  }
  function importLocal(rows) {
    if (!rows.length) return toast("未发现可导入的本机配置");
    const digests = new Map();
    const reserved = new Set([...data.servers, ...rows].map(r => r.name));
    const title = rows.every(r => r.match === "same") ? "转为托管" : "从本机导入";
    dialog(title, `<div>只将所选配置纳入管理，保留各端启停状态。同名同配置会合并。</div>` +
      rows.map((r, i) => {
        const server = data.servers.find(s => s.name === r.name);
        const clash = r.match === "different" || (digests.has(r.name) && digests.get(r.name) !== r.digest);
        let alias = r.name;
        if (clash || (server && (!server.enabled || server.links[r.agent]))) {
          const stem = r.name.slice(0, 108) + "-" + r.agent;
          alias = stem;
          for (let n = 2; reserved.has(alias); n++) alias = stem + "-" + n;
          reserved.add(alias);
        } else digests.set(r.name, r.digest);
        return `<div class="mcp-pick"><label class="mcp-check"><input type="checkbox" data-index="${i}" checked>
          ${esc(label(r.agent))} · ${esc(r.name)} ${badge(clash ? "同名不同配置" : alias !== r.name ? "另名导入" : r.active ? "已启用" : "已停用")}</label>
          ${note(r.info.type + " · " + summary(r.info))}
          <input class="skills-path-input" aria-label="库内名称" id="mcpAlias${i}" value="${esc(alias)}"></div>`;
      }).join(""), title === "转为托管" ? "确认托管" : "导入所选", () => {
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
    if (!mode || agentMode === (mode === "agents")) return;
    agentMode = mode === "agents";
    save("mode", mode);
    render(!!focus);
  };
  ui("Agent").onchange = e => {
    agent = e.target.value;
    save("agent", agent);
    select(null);
    render(true);
  };
  ui("Fold").onclick = () => { expanded = !expanded; save("fold", expanded ? "open" : "closed"); renderIssues(); };
  ui("Filter").oninput = () => render();
  ui("Add").onclick = () => agentMode ? choose() : editor();
  ui("Refresh").onclick = refreshList;
  ui("View").addEventListener("change", e => {
    const target = e.target.dataset.target;
    if (target) toggle([current().id], target, e.target.checked);
  });
  ui("View").addEventListener("click", e => {
    const b = e.target.closest("[data-act]");
    if (!b || busy) return;
    const s = data.servers.find(row => row.id === b.dataset.server) || current();
    switch (b.dataset.act) {
      case "edit": return edit(s);
      case "remove": return remove([s.id]);
      case "removeMany": return remove(selectedIds());
      case "pause": return enable([s.id], !s.enabled);
      case "pauseMany": return enable(selectedIds(), false);
      case "resumeMany": return enable(selectedIds(), true);
      case "disableMany": return toggle(selectedIds(), agent, false);
      case "deployAll":
      case "withdrawAll": return toggleAll(s, b.dataset.act === "deployAll").catch(err => toast(message(err), true));
      case "diff": return diff(s, b.dataset.ep).catch(err => toast(message(err), true));
      case "import": return importLocal(data.local.filter(r => r.agent === b.dataset.ep && r.name === s.name));
      case "test": return confirmTest(s).catch(err => toast(message(err), true));
    }
  });
  const list = ui("List");
  list.onclick = e => {
    const id = e.target.closest("[data-id]")?.dataset.id;
    const multi = e.ctrlKey || e.metaKey;
    if (!id) select(null);
    else if (multi) {
      if (selected.delete(id)) {
        if (focus === id) focus = [...selected].at(-1);
      } else {
        selected.add(id);
        focus = id;
      }
    } else select(selectedIds().length === 1 && selected.has(id) ? null : id);
    render();
    if (id) {
      const clicked = [...list.querySelectorAll("[data-id]")].find(row => row.dataset.id === id);
      clicked?.focus({ preventScroll: true });
      if (!multi && focus === id) revealStackedDetail("mcpDetailBody");
    }
  };
  list.oncontextmenu = e => {
    hideSkillsContextMenu();
    const id = e.target.closest("[data-id]")?.dataset.id;
    if (!id) return;
    e.preventDefault();
    if (!selected.has(id)) select(id);
    focus = id; render();
    const ids = selectedIds(), s = current();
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
  list.addEventListener("scroll", hideSkillsContextMenu);
  document.addEventListener("keydown", e => {
    if (ui("View").hidden || $("skillsModal").classList.contains("show")) return;
    if (e.key === "Escape") {
      if ($("skillsCtxMenu")) { hideSkillsContextMenu(); e.preventDefault(); }
      else if (selected.size) { select(null); render(); }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      if (e.target.closest("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      selected.clear();
      visible().forEach(s => selected.add(s.id));
      render();
    }
  });
  initManagementListDrag(list, "data-id", canDrag, ids => {
    change("order", { ids }).catch(err => toast(message(err), true));
  });
  return { refresh, leave() { probeController?.abort(); hideSkillsContextMenu(); } };
};
