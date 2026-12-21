import path from 'node:path';

interface ShellSegment {
  tokens: string[];
  separatorAfter: string;
}

function lexShellSegments(command: string): { segments: ShellSegment[]; unquotedText: string } {
  const segments: ShellSegment[] = [];
  let tokens: string[] = [];
  let currentToken = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let inComment = false;
  let unquotedText = '';

  const flushToken = () => {
    if (hasToken) {
      tokens.push(currentToken);
      currentToken = '';
      hasToken = false;
    }
  };

  const flushSegment = (separatorAfter: string) => {
    flushToken();
    if (tokens.length > 0 || separatorAfter) {
      segments.push({ tokens, separatorAfter });
      tokens = [];
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (inComment) {
      if (ch === '\n') {
        inComment = false;
        unquotedText += ch;
        flushSegment('\n');
      }
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        currentToken += ch;
      }
      hasToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        currentToken += command[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        currentToken += ch;
      }
      hasToken = true;
      continue;
    }

    // Outside quotes
    if (ch === '#' && !hasToken) {
      inComment = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      const next = command[++i];
      if (next !== '\n') {
        currentToken += next;
        hasToken = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') {
      unquotedText += ch;
      if (ch === '\n') {
        flushSegment('\n');
      } else {
        flushToken();
      }
      continue;
    }
    if (ch === ';') {
      unquotedText += ch;
      flushSegment(';');
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') {
      unquotedText += '&&';
      flushSegment('&&');
      i++;
      continue;
    }
    if (ch === '|') {
      if (command[i + 1] === '|') {
        unquotedText += '||';
        flushSegment('||');
        i++;
      } else {
        unquotedText += '|';
        flushSegment('|');
      }
      continue;
    }

    unquotedText += ch;
    currentToken += ch;
    hasToken = true;
  }

  flushSegment('');
  return { segments, unquotedText };
}

function unwrapCommandTokens(rawTokens: string[]): { cmd: string; args: string[] } {
  let idx = 0;
  // Skip leading env assignments (VAR=val)
  while (idx < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[idx])) {
    idx++;
  }
  const wrappers = new Set(['sudo', 'command', 'env', 'nohup', 'nice', 'time']);
  while (idx < rawTokens.length) {
    const base = path.posix.basename(rawTokens[idx].replace(/^\\/, ''));
    if (wrappers.has(base)) {
      idx++;
      // Skip options passed to sudo/env/nice (e.g. sudo -u root, env -i)
      while (idx < rawTokens.length && rawTokens[idx].startsWith('-')) {
        const flag = rawTokens[idx++];
        if ((flag === '-u' || flag === '-g' || flag === '-n') && idx < rawTokens.length) {
          idx++;
        }
      }
      while (idx < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[idx])) {
        idx++;
      }
      continue;
    }
    break;
  }
  if (idx >= rawTokens.length) {
    return { cmd: '', args: [] };
  }
  const cmd = path.posix.basename(rawTokens[idx].replace(/^\\/, '')).toLowerCase();
  return { cmd, args: rawTokens.slice(idx + 1) };
}

const CATASTROPHIC_RM_TARGETS = new Set([
  '/',
  '/*',
  '~',
  '~/',
  '~/*',
  '$HOME',
  '${HOME}',
  '$HOME/',
  '$HOME/*',
  '${HOME}/',
  '${HOME}/*',
  '*',
  './*',
]);

const BLOCK_DEV_RE =
  /^\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|disk\d+)$/;
const DD_OF_BLOCK_DEV_RE =
  /^of=\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|disk\d+)$/;
const FORK_BOMB_RE = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;
const SHELL_EXEC_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

export function analyzeShellStaticHardBlock(command: string): {
  hardBlocked: boolean;
  reasons: string[];
} {
  const { segments, unquotedText } = lexShellSegments(command);
  const reasons: string[] = [];

  if (FORK_BOMB_RE.test(unquotedText)) {
    reasons.push('Fork 炸弹');
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.tokens.length === 0) continue;
    const { cmd, args } = unwrapCommandTokens(seg.tokens);
    if (!cmd) continue;

    if (cmd === 'rm') {
      let hasR = false;
      let hasF = false;
      let stopFlags = false;
      const targets: string[] = [];
      for (const arg of args) {
        if (!stopFlags && arg === '--') {
          stopFlags = true;
          continue;
        }
        if (!stopFlags && arg.startsWith('--')) {
          if (arg === '--recursive') hasR = true;
          else if (arg === '--force') hasF = true;
          continue;
        }
        if (!stopFlags && arg.startsWith('-') && arg.length > 1) {
          const flags = arg.slice(1);
          if (flags.includes('r') || flags.includes('R')) hasR = true;
          if (flags.includes('f')) hasF = true;
          continue;
        }
        targets.push(arg);
      }
      if (hasR && hasF && targets.some((t) => CATASTROPHIC_RM_TARGETS.has(t))) {
        reasons.push('疑似高危递归删除 (rm)');
      }
    } else if (cmd === 'dd') {
      if (args.some((arg) => DD_OF_BLOCK_DEV_RE.test(arg))) {
        reasons.push('高危裸块设备覆写 (dd)');
      }
    } else if (/^mkfs(?:\.[a-z0-9]+)?$/.test(cmd)) {
      if (args.some((arg) => !arg.startsWith('-') && BLOCK_DEV_RE.test(arg))) {
        reasons.push('高危块设备格式化 (mkfs)');
      }
    } else if ((cmd === 'curl' || cmd === 'wget') && seg.separatorAfter === '|') {
      const nextSeg = segments[i + 1];
      if (nextSeg) {
        const next = unwrapCommandTokens(nextSeg.tokens);
        if (SHELL_EXEC_NAMES.has(next.cmd)) {
          reasons.push('远程脚本管道直接执行');
        }
      }
    }
  }

  return {
    hardBlocked: reasons.length > 0,
    reasons: Array.from(new Set(reasons)),
  };
}
