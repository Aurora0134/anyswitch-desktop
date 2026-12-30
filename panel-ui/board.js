"use strict";

// 看板的卡序、排布、运行状态与模型配置。轮询和推送共用同一个卡片入口。
window.createAgentBoard = function ({
  $, order, api, toast, panelError, boardVisible, refreshStatus, statusSequence,
  endpointRetrying, renderTelemetry,
}) {
  const container = document.querySelector(".agent-cards-container");
  const cards = new Map(order.map(id => [id, container.querySelector('[data-agent-id="' + id + '"]')]));
  const strip = $("boardIconStrip");
  const control = $("boardIconControl");
  const idleTitle = $("boardIdleTitle");
  const layoutButtons = $("boardLayoutSeg").querySelectorAll("[data-board-layout-choice]");
  const pending = new Map();
  let installed = null;
  let selectedIcon = null;
  let choices = null;
  let codexMode = null;
  function needsRepair(id) {
    return id === "codex" && choices?.codex === true && (codexMode === "direct" || codexMode === "conflict");
  }
  function activeMode(id) {
    if (needsRepair(id)) return codexMode === "direct" ? false : null;
    return choices?.[id];
  }
  let protectedTakeover = new Set();
  let canManage = false;
  let relayReady = false;
  let statusAfter = 0;
  let notice = "";
  let receivedFrame = false;
  let frameUnavailable = false;
  let lastFrameAt = Date.now();

  function nameOf(id) {
    return cards.get(id).querySelector(".agent-headings h3").textContent.trim();
  }

  function modeButtons(id) {
    const group = document.createElement("div");
    group.className = "agent-mode seg-switch";
    group.setAttribute("role", "group");
    for (const enabled of [false, true]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "seg-switch-btn";
      button.textContent = enabled ? "接管" : "直连";
      button.onclick = () => switchMode(id, enabled);
      group.appendChild(button);
    }
    return group;
  }

  for (const [id, card] of cards) {
    const pendingHint = document.createElement("span");
    pendingHint.className = "agent-restart-pending";
    pendingHint.textContent = "重启后生效";
    pendingHint.hidden = true;
    card.querySelector(".agent-headings").appendChild(pendingHint);
    const state = document.createElement("span");
    state.className = "agent-state";
    state.hidden = true;
    card.querySelector(".agent-headings").appendChild(state);
    card.querySelector(".agent-actions").appendChild(modeButtons(id));
  }

  function reflectMode(group, id) {
    const value = pending.get(id) ?? activeMode(id);
    group.setAttribute("aria-label", nameOf(id) + " 模型配置");
    group.setAttribute("aria-busy", String(pending.has(id)));
    for (const [i, button] of [...group.children].entries()) {
      const enabled = i === 1;
      if (enabled && id === "codex") button.textContent = needsRepair(id) ? "重新接管" : "接管";
      button.setAttribute("aria-pressed", String(value === enabled));
      button.disabled = pending.has(id) || !canManage || !installed?.has(id)
        || typeof choices?.[id] !== "boolean" || (enabled && !relayReady && !value);
    }
  }

  // 只用本次页面收到的运行状态补足漏检。安装清单本身仍供配置按钮判断，
  // 不把运行记录写回安装快照，进程退出后自然恢复按安装清单显示。
  function listedOnBoard(id) {
    return installed?.has(id) || (receivedFrame && boardLiveAgentIds.has(id));
  }

  function reflectControls() {
    const ids = order.filter(listedOnBoard);
    const summary = [];
    if (installed && receivedFrame && !frameUnavailable) {
      summary.push("运行中 " + ids.filter(id => boardLiveAgentIds.has(id)).length);
    }
    if (installed && ids.length && ids.every(id => typeof choices?.[id] === "boolean")) {
      summary.push("模型接管 " + ids.filter(id => activeMode(id)).length + " / " + ids.length);
    }
    $("boardSummary").textContent = summary.join("　·　");
    const warning = notice || (frameUnavailable ? "暂时无法获取运行状态" : "");
    $("boardNotice").hidden = !warning;
    $("boardNotice").textContent = warning;
    for (const [id, card] of cards) {
      card.classList.toggle("direct", activeMode(id) === false);
      reflectMode(card.querySelector(".agent-mode"), id);
      const hint = card.querySelector(".agent-restart-pending");
      hint.hidden = !needsRepair(id) && !(choices?.[id] === false && protectedTakeover.has(id));
      hint.textContent = needsRepair(id) ? (codexMode === "direct" ? "当前直连" : "配置不一致") : "重启后生效";
    }
    if (selectedIcon) reflectMode(control.querySelector(".agent-mode"), selectedIcon);
  }

  function updateStatus(res, relay, requestId) {
    if (requestId <= statusAfter) return;
    const next = res ? res.modelTakeover ?? null : choices;
    const available = res?.canManageModels === true;
    const ready = relay.status === "running";
    const message = !res ? "暂时无法获取运行状态"
      : !next ? "暂时无法读取模型配置"
      : !available ? "当前环境无法修改客户端配置"
      : !ready ? "中继暂不可用，无法开启接管"
      : relay.degraded ? "部分中继请求失败" : "";
    const mode = res ? res.codexMode ?? null : codexMode;
    if (mode === codexMode && message === notice && canManage === available && relayReady === ready
        && order.every(id => choices?.[id] === next?.[id])) return;
    codexMode = mode;
    choices = next;
    canManage = available;
    relayReady = ready;
    notice = message;
    reflectControls();
  }

  async function switchMode(id, enabled) {
    if (pending.has(id) || (choices?.[id] === enabled && !needsRepair(id))) return;
    pending.set(id, enabled);
    reflectControls();
    try {
      const data = await api("POST", "/api/model-takeover", { agentId: id, enabled });
      if (data.modelTakeover?.[id] !== enabled || (id === "codex" && enabled && data.codexMode !== "managed")) throw new Error();
      if (id === "codex") codexMode = data.codexMode ?? null;
      // 并行切不同客户端时，每个响应只确认自己的那一项。
      choices = { ...choices, [id]: enabled };
      if (receivedFrame && !frameUnavailable && boardLiveAgentIds.has(id)) toast("重启 " + nameOf(id) + " 后生效");
    } catch (error) {
      toast(panelError(error, nameOf(id) + " 切换失败，请重试"), true);
    } finally {
      statusAfter = statusSequence();
      pending.delete(id);
      reflectControls();
      void refreshStatus();
    }
  }

  function reflectIconControl(id) {
    selectedIcon = id;
    for (const button of strip.children) {
      button.setAttribute("aria-expanded", String(button.dataset.agentId === id));
    }
    control.hidden = !id;
    control.replaceChildren();
    if (!id) return;
    const brand = document.createElement("div");
    brand.className = "agent-brand";
    brand.innerHTML = '<div class="agent-headings"><h3></h3></div>';
    brand.querySelector("h3").textContent = nameOf(id);
    brand.prepend(cards.get(id).querySelector(".agent-avatar").cloneNode(true));
    const group = modeButtons(id);
    reflectMode(group, id);
    control.append(brand, group);
  }

  function renderIcons(ids) {
    // 活跃卡重排时，保留图标行的焦点、滚动位置和已展开的控制条。
    if (strip.children.length === ids.length && ids.every((id, i) => {
      const slot = strip.children[i];
      return slot.dataset.agentId === id && slot.title === nameOf(id) + "：未运行";
    })) return;
    strip.hidden = !ids.length;
    strip.replaceChildren();
    for (const id of ids) {
      const slot = document.createElement("button");
      slot.type = "button";
      slot.className = "board-icon-slot";
      slot.dataset.agentId = id;
      slot.title = nameOf(id) + "：未运行";
      slot.setAttribute("aria-label", slot.title);
      slot.setAttribute("aria-controls", control.id);
      slot.appendChild(cards.get(id).querySelector(".agent-avatar").cloneNode(true));
      slot.onclick = () => reflectIconControl(id === selectedIcon ? null : id);
      strip.appendChild(slot);
    }
    reflectIconControl(ids.includes(selectedIcon) ? selectedIcon : null);
  }

  function layout() {
    const idle = [];
    const released = [];
    let visibleCount = 0;
    const idleTitleWasHidden = idleTitle.hidden;
    // 先记在途：下文可能把标题的入场类摘光，事后再探就误判成没在播。
    const boardWasEntering = boardEnterInFlight();
    for (const button of layoutButtons) {
      button.setAttribute("aria-checked", String(button.dataset.boardLayoutChoice === boardLayoutMode));
    }
    for (const [id, card] of cards) {
      const visible = !installed || listedOnBoard(id);
      if (visible) visibleCount++;
      const stopped = boardLiveAgentIds && !boardLiveAgentIds.has(id);
      if (visible && stopped) idle.push(id);
      const hidden = !visible || (boardLayoutMode !== "all" && !!stopped);
      if (hidden && !card.hidden) card.classList.remove("board-card-enter", "board-card-enter-scale");
      if (!hidden && card.hidden) released.push(card);
      card.hidden = hidden;
      card.classList.remove("idle-first", "idle-last");
    }
    idleTitle.hidden = !receivedFrame || !idle.length || boardLayoutMode === "live-only";
    idleTitle.textContent = "未运行 · " + idle.length;
    // 标题已在目标位置就不再挪动：摘挂节点会重启它正在播的入场动画。
    if (idle.length && boardLayoutMode === "all") {
      const first = cards.get(idle[0]);
      first.classList.add("idle-first");
      cards.get(idle.at(-1)).classList.add("idle-last");
      if (first.previousElementSibling !== idleTitle) first.before(idleTitle);
    } else if (container.lastElementChild !== idleTitle) {
      container.appendChild(idleTitle);
    }
    if (visibleCount === 0 || (boardLayoutMode === "live-only" && receivedFrame && idle.length === visibleCount)) {
      idleTitle.textContent = visibleCount ? "暂无运行中的 Agent" : "未检测到已安装的 Agent";
      idleTitle.hidden = false;
    }
    if (idleTitle.hidden) {
      idleTitle.classList.remove("board-card-enter", "board-card-enter-scale");
    } else if (idleTitleWasHidden) {
      released.push(idleTitle);
    }
    renderIcons(boardLayoutMode === "compact" ? idle : []);
    document.documentElement.removeAttribute("data-prepaint-hidden-agents");
    document.documentElement.removeAttribute("data-prepaint-board-layout");
    if (boardWasEntering) {
      const items = orderBoardEnterItems(boardEnterItems(document.querySelector(".telemetry-view")));
      // 入场中首项变了（切回看板补刷把标题顶到首行，或活跃卡置顶）：先前的首项不能
      // 继续占 hero 槽，整批可见项按最终顺序重挂；首项未变时才只补新揭示项。
      if (items[0] !== firstEnterItem) {
        firstEnterItem = items[0] ?? null;
        armBoardEnterSequence(items);
      } else {
        armReleasedBoardItems(released, items);
        if (!strip.hidden) armBoardIconStrip(strip, items.length);
      }
    }
    reflectControls();
  }

  const BOARD_LAYOUT_LS_KEY = "panel-board-layout";
  const BOARD_LIVE_AGENTS_LS_KEY = "anyswitch.board-live-agents";
  let boardLayoutMode = readBoardLayoutMode();
  // null = 还不知道谁在跑 → 不按活卡过滤（fail-open：宁可多显示一张占位卡，
  // 也不把在跑的卡藏掉，与环境检测同口径）
  let boardLiveAgentIds = readBoardLiveAgentsSnapshot();
  function readBoardLayoutMode() {
    try {
      const v = localStorage.getItem(BOARD_LAYOUT_LS_KEY);
      if (v === "all" || v === "compact" || v === "live-only") return v;
      return "all";
    } catch { return "all"; }
  }
  function readBoardLiveAgentsSnapshot() {
    try {
      const raw = localStorage.getItem(BOARD_LIVE_AGENTS_LS_KEY);
      if (typeof raw !== "string" || !raw) return null;
      const parsed = JSON.parse(raw);
      // 空数组是合法状态（一个都没在跑），不是「未知」——前者该出空看板，后者该全显示
      return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? new Set(parsed) : null;
    } catch { return null; }
  }

  // 偏好只影响模式按钮。仍在运行的旧进程可能继续产生真实请求。
  function generating(agent) {
    return agent.metrics?.activeRequests > 0 || agent.activeRequests > 0 ||
      (agent.id === "mcode" && agent.inFlight?.length > 0) ||
      (agent.instances ?? agent.sessions ?? []).some(row => row.activeRequests > 0 || row.status === "active");
  }

  function hasRequests(agent) {
    return agent.directMetrics?.recordCount > 0 || agent.totalRequests > 0 || agent.metrics?.totalRequests > 0 || agent.retiredMetrics?.requests > 0
      || agent.instances?.some(row => row.requests > 0)
      || agent.sessions?.some(row => row.requests > 0);
  }

  function renderCard(agent) {
    const card = cards.get(agent.id);
    if (!card) return;
    const running = agent.status === "running";
    const active = generating(agent);
    const retrying = endpointRetrying(agent);
    const state = card.querySelector(".agent-state");
    state.hidden = !running;
    const working = agent.directMetrics?.working;
    state.dataset.state = retrying ? "retrying" : active || working ? "active" : "running";
    state.textContent = retrying ? "重试中" : active ? "生成中" : working ? "工作中" : "运行中";
    card.classList.toggle("card-collapsed", !running);
    card.classList.toggle("no-telemetry", running && !active && !retrying && !hasRequests(agent));
    renderTelemetry(agent, { active, retrying });
  }

  function applyFrame(agents, takeoverProtected) {
    const nextProtected = Array.isArray(takeoverProtected)
      ? new Set(takeoverProtected.filter(id => typeof id === "string"))
      : new Set();
    const protectedChanged = nextProtected.size !== protectedTakeover.size
      || [...nextProtected].some(id => !protectedTakeover.has(id));
    protectedTakeover = nextProtected;
    const running = new Set(agents.filter(a => a.status === "running").map(a => a.id));
    const changed = !boardLiveAgentIds || running.size !== boardLiveAgentIds.size
      || [...running].some(id => !boardLiveAgentIds.has(id));
    if (changed) {
      boardLiveAgentIds = running;
      try { localStorage.setItem(BOARD_LIVE_AGENTS_LS_KEY, JSON.stringify([...running])); } catch {}
    }
    const reordered = reorderAgentCards(agents);
    const needsLayout = changed || reordered || !receivedFrame;
    receivedFrame = true;
    if (needsLayout) layout();
    else if (protectedChanged) reflectControls();
  }

  function setUnavailable(value) {
    if (!value) lastFrameAt = Date.now();
    // 复用服务端的短暂缓存窗口，避免单次刷新失败打断看板。
    if (value && Date.now() - lastFrameAt < 5000) return;
    if (value === frameUnavailable) return;
    frameUnavailable = value;
    reflectControls();
  }

  for (const button of layoutButtons) {
    button.onclick = () => {
      const next = button.dataset.boardLayoutChoice;
      if (next === boardLayoutMode) return;
      boardLayoutMode = next;
      try {
        if (next === "all") localStorage.removeItem(BOARD_LAYOUT_LS_KEY);
        else localStorage.setItem(BOARD_LAYOUT_LS_KEY, next);
      } catch {}
      layout();
    };
  }

  const STANDBY_SINK_MS = 5000;

  // 每卡历史最大活动锚点：claude 会话整行退出后 payload 锚点会消失（relay
  // 重启同理归零），记住见过的最大值让待命计时连续、不因锚点回退而提前下沉。
  const cardActivityAnchor = {};
  let lastCardOrderKey = "";
  // 本次入场的首个可见项（首帧卡序按视觉序）；layout() 据此判断入场中首项是否变化。
  let firstEnterItem = null;

  function cardStandbyAnchor(a) {
    let latest = 0;
    const bump = (v) => { if (typeof v === "number" && v > latest) latest = v; };
    bump(a.directMetrics?.lastAt);
    if (a.id === "claude") {
      (a.sessions || []).forEach((s) => bump(s && s.lastSeen));
    } else {
      const s0 = a.sessions && a.sessions[0];
      bump(s0 && s0.lastSeen);
    }
    if (latest > (cardActivityAnchor[a.id] || 0)) cardActivityAnchor[a.id] = latest;
    return cardActivityAnchor[a.id] || 0;
  }

  // 在途和刚收到响应的卡片短暂置顶，其余运行中的卡片排在未启动组之前。
  function reorderAgentCards(agents) {
    const byId = new Map(agents.map(agent => [agent.id, agent]));
    const top = [];
    const standby = [];
    const bottom = [];
    for (const id of order) {
      const agent = byId.get(id);
      if (agent?.status !== "running") bottom.push(id);
      else if (generating(agent) || agent.directMetrics?.working || Date.now() - cardStandbyAnchor(agent) <= STANDBY_SINK_MS) top.push(id);
      else standby.push(id);
    }
    const target = [...top, ...standby, ...bottom];
    const key = target.join(",");
    if (key === lastCardOrderKey) return false;
    lastCardOrderKey = key;
    document.documentElement.removeAttribute("data-prepaint-card-order");
    try { localStorage.setItem("agent-card-order", key); } catch {}
    const focused = container.contains(document.activeElement) ? document.activeElement : null;
    container.append(...target.map(id => cards.get(id)));
    if (focused) focused.focus({ preventScroll: true });
    return true;
  }

  function boardEnterItems(view) {
    return [...view.querySelectorAll(".panel-card, .live-log-region, .board-idle-title")].filter((el) => !el.hidden);
  }

  // 只给入场动画期间新显示的项补上动画。
  function boardEnterInFlight() {
    if (!boardVisible()) return false;
    const view = document.querySelector(".telemetry-view");
    if (!view) return false;
    return boardEnterItems(view).some((el) =>
      el.classList.contains("board-card-enter") || el.classList.contains("board-card-enter-scale"));
  }
  function armReleasedBoardItems(released, items) {
    for (const item of released) {
      const index = items.indexOf(item);
      if (index >= 0) armBoardCardEnter(item, index);
    }
  }

  function armBoardCardEnter(card, index) {
    const hero = index === 0;
    card.style.setProperty("--board-delay", hero ? "100ms" : `${150 + (index - 1) * 40}ms`);
    card.classList.remove("board-card-enter", "board-card-enter-scale");
    void getComputedStyle(card).animationName; // 只刷新样式，避免逐张重排
    card.classList.add(hero ? "board-card-enter-scale" : "board-card-enter");
    // 运行日志区是容器，内部日志卡的动画结束会冒泡上来；只认自己那一次，否则整块
    // 还没浮完就被摘掉入场类，boardEnterInFlight() 也会提前判成收场。
    const onEnd = (e) => {
      if (e?.target && e.target !== card) return;
      card.removeEventListener("animationend", onEnd);
      card.classList.remove("board-card-enter", "board-card-enter-scale");
    };
    card.addEventListener("animationend", onEnd);
  }

  function armBoardIconStrip(strip, itemCount) {
    const base = 150 + Math.max(itemCount - 1, 0) * 40;
    strip.style.setProperty("--board-delay", `${base}ms`);
    strip.classList.remove("board-strip-enter");
    void getComputedStyle(strip).animationName; // 同上：只冲样式
    strip.classList.add("board-strip-enter");
    // animationend 会从图标冒泡上来：只认行自己那一次，否则行会在第一枚图标播完时
    // 就被摘掉类名，行自己的上浮半途收场。
    const onStripEnd = (e) => {
      if (e.target !== strip) return;
      strip.removeEventListener("animationend", onStripEnd);
      strip.classList.remove("board-strip-enter");
    };
    strip.addEventListener("animationend", onStripEnd);
    [...strip.querySelectorAll(".board-icon-slot")].forEach((slot, i) => {
      slot.style.setProperty("--board-delay", `${base + i * 20}ms`);
      slot.classList.remove("board-icon-enter");
      void getComputedStyle(slot).animationName; // 同上：只冲样式
      slot.classList.add("board-icon-enter");
      slot.addEventListener("animationend", () => slot.classList.remove("board-icon-enter"), { once: true });
    });
  }

  // 首帧卡序接管（panel.html 的 data-prepaint-card-order）生效期间，端点卡的视觉序是
  // 存档序而非 DOM 序——CSS order 只改绘制不改文档。可信首帧落地前（reorderAgentCards
  // 尚未摘属性重排）播这段阶梯，按 DOM 序发延迟会把浮入次序画乱（2026-10-08 报障：
  // 加载态窗口期切回看板，卡片浮出顺序与屏上卡序对不上）。这里把端点卡占的槽位按
  // 存档序填回；侧栏卡不携 data-agent-id，槽位与延迟天然不动。入场中 layout() 也按
  // 这一视觉序判断首项，避免把存档序的 hero 按 DOM 序挪回去。
  function orderBoardEnterItems(items) {
    const prepaintOrder = document.documentElement.getAttribute("data-prepaint-card-order");
    if (!prepaintOrder) return items;
    const rank = new Map(prepaintOrder.split(",").map((id, idx) => [id, idx]));
    const agentCards = items
      .filter((el) => rank.has(el.getAttribute("data-agent-id")))
      .sort((a, b) => rank.get(a.getAttribute("data-agent-id")) - rank.get(b.getAttribute("data-agent-id")));
    let nextAgent = 0;
    for (let i = 0; i < items.length; i++) {
      if (rank.has(items[i].getAttribute("data-agent-id"))) items[i] = agentCards[nextAgent++];
    }
    return items;
  }

  function armBoardEnterSequence(items) {
    items.forEach((item, i) => armBoardCardEnter(item, i));
    if (!strip.hidden) armBoardIconStrip(strip, items.length);
  }

  function playBoardEnter(view) {
    view.classList.remove("board-enter");
    // 只冲样式不冲布局：连切时让动画从 0 重播，代价不该是整块看板重排一遍
    void getComputedStyle(view).animationName;
    view.classList.add("board-enter");
    view.addEventListener("animationend", () => view.classList.remove("board-enter"), { once: true });
    const items = orderBoardEnterItems(boardEnterItems(view));
    // 记下本次入场的首个可见项，layout() 用它识别入场期间是否发生了首项变化。
    firstEnterItem = items[0] ?? null;
    armBoardEnterSequence(items);
  }

  return {
    setInstalled(ids) { installed = ids; layout(); },
    isDirect(id) { return activeMode(id) === false; },
    updateStatus, renderCard, applyFrame, setUnavailable, playBoardEnter,
  };
};
