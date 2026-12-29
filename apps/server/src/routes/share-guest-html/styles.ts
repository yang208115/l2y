export const GUEST_SHARE_STYLES = `    :root {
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
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
      font-size: 14px;
      line-height: 1.55;
      -webkit-text-size-adjust: 100%;
      overscroll-behavior-y: none;
    }
    button, summary { touch-action: manipulation; }
    .shell {
      display: flex;
      flex-direction: column;
      height: 100dvh;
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
      padding: max(12px, env(safe-area-inset-top)) 16px 12px;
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
      padding: 12px 16px max(12px, env(safe-area-inset-bottom));
      flex-shrink: 0;
    }
    @media (max-width: 780px) {
      .input, .textarea {
        font-size: 16px;
      }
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
    .hidden { display: none !important; }`;
