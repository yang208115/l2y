function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

export function renderGuestShareHtml(options: {
  token: string;
  title: string;
  error?: string;
}): string {
  const safeTitle = escapeHtml(options.title || 'l2y 外部协作');
  const safeError = options.error ? escapeHtml(options.error) : '';
  const bootJson = escapeJsonForScript({
    token: options.token,
    hasError: Boolean(options.error),
    error: options.error ?? '',
  });

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>${safeTitle} · l2y 外部协作</title>
  <style>
    :root {
      --bg: #faf7f2;
      --surface: #fffdf9;
      --surface-2: #f3ede3;
      --border: #e2d8ca;
      --border-strong: #cfc1ad;
      --ink: #2b2620;
      --ink-2: #5c5347;
      --ink-3: #8a7f70;
      --accent: #a66a3e;
      --accent-hover: #8f5730;
      --teal: #1d6f6a;
      --teal-soft: #e6f3f2;
      --danger: #b44332;
      --danger-soft: #faeae7;
      --radius: 12px;
      --shadow: 0 2px 10px rgba(43, 38, 32, 0.06);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #171411;
        --surface: #211d18;
        --surface-2: #2b251f;
        --border: #383028;
        --border-strong: #4e4338;
        --ink: #f3ede3;
        --ink-2: #cabfab;
        --ink-3: #968a7a;
        --accent: #d49b6a;
        --accent-hover: #e0af84;
        --teal: #58bfb7;
        --teal-soft: rgba(88, 191, 183, 0.14);
        --danger: #e47d6c;
        --danger-soft: rgba(228, 125, 108, 0.16);
        --shadow: 0 2px 12px rgba(0, 0, 0, 0.28);
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
      font-size: 14px;
      line-height: 1.55;
    }
    .shell {
      display: flex;
      flex-direction: column;
      height: 100%;
      max-width: 920px;
      margin: 0 auto;
      background: var(--surface);
      border-left: 1px solid var(--border);
      border-right: 1px solid var(--border);
    }
    @media (max-width: 940px) {
      .shell { border-left: none; border-right: none; }
    }
    .topbar {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      flex-shrink: 0;
    }
    .brand {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      background: var(--accent);
      color: #fff;
      font-weight: 700;
      font-size: 13px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .title-wrap { min-width: 0; flex: 1; }
    .room-title {
      font-size: 15px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .room-meta {
      font-size: 12px;
      color: var(--ink-3);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 12px;
      border-radius: 9px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--ink);
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.15s, border-color 0.15s;
    }
    .btn:hover:not(:disabled) { background: var(--surface-2); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }
    .bg-card {
      margin: 0;
      padding: 10px 16px;
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
      font-size: 12.5px;
      color: var(--ink-2);
      flex-shrink: 0;
    }
    .bg-card summary {
      cursor: pointer;
      font-weight: 600;
      color: var(--ink);
      user-select: none;
    }
    .bg-text {
      margin-top: 6px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .timeline {
      flex: 1;
      overflow-y: auto;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .empty-state {
      margin: auto;
      text-align: center;
      color: var(--ink-3);
      max-width: 420px;
      padding: 24px;
    }
    .msg {
      padding: 10px 13px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--bg);
    }
    .msg.external {
      border-color: rgba(29, 111, 106, 0.35);
      background: var(--teal-soft);
    }
    .msg.user {
      background: var(--surface-2);
    }
    .msg.system {
      border-style: dashed;
      background: transparent;
      color: var(--ink-3);
      font-size: 12px;
      padding: 6px 10px;
    }
    .msg-head {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 4px;
      font-size: 12px;
    }
    .msg-sender { font-weight: 600; color: var(--ink); }
    .badge {
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 11px;
      border: 1px solid var(--border);
      color: var(--ink-2);
      background: var(--surface);
    }
    .badge.external {
      color: var(--teal);
      border-color: rgba(29, 111, 106, 0.35);
      background: var(--surface);
    }
    .msg-time { color: var(--ink-3); margin-left: auto; font-variant-numeric: tabular-nums; }
    .msg-body {
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 13.5px;
    }
    .msg-files {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 8px;
    }
    .file-link {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 9px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--ink);
      text-decoration: none;
      font-size: 12px;
    }
    .file-link:hover { background: var(--surface-2); }
    .banner {
      padding: 9px 16px;
      font-size: 12.5px;
      border-top: 1px solid var(--border);
      background: var(--danger-soft);
      color: var(--danger);
      flex-shrink: 0;
    }
    .composer-wrap {
      border-top: 1px solid var(--border);
      background: var(--surface);
      padding: 12px 16px;
      flex-shrink: 0;
    }
    .composer-wrap.dragover {
      background: var(--teal-soft);
      border-top-color: var(--teal);
    }
    .join-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .input, .textarea {
      border: 1px solid var(--border-strong);
      border-radius: 9px;
      background: var(--bg);
      color: var(--ink);
      padding: 8px 10px;
      font-family: inherit;
      font-size: 13.5px;
      outline: none;
    }
    .input:focus, .textarea:focus {
      border-color: var(--accent);
    }
    .textarea {
      width: 100%;
      min-height: 68px;
      max-height: 200px;
      resize: vertical;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 8px;
      align-items: center;
    }
    .chip {
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--ink-2);
      font-size: 12px;
      cursor: pointer;
    }
    .chip:hover { border-color: var(--accent); color: var(--ink); }
    .pending-files {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin: 8px 0 0;
    }
    .pending-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 8px;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      font-size: 12px;
    }
    .pending-chip button {
      border: none;
      background: none;
      color: var(--ink-3);
      cursor: pointer;
      padding: 0 2px;
      font-size: 14px;
      line-height: 1;
    }
    .composer-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 8px;
      flex-wrap: wrap;
    }
    .hint { font-size: 12px; color: var(--ink-3); }
    .toast {
      position: fixed;
      top: 16px;
      right: 16px;
      background: var(--ink);
      color: var(--bg);
      padding: 8px 13px;
      border-radius: 9px;
      font-size: 12.5px;
      box-shadow: var(--shadow);
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s;
      z-index: 50;
    }
    .toast.show { opacity: 1; }
    .error-page {
      margin: auto;
      max-width: 460px;
      padding: 28px;
      text-align: center;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 16px;
    }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand">l2y</div>
      <div class="title-wrap">
        <div class="room-title" id="roomTitle">${safeTitle}</div>
        <div class="room-meta" id="roomMeta">正在加载协作房间...</div>
      </div>
      <button type="button" class="btn hidden" id="copyAiBtn">复制给你的 AI</button>
    </header>

    ${options.error ? `
    <div class="error-page">
      <h2 style="margin:0 0 8px;font-size:18px;">无法访问协作分享</h2>
      <p style="margin:0;color:var(--ink-2);">${safeError}</p>
    </div>
    ` : `
    <details class="bg-card hidden" id="bgCard" open>
      <summary>任务背景与协作说明</summary>
      <div class="bg-text" id="bgText"></div>
    </details>

    <main class="timeline" id="timeline">
      <div class="empty-state" id="emptyState">正在读取房间消息...</div>
    </main>

    <div class="banner hidden" id="statusBanner"></div>

    <section class="composer-wrap" id="composerWrap">
      <form id="joinForm" class="join-row hidden">
        <input type="text" class="input" id="joinName" placeholder="起个名字加入协作（如 Gemini-3D / 美术）" maxlength="24" style="flex:1;min-width:180px;" required />
        <button type="submit" class="btn btn-primary" id="joinBtn">加入协作</button>
      </form>

      <div id="chatComposer" class="hidden">
        <div class="chips" id="mentionChips"></div>
        <textarea class="textarea" id="msgInput" placeholder="输入说明、结论或需求；点击上方 @ 按钮可直接唤醒对应本地 Agent（支持拖拽文件上传 .glb / .fbx / 图片 / 文档）"></textarea>
        <div class="pending-files hidden" id="pendingFiles"></div>
        <div class="composer-actions">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <input type="file" id="fileInput" multiple hidden accept=".glb,.gltf,.fbx,.obj,.mtl,.stl,.blend,.png,.jpg,.jpeg,.webp,.gif,.svg,.pdf,.md,.txt,.json,.zip,.ogg,.wav,.mp3,.mp4,.webm,.mov,.ttf,.otf,.woff2" />
            <button type="button" class="btn" id="uploadBtn">上传文件</button>
            <span class="hint" id="identityHint"></span>
          </div>
          <button type="button" class="btn btn-primary" id="sendBtn">发送</button>
        </div>
      </div>

      <div id="viewOnlyHint" class="hint hidden">当前分享链接为只读模式，无法发言或上传文件。</div>
    </section>
    `}
  </div>
  <div class="toast" id="toast"></div>

  <script>
    (function () {
      const boot = ${bootJson};
      if (boot.hasError) return;

      const rootToken = boot.token;
      const storageKey = 'l2y.guest.token.' + rootToken;
      let guestToken = '';
      try { guestToken = localStorage.getItem(storageKey) || ''; } catch (_) {}

      let state = null;
      let cursor = 0;
      let seenIds = new Set();
      let pendingUploads = [];
      let uploading = false;
      let sending = false;
      let pollTimer = null;
      let pollAbort = null;
      let stopped = false;

      const elTitle = document.getElementById('roomTitle');
      const elMeta = document.getElementById('roomMeta');
      const elCopyAi = document.getElementById('copyAiBtn');
      const elBgCard = document.getElementById('bgCard');
      const elBgText = document.getElementById('bgText');
      const elTimeline = document.getElementById('timeline');
      const elEmpty = document.getElementById('emptyState');
      const elBanner = document.getElementById('statusBanner');
      const elComposerWrap = document.getElementById('composerWrap');
      const elJoinForm = document.getElementById('joinForm');
      const elJoinName = document.getElementById('joinName');
      const elJoinBtn = document.getElementById('joinBtn');
      const elChatComposer = document.getElementById('chatComposer');
      const elMentionChips = document.getElementById('mentionChips');
      const elMsgInput = document.getElementById('msgInput');
      const elPendingFiles = document.getElementById('pendingFiles');
      const elFileInput = document.getElementById('fileInput');
      const elUploadBtn = document.getElementById('uploadBtn');
      const elIdentityHint = document.getElementById('identityHint');
      const elSendBtn = document.getElementById('sendBtn');
      const elViewOnlyHint = document.getElementById('viewOnlyHint');
      const elToast = document.getElementById('toast');

      function activeToken() {
        return guestToken || rootToken;
      }
      function apiUrl(suffix) {
        return '/s/' + encodeURIComponent(activeToken()) + '/api' + suffix;
      }
      function toast(text) {
        elToast.textContent = text;
        elToast.classList.add('show');
        clearTimeout(toast._t);
        toast._t = setTimeout(function () { elToast.classList.remove('show'); }, 2200);
      }
      function formatSize(bytes) {
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
      }
      function formatTime(ts) {
        try {
          return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
        } catch (_) { return ''; }
      }
      function roleLabel(type) {
        if (type === 'user') return '主人';
        if (type === 'external') return '外部';
        if (type === 'personal') return 'Personal';
        if (type === 'codex') return 'Codex';
        if (type === 'agy') return 'AGY';
        return '系统';
      }
      function showBanner(text) {
        if (!text) {
          elBanner.textContent = '';
          elBanner.classList.add('hidden');
          return;
        }
        elBanner.textContent = text;
        elBanner.classList.remove('hidden');
      }
      function renderMentionChips(participants) {
        elMentionChips.textContent = '';
        const label = document.createElement('span');
        label.className = 'hint';
        label.textContent = '快捷唤醒：';
        elMentionChips.appendChild(label);
        (participants || []).forEach(function (agent) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'chip';
          btn.textContent = '@' + agent;
          btn.addEventListener('click', function () {
            const cur = elMsgInput.value;
            const prefix = '@' + agent + ' ';
            if (!cur.includes('@' + agent)) {
              elMsgInput.value = (cur && !cur.endsWith(' ') && !cur.endsWith('\\n') ? cur + ' ' : cur) + prefix;
            }
            elMsgInput.focus();
          });
          elMentionChips.appendChild(btn);
        });
      }
      function renderPendingFiles() {
        elPendingFiles.textContent = '';
        if (pendingUploads.length === 0) {
          elPendingFiles.classList.add('hidden');
          return;
        }
        elPendingFiles.classList.remove('hidden');
        pendingUploads.forEach(function (file, idx) {
          const chip = document.createElement('span');
          chip.className = 'pending-chip';
          const name = document.createElement('span');
          name.textContent = file.title + ' (' + formatSize(file.byteSize) + ')';
          const rm = document.createElement('button');
          rm.type = 'button';
          rm.setAttribute('aria-label', '移除附件');
          rm.textContent = '×';
          rm.addEventListener('click', function () {
            pendingUploads.splice(idx, 1);
            renderPendingFiles();
          });
          chip.appendChild(name);
          chip.appendChild(rm);
          elPendingFiles.appendChild(chip);
        });
      }
      function appendMessage(msg) {
        if (!msg || !msg.id || seenIds.has(msg.id)) return;
        seenIds.add(msg.id);
        if (elEmpty && elEmpty.parentNode) elEmpty.remove();

        const item = document.createElement('article');
        item.className = 'msg ' + (msg.senderType || '');

        if (msg.senderType === 'system') {
          item.textContent = msg.content || '';
          elTimeline.appendChild(item);
          return;
        }

        const head = document.createElement('div');
        head.className = 'msg-head';

        const sender = document.createElement('span');
        sender.className = 'msg-sender';
        sender.textContent = msg.senderName || roleLabel(msg.senderType);
        head.appendChild(sender);

        const badge = document.createElement('span');
        badge.className = 'badge ' + (msg.senderType === 'external' ? 'external' : '');
        badge.textContent = roleLabel(msg.senderType);
        head.appendChild(badge);

        if (msg.targetAgent) {
          const target = document.createElement('span');
          target.className = 'badge';
          target.textContent = '→ @' + msg.targetAgent;
          head.appendChild(target);
        }

        const time = document.createElement('span');
        time.className = 'msg-time';
        time.textContent = formatTime(msg.createdAt);
        head.appendChild(time);
        item.appendChild(head);

        if (msg.content) {
          const body = document.createElement('div');
          body.className = 'msg-body';
          body.textContent = msg.content;
          item.appendChild(body);
        }

        if (Array.isArray(msg.files) && msg.files.length > 0) {
          const filesWrap = document.createElement('div');
          filesWrap.className = 'msg-files';
          msg.files.forEach(function (f) {
            const link = document.createElement('a');
            link.className = 'file-link';
            link.href = f.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = f.title + ' · ' + formatSize(f.byteSize || 0);
            filesWrap.appendChild(link);
          });
          item.appendChild(filesWrap);
        }

        elTimeline.appendChild(item);
      }
      function scrollToBottom(force) {
        const dist = elTimeline.scrollHeight - elTimeline.scrollTop - elTimeline.clientHeight;
        if (force || dist < 120) {
          elTimeline.scrollTop = elTimeline.scrollHeight;
        }
      }
      function applyState(next) {
        state = next;
        elTitle.textContent = next.title || 'l2y 协作房间';
        const parts = [];
        if (Array.isArray(next.participants) && next.participants.length > 0) {
          parts.push('本地 Agent：' + next.participants.map(function (a) { return '@' + a; }).join(' '));
        }
        parts.push(next.allowWakeAgents ? '允许 @ 自动唤醒' : '不自动唤醒');
        if (next.expiresAt) {
          parts.push('有效至 ' + new Date(next.expiresAt).toLocaleDateString('zh-CN'));
        }
        elMeta.textContent = parts.join(' · ');

        if (next.background) {
          elBgText.textContent = next.background;
          elBgCard.classList.remove('hidden');
        } else {
          elBgCard.classList.add('hidden');
        }

        if (next.copyForAiText) {
          elCopyAi.classList.remove('hidden');
        }

        if (next.status === 'paused') {
          showBanner('分享已暂停，暂时不能发言或上传文件。');
        } else if (next.wakePaused) {
          showBanner('连续自动唤醒已达上限，当前已暂停自动唤醒（消息仍可正常发送）。');
        } else {
          showBanner('');
        }

        const canWrite = next.permission === 'collaborate' && next.status === 'active';
        elJoinForm.classList.toggle('hidden', !canWrite || Boolean(next.me));
        elChatComposer.classList.toggle('hidden', !canWrite || !next.me);
        elViewOnlyHint.classList.toggle('hidden', next.permission !== 'view');

        if (next.me) {
          elIdentityHint.textContent = '当前身份：@' + next.me.name;
        }
        renderMentionChips(next.participants || []);
      }

      async function loadState(fallbackOnGuestError) {
        try {
          const res = await fetch(apiUrl('/state'), { cache: 'no-store' });
          const data = await res.json().catch(function () { return {}; });
          if (!res.ok) {
            if (fallbackOnGuestError && guestToken && (res.status === 401 || res.status === 404 || res.status === 410)) {
              guestToken = '';
              try { localStorage.removeItem(storageKey); } catch (_) {}
              return loadState(false);
            }
            showBanner(data.error || '分享链接无效或已失效');
            stopped = true;
            return null;
          }
          applyState(data);
          return data;
        } catch (_) {
          showBanner('连接失败，正在重试...');
          return null;
        }
      }

      async function pollMessages(initial) {
        if (stopped) return;
        const nearBottom = initial || (elTimeline.scrollHeight - elTimeline.scrollTop - elTimeline.clientHeight < 120);
        try {
          if (pollAbort) pollAbort.abort();
          pollAbort = new AbortController();
          const wait = initial ? 0 : 25;
          const res = await fetch(apiUrl('/messages?after=' + cursor + '&wait=' + wait + '&limit=100'), {
            cache: 'no-store',
            signal: pollAbort.signal,
          });
          const data = await res.json().catch(function () { return {}; });
          if (res.status === 410) {
            showBanner(data.error || '分享已过期或已撤回');
            stopped = true;
            return;
          }
          if (res.ok && Array.isArray(data.messages)) {
            if (data.messages.length === 0 && initial && elEmpty) {
              elEmpty.textContent = '还没有消息。你可以上传模型/文件，或 @ 房间里的本地 Agent 开始协作。';
            }
            data.messages.forEach(appendMessage);
            if (typeof data.cursor === 'number' && data.cursor > cursor) {
              cursor = data.cursor;
            }
            if (data.status === 'paused') {
              showBanner('分享已暂停，暂时不能发言或上传文件。');
            }
            if (data.messages.length > 0) scrollToBottom(nearBottom);
          }
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
        if (!stopped) {
          pollTimer = setTimeout(function () { void pollMessages(false); }, initial ? 200 : 800);
        }
      }

      async function uploadFiles(fileList) {
        if (!fileList || fileList.length === 0 || uploading) return;
        if (!guestToken) {
          toast('请先起名加入协作');
          return;
        }
        uploading = true;
        elUploadBtn.disabled = true;
        elUploadBtn.textContent = '上传中...';
        try {
          for (const file of Array.from(fileList)) {
            const fd = new FormData();
            fd.append('file', file);
            const res = await fetch('/s/' + encodeURIComponent(activeToken()) + '/files', {
              method: 'POST',
              body: fd,
              headers: { Accept: 'application/json' },
            });
            const data = await res.json().catch(function () { return {}; });
            if (!res.ok) {
              toast(data.error || ('上传失败：' + file.name));
              continue;
            }
            if (data.artifact) {
              pendingUploads.push(data.artifact);
            }
          }
          renderPendingFiles();
          if (pendingUploads.length > 0) toast('文件已上传，点「发送」即可提交给房间');
        } catch (_) {
          toast('上传失败，请检查网络连接');
        } finally {
          uploading = false;
          elUploadBtn.disabled = false;
          elUploadBtn.textContent = '上传文件';
          elFileInput.value = '';
        }
      }

      async function sendMessage() {
        if (sending || uploading) return;
        const text = elMsgInput.value.trim();
        const fileIds = pendingUploads.map(function (f) { return f.id; });
        if (!text && fileIds.length === 0) return;
        sending = true;
        elSendBtn.disabled = true;
        try {
          const res = await fetch(apiUrl('/messages'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: text, files: fileIds }),
          });
          const data = await res.json().catch(function () { return {}; });
          if (!res.ok) {
            toast(data.error || '发送失败');
            return;
          }
          elMsgInput.value = '';
          pendingUploads = [];
          renderPendingFiles();
          // A concurrent reply may precede our message. Let polling deliver gaps in order.
          if (data.message && data.message.seq === cursor + 1) {
            appendMessage(data.message);
            cursor = data.message.seq;
            scrollToBottom(true);
          }
          if (data.wakeStatus === 'dispatched') {
            toast('已发送并唤醒 @' + data.targetAgent);
          } else if (data.wakeStatus === 'queued') {
            toast('房间忙碌，已排队等待唤醒 @' + data.targetAgent);
          } else if (data.wakeStatus === 'paused_limit') {
            toast('消息已发送，但连续自动唤醒已达上限');
          } else {
            toast('已发送');
          }
        } catch (_) {
          toast('发送失败，请重试');
        } finally {
          sending = false;
          elSendBtn.disabled = false;
        }
      }

      elJoinForm.addEventListener('submit', async function (e) {
        e.preventDefault();
        const name = elJoinName.value.trim();
        if (!name) return;
        elJoinBtn.disabled = true;
        try {
          const res = await fetch('/s/' + encodeURIComponent(rootToken) + '/api/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name, kind: 'human' }),
          });
          const data = await res.json().catch(function () { return {}; });
          if (!res.ok) {
            toast(data.error || '加入失败');
            return;
          }
          if (data.guestToken) {
            guestToken = data.guestToken;
            try { localStorage.setItem(storageKey, guestToken); } catch (_) {}
          }
          toast('已加入，身份：@' + (data.guest && data.guest.name ? data.guest.name : name));
          await loadState(false);
        } catch (_) {
          toast('加入失败，请重试');
        } finally {
          elJoinBtn.disabled = false;
        }
      });

      elCopyAi.addEventListener('click', async function () {
        if (!state || !state.copyForAiText) return;
        try {
          await navigator.clipboard.writeText(state.copyForAiText);
          toast('已复制 AI 接入说明');
        } catch (_) {
          prompt('请复制以下内容发给你的 AI：', state.copyForAiText);
        }
      });

      elUploadBtn.addEventListener('click', function () { elFileInput.click(); });
      elFileInput.addEventListener('change', function () { void uploadFiles(elFileInput.files); });
      elSendBtn.addEventListener('click', function () { void sendMessage(); });
      elMsgInput.addEventListener('keydown', function (e) {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          void sendMessage();
        }
      });

      ['dragenter', 'dragover'].forEach(function (ev) {
        elComposerWrap.addEventListener(ev, function (e) {
          e.preventDefault();
          if (state && state.me && state.permission === 'collaborate') {
            elComposerWrap.classList.add('dragover');
          }
        });
      });
      ['dragleave', 'drop'].forEach(function (ev) {
        elComposerWrap.addEventListener(ev, function (e) {
          e.preventDefault();
          elComposerWrap.classList.remove('dragover');
        });
      });
      elComposerWrap.addEventListener('drop', function (e) {
        if (e.dataTransfer && e.dataTransfer.files) {
          void uploadFiles(e.dataTransfer.files);
        }
      });

      window.addEventListener('beforeunload', function () {
        stopped = true;
        if (pollTimer) clearTimeout(pollTimer);
        if (pollAbort) pollAbort.abort();
      });

      void loadState(true).then(function (ok) {
        if (ok) void pollMessages(true);
      });
    })();
  </script>
</body>
</html>`;
}
