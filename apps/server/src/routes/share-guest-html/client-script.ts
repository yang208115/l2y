export function renderGuestShareClientScript(bootJson: string): string {
  return `    (function () {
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
    })();`;
}
