import { renderGuestShareClientScript } from './share-guest-html/client-script.js';
import { GUEST_SHARE_STYLES } from './share-guest-html/styles.js';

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
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />
  <meta name="referrer" content="no-referrer" />
  <title>${safeTitle} · l2y 外部协作</title>
  <style>
${GUEST_SHARE_STYLES}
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
${renderGuestShareClientScript(bootJson)}
  </script>
</body>
</html>`;
}
