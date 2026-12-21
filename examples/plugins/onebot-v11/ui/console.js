(() => {
  'use strict';

  const params = new URLSearchParams(window.location.search);
  const initialTheme = params.get('theme') === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = initialTheme;

  const state = {
    port: null,
    rpcSeq: 1,
    pending: new Map(),
    hostPlugin: null,
    hostPersonas: [],
    overview: null,
    sessions: [],
    selectedSessionKey: '',
    selectedMessages: [],
    sessionFilter: 'all',
    sessionSearch: '',
    sessionsSignature: '',
    targetsLoadedOnce: false,
    targets: { groups: [], friends: [], warning: '' },
    sendType: 'group',
    feedSource: 'activity',
    activityKind: 'all',
    logLevel: 'all',
    feedSearch: '',
    activity: [],
    logs: [],
    autoRefresh: true,
    activeTab: 'sessions',
    groupWhitelist: [],
    userWhitelist: [],
    policyDirty: false,
  };

  const KIND_LABELS = {
    message_in: '收到消息',
    passive_context: '静默上下文',
    notice: '通知/事件',
    tool_call: '工具调用',
    memory_route: '记忆路由',
    agent_reply: 'AI 回复',
    message_out: '主动发送',
    error: '报错',
    system: '系统',
  };

  const ROLE_LABELS = {
    user: '用户',
    assistant: '助手',
    system: '系统',
    tool: '工具',
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function formatTime(ts) {
    if (!ts) return '—';
    try {
      return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
    } catch {
      return '';
    }
  }

  function setBanner(message, tone) {
    const banner = document.getElementById('global-banner');
    if (!message) {
      banner.hidden = true;
      banner.textContent = '';
      banner.className = 'banner';
      return;
    }
    banner.hidden = false;
    banner.textContent = message;
    banner.className = tone ? `banner ${tone}` : 'banner';
  }

  function rpc(method, rpcParams) {
    if (!state.port) {
      return Promise.reject(new Error('尚未与宿主建立通信通道'));
    }
    const id = state.rpcSeq++;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        state.pending.delete(id);
        reject(new Error(`宿主请求超时：${method}`));
      }, 20_000);
      state.pending.set(id, { resolve, reject, timer });
      state.port.postMessage({ type: 'l2y:rpc', id, method, params: rpcParams });
    });
  }

  function consoleApi(subPath, options) {
    return rpc('consoleFetch', {
      path: subPath,
      method: options?.method || 'GET',
      ...(options?.body !== undefined ? { body: options.body } : {}),
    });
  }

  function isRuntimeRunning() {
    return state.hostPlugin?.runtimeState?.status === 'running';
  }

  function selectTab(tabName, options) {
    state.activeTab = tabName;
    const tabs = document.querySelectorAll('[role="tab"]');
    const panels = document.querySelectorAll('[role="tabpanel"]');
    for (const tab of tabs) {
      const active = tab.dataset.tab === tabName;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
      if (active && options?.focus) tab.focus();
      if (active) {
        try {
          tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        } catch {
          // Ignore scroll fallback errors
        }
      }
    }
    for (const panel of panels) {
      const match = panel.id === `panel-${tabName}`;
      if (match) {
        panel.removeAttribute('hidden');
        panel.setAttribute('tabindex', '0');
      } else {
        panel.setAttribute('hidden', 'until-found');
        panel.removeAttribute('tabindex');
      }
    }
  }

  function renderHeader() {
    const dot = document.getElementById('conn-dot');
    const accountTitle = document.getElementById('account-title');
    const connBadge = document.getElementById('conn-badge');
    const modeBadge = document.getElementById('mode-badge');
    const implSub = document.getElementById('impl-subtitle');
    const handledEl = document.getElementById('metric-handled');
    const sessionsEl = document.getElementById('metric-sessions');
    const errorsEl = document.getElementById('metric-errors');
    const pauseBtn = document.getElementById('toggle-pause');

    const running = isRuntimeRunning();
    const ov = state.overview;
    if (!running) {
      dot.dataset.state = state.hostPlugin?.runtimeState?.status === 'error' ? 'error' : 'disconnected';
      accountTitle.textContent = state.hostPlugin?.name || 'OneBot v11';
      connBadge.textContent = state.hostPlugin?.runtimeState?.status === 'error' ? '运行时异常' : '插件未启动';
      connBadge.className = state.hostPlugin?.runtimeState?.status === 'error' ? 'pill danger' : 'pill';
      modeBadge.textContent = String(state.hostPlugin?.runtimeState?.config?.mode || '—');
      implSub.textContent = state.hostPlugin?.runtimeState?.lastError || '可在顶部「启动」或「快捷策略与白名单」中启用插件。';
      handledEl.textContent = '0';
      sessionsEl.textContent = '0';
      errorsEl.textContent = '0';
      pauseBtn.disabled = true;
      return;
    }

    if (!ov) {
      dot.dataset.state = 'disconnected';
      connBadge.textContent = '读取中…';
      pauseBtn.disabled = true;
      return;
    }

    const connected = Boolean(ov.connected);
    if (!connected) {
      dot.dataset.state = 'disconnected';
      connBadge.textContent = '未连接协议端';
      connBadge.className = 'pill warn';
    } else if (ov.paused) {
      dot.dataset.state = 'paused';
      connBadge.textContent = '已连接（已暂停回复）';
      connBadge.className = 'pill warn';
    } else {
      dot.dataset.state = 'connected';
      connBadge.textContent = '已连接';
      connBadge.className = 'pill good';
    }

    accountTitle.textContent = ov.nickname
      ? `${ov.nickname} (${ov.selfId || '未知'})`
      : ov.selfId
        ? `QQ ${ov.selfId}`
        : '等待登录信息…';
    modeBadge.textContent = ov.mode === 'forward_ws' ? '正向 WS' : '反向 WS';

    const impl = ov.implementation
      ? `${ov.implementation.name || 'OneBot'} ${ov.implementation.version || ''}`.trim()
      : '协议端未知';
    const sinceText = ov.startedAt ? ` · 启动于 ${formatTime(ov.startedAt)}` : '';
    implSub.textContent = `${impl}${sinceText}`;

    handledEl.textContent = String(ov.handledMessages ?? 0);
    sessionsEl.textContent = String(ov.activeSessions ?? 0);
    errorsEl.textContent = String(ov.recentErrors ?? 0);
    pauseBtn.disabled = false;
    pauseBtn.textContent = ov.paused ? '恢复回复' : '暂停回复';
  }

  function renderSessions(force) {
    const q = state.sessionSearch.trim().toLowerCase();
    const filtered = state.sessions.filter((s) => {
      if (state.sessionFilter !== 'all' && s.kind !== state.sessionFilter) return false;
      if (!q) return true;
      return (
        String(s.label || '').toLowerCase().includes(q)
        || String(s.targetId || '').toLowerCase().includes(q)
        || String(s.sessionKey || '').toLowerCase().includes(q)
      );
    });

    const sig = [
      state.sessionFilter,
      q,
      state.selectedSessionKey,
      ...filtered.map((s) => `${s.sessionKey}|${s.label}|${s.messageCount}|${s.lastText}|${s.updatedAt}`),
    ].join('\n');
    if (!force && sig === state.sessionsSignature) {
      return;
    }
    state.sessionsSignature = sig;

    const listEl = document.getElementById('session-list');
    clearNode(listEl);

    if (filtered.length === 0) {
      listEl.appendChild(
        el('p', 'empty-hint', state.sessions.length === 0 ? '暂无活跃 QQ 会话。' : '没有匹配的会话。'),
      );
      return;
    }

    for (const session of filtered) {
      const btn = el('button', session.sessionKey === state.selectedSessionKey ? 'session-item active' : 'session-item');
      btn.type = 'button';

      const top = el('div', 'session-item-top');
      top.appendChild(el('span', 'session-name', session.label || session.sessionKey));
      const badge = el('span', 'pill', `${session.kind === 'group' ? '群' : '私聊'} · ${session.messageCount}`);
      top.appendChild(badge);
      btn.appendChild(top);

      btn.appendChild(el('div', 'session-preview', session.lastText || '（暂无文本摘要）'));
      btn.addEventListener('click', () => {
        state.selectedSessionKey = session.sessionKey;
        state.selectedMessages = [];
        renderSessions(true);
        renderTranscript();
        void refreshSelectedSession();
      });
      listEl.appendChild(btn);
    }
  }

  function renderTranscript() {
    const titleEl = document.getElementById('transcript-title');
    const metaEl = document.getElementById('transcript-meta');
    const bodyEl = document.getElementById('transcript-body');
    const jumpBtn = document.getElementById('jump-send-target');
    const clearBtn = document.getElementById('clear-one-session');
    clearNode(bodyEl);

    const selected = state.sessions.find((s) => s.sessionKey === state.selectedSessionKey);
    if (!selected) {
      titleEl.textContent = '请选择一个会话';
      metaEl.textContent = '';
      jumpBtn.disabled = true;
      clearBtn.disabled = true;
      bodyEl.appendChild(el('p', 'empty-hint', '从左侧选择一个群聊或私聊会话，即可查看记忆上下文（包含静默群聊消息和通知）。'));
      return;
    }

    titleEl.textContent = selected.label || selected.sessionKey;
    metaEl.textContent = `${selected.sessionKey} · ${selected.messageCount} 条记录 · 最近更新 ${formatTime(selected.updatedAt)}`;
    jumpBtn.disabled = selected.kind !== 'group' && selected.kind !== 'private';
    clearBtn.disabled = false;

    if (state.selectedMessages.length === 0) {
      bodyEl.appendChild(el('p', 'empty-hint', '该会话暂无消息记录。'));
      return;
    }

    for (const msg of state.selectedMessages) {
      const row = el('div', 'msg-row');
      row.dataset.role = msg.role;
      const head = el('div', 'msg-row-head');
      head.appendChild(el('span', 'pill', ROLE_LABELS[msg.role] || msg.role));
      if (msg.imageCount > 0) {
        head.appendChild(el('span', 'pill warn', `${msg.imageCount} 张图片`));
      }
      row.appendChild(head);
      row.appendChild(el('div', 'msg-row-text', msg.text || (msg.imageCount > 0 ? '[图片消息]' : '')));
      bodyEl.appendChild(row);
    }
  }

  function renderTargets() {
    const isGroup = state.sendType === 'group';
    document.getElementById('send-picker-label').textContent = isGroup ? '从群列表选择' : '从好友列表选择';
    document.getElementById('send-id-label').textContent = isGroup ? '群号' : 'QQ 号';

    const select = document.getElementById('send-target-select');
    const prevVal = select.value;
    clearNode(select);
    select.appendChild(el('option', '', '-- 可选择或右侧手动输入 --')).value = '';

    const items = isGroup ? state.targets.groups : state.targets.friends;
    for (const item of items) {
      const opt = el('option', '', isGroup ? `${item.name} (${item.id})` : `${item.remark || item.name} (${item.id})`);
      opt.value = item.id;
      select.appendChild(opt);
    }
    if (prevVal && items.some((i) => i.id === prevVal)) {
      select.value = prevVal;
    }

    const warnEl = document.getElementById('targets-warning');
    if (state.targets.warning) {
      warnEl.hidden = false;
      warnEl.textContent = state.targets.warning;
    } else {
      warnEl.hidden = true;
      warnEl.textContent = '';
    }

    const recentWrap = document.getElementById('send-recent-wrap');
    const recentChips = document.getElementById('send-recent-chips');
    clearNode(recentChips);
    const matchingSessions = state.sessions.filter((s) => s.kind === state.sendType).slice(0, 8);
    if (matchingSessions.length > 0) {
      recentWrap.hidden = false;
      for (const s of matchingSessions) {
        const chip = el('button', 'chip-btn', `${s.label} (${s.targetId})`);
        chip.type = 'button';
        chip.addEventListener('click', () => {
          document.getElementById('send-target-id').value = s.targetId;
          if (items.some((i) => i.id === s.targetId)) select.value = s.targetId;
        });
        recentChips.appendChild(chip);
      }
    } else {
      recentWrap.hidden = true;
    }

    // Also update whitelist pickers
    const gPick = document.getElementById('group-whitelist-pick');
    clearNode(gPick);
    gPick.appendChild(el('option', '', '从群列表添加…')).value = '';
    for (const g of state.targets.groups) {
      const opt = el('option', '', `${g.name} (${g.id})`);
      opt.value = g.id;
      gPick.appendChild(opt);
    }

    const uPick = document.getElementById('user-whitelist-pick');
    clearNode(uPick);
    uPick.appendChild(el('option', '', '从好友列表添加…')).value = '';
    for (const f of state.targets.friends) {
      const opt = el('option', '', `${f.remark || f.name} (${f.id})`);
      opt.value = f.id;
      uPick.appendChild(opt);
    }
  }

  function renderFeed() {
    const listEl = document.getElementById('feed-list');
    clearNode(listEl);
    const q = state.feedSearch.trim().toLowerCase();

    if (state.feedSource === 'activity') {
      const filtered = state.activity.filter((item) => {
        if (!q) return true;
        return (
          String(item.summary || '').toLowerCase().includes(q)
          || String(item.senderName || '').toLowerCase().includes(q)
          || String(item.targetId || '').toLowerCase().includes(q)
          || String(item.sessionKey || '').toLowerCase().includes(q)
        );
      });
      if (filtered.length === 0) {
        listEl.appendChild(el('p', 'empty-hint', '暂无匹配的活动记录。'));
        return;
      }
      for (const item of filtered) {
        const row = el('div', 'feed-row');
        row.dataset.kind = item.kind;
        const meta = el('div', 'feed-meta');
        meta.appendChild(el('span', 'mono', formatTime(item.timestamp)));
        const pillClass = item.kind === 'error' ? 'pill danger' : item.kind === 'tool_call' ? 'pill warn' : 'pill';
        meta.appendChild(el('span', pillClass, KIND_LABELS[item.kind] || item.kind));
        if (item.targetId) {
          meta.appendChild(el('span', 'mono', `${item.targetType === 'group' ? '群' : '私聊'} ${item.targetId}`));
        }
        if (item.senderName) meta.appendChild(el('span', '', item.senderName));
        if (typeof item.durationMs === 'number') meta.appendChild(el('span', 'mono', `${item.durationMs}ms`));
        row.appendChild(meta);
        row.appendChild(el('div', 'feed-summary', item.summary));
        listEl.appendChild(row);
      }
      return;
    }

    const filteredLogs = state.logs.filter((entry) => {
      if (state.logLevel !== 'all' && entry.level !== state.logLevel) return false;
      if (!q) return true;
      return (
        String(entry.message || '').toLowerCase().includes(q)
        || String(entry.detail || '').toLowerCase().includes(q)
      );
    });
    if (filteredLogs.length === 0) {
      listEl.appendChild(el('p', 'empty-hint', '暂无匹配的运行日志。'));
      return;
    }
    for (const entry of filteredLogs.slice().reverse()) {
      const row = el('div', 'feed-row');
      row.dataset.kind = entry.level === 'error' ? 'error' : entry.level;
      const meta = el('div', 'feed-meta');
      meta.appendChild(el('span', 'mono', formatTime(entry.timestamp)));
      const pillClass = entry.level === 'error' ? 'pill danger' : entry.level === 'warn' ? 'pill warn' : 'pill';
      meta.appendChild(el('span', pillClass, entry.level));
      row.appendChild(meta);
      const text = entry.detail ? `${entry.message}\n${entry.detail}` : entry.message;
      row.appendChild(el('div', 'feed-summary mono', text));
      listEl.appendChild(row);
    }
  }

  function renderWhitelistChips(containerId, list, onRemove) {
    const container = document.getElementById(containerId);
    clearNode(container);
    if (list.length === 0) {
      container.appendChild(el('span', 'muted-sm', '未设置（允许全部）'));
      return;
    }
    for (const item of list) {
      const chip = el('span', 'tag-chip mono');
      chip.appendChild(el('span', '', item));
      const rm = el('button', 'tag-remove', '×');
      rm.type = 'button';
      rm.setAttribute('aria-label', `移除 ${item}`);
      rm.addEventListener('click', () => onRemove(item));
      chip.appendChild(rm);
      container.appendChild(chip);
    }
  }

  function populatePolicyForm(force) {
    const personaSelect = document.getElementById('policy-persona');
    const prevPersona = personaSelect.value;
    clearNode(personaSelect);
    personaSelect.appendChild(el('option', '', '默认人设')).value = '';
    for (const p of state.hostPersonas) {
      const opt = el('option', '', `${p.name} (${p.model})`);
      opt.value = p.id;
      personaSelect.appendChild(opt);
    }

    if (state.policyDirty && !force) {
      personaSelect.value = prevPersona;
      return;
    }

    const cfg = state.overview?.config || state.hostPlugin?.runtimeState?.config || {};
    personaSelect.value = String(cfg.personaId || '');
    document.getElementById('policy-trigger-mode').value = String(cfg.triggerMode || 'at_or_private');
    document.getElementById('policy-prefix').value = typeof cfg.commandPrefix === 'string' ? cfg.commandPrefix : '/ai ';
    document.getElementById('policy-max-turns').value = String(cfg.maxHistoryTurns ?? 15);
    document.getElementById('policy-system-extra').value = String(cfg.systemPromptExtra || '');

    document.getElementById('opt-reply-quote').checked = cfg.replyQuote !== false;
    document.getElementById('opt-passive-context').checked = cfg.passiveGroupContext !== false;
    document.getElementById('opt-processing-feedback').checked = cfg.processingFeedback !== false;
    document.getElementById('opt-capture-poke').checked = cfg.capturePokeEvents !== false;
    document.getElementById('opt-capture-notice').checked = cfg.captureGroupNotices !== false;
    document.getElementById('opt-platform-actions').checked = cfg.enablePlatformActions !== false;
    document.getElementById('opt-admin-actions').checked = cfg.enableAdminActions === true;
    document.getElementById('opt-raw-api').checked = cfg.enableRawApi === true;

    state.groupWhitelist = Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [];
    state.userWhitelist = Array.isArray(cfg.allowedUsers) ? cfg.allowedUsers.map(String) : [];
    renderWhitelists();
    state.policyDirty = false;
  }

  function renderWhitelists() {
    renderWhitelistChips('group-whitelist-chips', state.groupWhitelist, (val) => {
      state.groupWhitelist = state.groupWhitelist.filter((item) => item !== val);
      state.policyDirty = true;
      renderWhitelists();
    });
    renderWhitelistChips('user-whitelist-chips', state.userWhitelist, (val) => {
      state.userWhitelist = state.userWhitelist.filter((item) => item !== val);
      state.policyDirty = true;
      renderWhitelists();
    });
  }

  async function refreshSelectedSession() {
    if (!state.selectedSessionKey || !isRuntimeRunning()) return;
    try {
      const res = await consoleApi(`/sessions/${encodeURIComponent(state.selectedSessionKey)}`);
      state.selectedMessages = Array.isArray(res?.messages) ? res.messages : [];
      renderTranscript();
    } catch (err) {
      setBanner(`加载会话记录失败：${err instanceof Error ? err.message : String(err)}`, 'warn');
    }
  }

  async function refreshTargets(forceRefresh) {
    if (!isRuntimeRunning()) {
      state.targets = { groups: [], friends: [], warning: '插件未启动，暂无法拉取群/好友列表。' };
      renderTargets();
      return;
    }
    try {
      const res = await consoleApi(`/targets${forceRefresh ? '?refresh=1' : ''}`);
      state.targets = {
        groups: Array.isArray(res?.groups) ? res.groups : [],
        friends: Array.isArray(res?.friends) ? res.friends : [],
        warning: res?.warning || '',
      };
      renderTargets();
    } catch (err) {
      state.targets = {
        groups: [],
        friends: [],
        warning: err instanceof Error ? err.message : '拉取群/好友列表失败',
      };
      renderTargets();
    }
  }

  async function refreshAll(options) {
    if (!state.port) return;
    try {
      const hostState = await rpc('getState');
      state.hostPlugin = hostState.plugin;
      state.hostPersonas = Array.isArray(hostState.personas) ? hostState.personas : [];
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '读取宿主状态失败', 'error');
      return;
    }

    try {
      const logRes = await rpc('getLogs');
      state.logs = Array.isArray(logRes?.logs) ? logRes.logs : [];
    } catch {
      // Non-fatal
    }

    if (!isRuntimeRunning()) {
      state.overview = null;
      state.sessions = [];
      state.selectedMessages = [];
      renderHeader();
      renderSessions();
      renderTranscript();
      renderFeed();
      populatePolicyForm(Boolean(options?.forcePolicy));
      return;
    }

    try {
      const [overview, sessionRes, activityRes] = await Promise.all([
        consoleApi('/overview'),
        consoleApi('/sessions'),
        consoleApi(`/activity?kind=${encodeURIComponent(state.activityKind)}&limit=150`),
      ]);
      state.overview = overview;
      state.sessions = Array.isArray(sessionRes?.sessions) ? sessionRes.sessions : [];
      state.activity = Array.isArray(activityRes?.activity) ? activityRes.activity : [];
      setBanner('', '');
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '读取控制台数据失败', 'warn');
    }

    if (
      state.selectedSessionKey
      && !state.sessions.some((s) => s.sessionKey === state.selectedSessionKey)
    ) {
      state.selectedSessionKey = '';
      state.selectedMessages = [];
    }

    renderHeader();
    renderSessions();
    renderTranscript();
    renderTargets();
    renderFeed();
    populatePolicyForm(Boolean(options?.forcePolicy));

    if (state.selectedSessionKey && state.activeTab === 'sessions') {
      await refreshSelectedSession();
    }
    if (options?.withTargets || !state.targetsLoadedOnce) {
      state.targetsLoadedOnce = true;
      await refreshTargets(Boolean(options?.withTargets));
    }
  }

  function wireUiEvents() {
    const tabButtons = Array.from(document.querySelectorAll('[role="tab"]'));
    tabButtons.forEach((btn, idx) => {
      btn.addEventListener('click', () => selectTab(btn.dataset.tab));
      btn.addEventListener('keydown', (e) => {
        let next = -1;
        if (e.key === 'ArrowRight') next = (idx + 1) % tabButtons.length;
        else if (e.key === 'ArrowLeft') next = (idx - 1 + tabButtons.length) % tabButtons.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = tabButtons.length - 1;
        if (next >= 0) {
          e.preventDefault();
          selectTab(tabButtons[next].dataset.tab, { focus: true });
        }
      });
    });

    for (const panel of document.querySelectorAll('[role="tabpanel"]')) {
      panel.addEventListener('beforematch', () => {
        const name = panel.id.replace(/^panel-/, '');
        selectTab(name);
      });
    }

    document.getElementById('toggle-autorefresh').addEventListener('click', (e) => {
      state.autoRefresh = !state.autoRefresh;
      e.currentTarget.setAttribute('aria-pressed', state.autoRefresh ? 'true' : 'false');
      e.currentTarget.textContent = state.autoRefresh ? '自动刷新：开' : '自动刷新：关';
    });

    document.getElementById('refresh-now').addEventListener('click', () => {
      void refreshAll({ withTargets: true });
    });

    document.getElementById('toggle-pause').addEventListener('click', async () => {
      if (!state.overview) return;
      try {
        const res = await consoleApi('/pause', {
          method: 'POST',
          body: { paused: !state.overview.paused },
        });
        state.overview.paused = Boolean(res?.paused);
        renderHeader();
        await refreshAll();
      } catch (err) {
        setBanner(err instanceof Error ? err.message : '切换暂停状态失败', 'error');
      }
    });

    for (const btn of document.querySelectorAll('[data-session-filter]')) {
      btn.addEventListener('click', () => {
        state.sessionFilter = btn.dataset.sessionFilter;
        for (const other of document.querySelectorAll('[data-session-filter]')) {
          other.classList.toggle('active', other === btn);
        }
        renderSessions();
      });
    }

    document.getElementById('session-search').addEventListener('input', (e) => {
      state.sessionSearch = e.target.value;
      renderSessions();
    });

    document.getElementById('clear-one-session').addEventListener('click', async () => {
      if (!state.selectedSessionKey) return;
      try {
        await consoleApi(`/sessions/${encodeURIComponent(state.selectedSessionKey)}`, {
          method: 'DELETE',
        });
        state.selectedSessionKey = '';
        state.selectedMessages = [];
        await refreshAll();
      } catch (err) {
        setBanner(err instanceof Error ? err.message : '清空会话失败', 'error');
      }
    });

    document.getElementById('clear-all-sessions').addEventListener('click', async () => {
      try {
        await consoleApi('/sessions', { method: 'DELETE' });
        state.selectedSessionKey = '';
        state.selectedMessages = [];
        await refreshAll();
      } catch (err) {
        setBanner(err instanceof Error ? err.message : '清空全部会话失败', 'error');
      }
    });

    document.getElementById('jump-send-target').addEventListener('click', () => {
      const selected = state.sessions.find((s) => s.sessionKey === state.selectedSessionKey);
      if (!selected || (selected.kind !== 'group' && selected.kind !== 'private')) return;
      state.sendType = selected.kind;
      for (const other of document.querySelectorAll('[data-send-type]')) {
        other.classList.toggle('active', other.dataset.sendType === state.sendType);
      }
      renderTargets();
      document.getElementById('send-target-id').value = selected.targetId;
      selectTab('send');
    });

    for (const btn of document.querySelectorAll('[data-send-type]')) {
      btn.addEventListener('click', () => {
        state.sendType = btn.dataset.sendType;
        for (const other of document.querySelectorAll('[data-send-type]')) {
          other.classList.toggle('active', other === btn);
        }
        renderTargets();
      });
    }

    document.getElementById('send-target-select').addEventListener('change', (e) => {
      if (e.target.value) {
        document.getElementById('send-target-id').value = e.target.value;
      }
    });

    document.getElementById('refresh-targets').addEventListener('click', () => {
      void refreshTargets(true);
    });

    const submitSend = async () => {
      const targetId = document.getElementById('send-target-id').value.trim();
      const text = document.getElementById('send-text').value.trim();
      const feedback = document.getElementById('send-feedback');
      const submitBtn = document.getElementById('send-submit');
      if (!targetId || !text) {
        feedback.textContent = '请填写目标号码和消息内容。';
        return;
      }
      submitBtn.disabled = true;
      feedback.textContent = '发送中…';
      try {
        await consoleApi('/send', {
          method: 'POST',
          body: { targetType: state.sendType, targetId, text },
        });
        document.getElementById('send-text').value = '';
        feedback.textContent = `已发送到 ${state.sendType === 'group' ? '群' : 'QQ'} ${targetId}`;
        await refreshAll();
      } catch (err) {
        feedback.textContent = `发送失败：${err instanceof Error ? err.message : String(err)}`;
      } finally {
        submitBtn.disabled = false;
      }
    };

    document.getElementById('send-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void submitSend();
    });

    document.getElementById('send-text').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void submitSend();
      }
    });

    for (const btn of document.querySelectorAll('[data-feed-source]')) {
      btn.addEventListener('click', () => {
        state.feedSource = btn.dataset.feedSource;
        for (const other of document.querySelectorAll('[data-feed-source]')) {
          other.classList.toggle('active', other === btn);
        }
        document.getElementById('activity-filters').hidden = state.feedSource !== 'activity';
        document.getElementById('log-filters').hidden = state.feedSource !== 'logs';
        renderFeed();
      });
    }

    for (const btn of document.querySelectorAll('[data-activity-kind]')) {
      btn.addEventListener('click', () => {
        state.activityKind = btn.dataset.activityKind;
        for (const other of document.querySelectorAll('[data-activity-kind]')) {
          other.classList.toggle('active', other === btn);
        }
        void refreshAll();
      });
    }

    for (const btn of document.querySelectorAll('[data-log-level]')) {
      btn.addEventListener('click', () => {
        state.logLevel = btn.dataset.logLevel;
        for (const other of document.querySelectorAll('[data-log-level]')) {
          other.classList.toggle('active', other === btn);
        }
        renderFeed();
      });
    }

    document.getElementById('feed-search').addEventListener('input', (e) => {
      state.feedSearch = e.target.value;
      renderFeed();
    });

    const policyForm = document.getElementById('policy-form');
    policyForm.addEventListener('input', () => {
      state.policyDirty = true;
    });
    policyForm.addEventListener('change', () => {
      state.policyDirty = true;
    });

    document.getElementById('policy-refresh-targets').addEventListener('click', () => {
      void refreshTargets(true);
    });

    const addGroup = (val) => {
      const cleaned = String(val || '').trim();
      if (!cleaned || state.groupWhitelist.includes(cleaned)) return;
      state.groupWhitelist.push(cleaned);
      state.policyDirty = true;
      renderWhitelists();
    };
    const addUser = (val) => {
      const cleaned = String(val || '').trim();
      if (!cleaned || state.userWhitelist.includes(cleaned)) return;
      state.userWhitelist.push(cleaned);
      state.policyDirty = true;
      renderWhitelists();
    };

    document.getElementById('group-whitelist-add').addEventListener('click', () => {
      const input = document.getElementById('group-whitelist-input');
      addGroup(input.value);
      input.value = '';
    });
    document.getElementById('group-whitelist-pick').addEventListener('change', (e) => {
      if (e.target.value) {
        addGroup(e.target.value);
        e.target.value = '';
      }
    });
    document.getElementById('user-whitelist-add').addEventListener('click', () => {
      const input = document.getElementById('user-whitelist-input');
      addUser(input.value);
      input.value = '';
    });
    document.getElementById('user-whitelist-pick').addEventListener('change', (e) => {
      if (e.target.value) {
        addUser(e.target.value);
        e.target.value = '';
      }
    });

    policyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('policy-save');
      const feedback = document.getElementById('policy-feedback');
      btn.disabled = true;
      feedback.textContent = '正在保存并热重载插件…';
      try {
        const turns = Number.parseInt(document.getElementById('policy-max-turns').value, 10);
        const config = {
          personaId: document.getElementById('policy-persona').value,
          triggerMode: document.getElementById('policy-trigger-mode').value,
          commandPrefix: document.getElementById('policy-prefix').value,
          maxHistoryTurns: Number.isFinite(turns) ? Math.max(1, Math.min(50, turns)) : 15,
          systemPromptExtra: document.getElementById('policy-system-extra').value,
          replyQuote: document.getElementById('opt-reply-quote').checked,
          passiveGroupContext: document.getElementById('opt-passive-context').checked,
          processingFeedback: document.getElementById('opt-processing-feedback').checked,
          capturePokeEvents: document.getElementById('opt-capture-poke').checked,
          captureGroupNotices: document.getElementById('opt-capture-notice').checked,
          enablePlatformActions: document.getElementById('opt-platform-actions').checked,
          enableAdminActions: document.getElementById('opt-admin-actions').checked,
          enableRawApi: document.getElementById('opt-raw-api').checked,
          allowedGroups: state.groupWhitelist,
          allowedUsers: state.userWhitelist,
        };
        const updated = await rpc('updateRuntime', { enabled: true, config });
        state.hostPlugin = updated;
        state.policyDirty = false;
        feedback.textContent = '已保存并热重载生效。';
        await refreshAll({ forcePolicy: true, withTargets: true });
      } catch (err) {
        feedback.textContent = `保存失败：${err instanceof Error ? err.message : String(err)}`;
      } finally {
        btn.disabled = false;
      }
    });
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'l2y:host:init' || !event.ports || !event.ports[0]) return;
    if (state.port) return;
    const port = event.ports[0];
    state.port = port;
    if (data.theme === 'dark' || data.theme === 'light') {
      document.documentElement.dataset.theme = data.theme;
    }
    port.onmessage = (msgEvent) => {
      const msg = msgEvent.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'l2y:rpc:res') {
        const entry = state.pending.get(msg.id);
        if (!entry) return;
        window.clearTimeout(entry.timer);
        state.pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(msg.error || '宿主调用失败'));
      } else if (msg.type === 'l2y:theme') {
        if (msg.theme === 'dark' || msg.theme === 'light') {
          document.documentElement.dataset.theme = msg.theme;
        }
      } else if (msg.type === 'l2y:host_state') {
        if (msg.plugin) state.hostPlugin = msg.plugin;
        if (Array.isArray(msg.personas)) state.hostPersonas = msg.personas;
        renderHeader();
        populatePolicyForm(false);
      }
    };
    port.start();
    void refreshAll({ withTargets: true, forcePolicy: true });
  });

  wireUiEvents();
  window.parent.postMessage({ type: 'l2y:ui:hello' }, '*');

  window.setInterval(() => {
    if (!state.autoRefresh || document.hidden || !state.port) return;
    void refreshAll();
  }, 2000);
})();
