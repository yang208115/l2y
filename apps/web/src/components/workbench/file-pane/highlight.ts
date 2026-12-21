import hljs from 'highlight.js/lib/common';
import type { WorkbenchFilePayload } from '../../../api/client.js';

export interface OpenFileTabState {
  path: string;
  absPath?: string;
  name: string;
  inWorkspace: boolean;
  readOnly: boolean;
  payload?: WorkbenchFilePayload;
  draftContent?: string;
  loading: boolean;
  error?: string;
}

export interface FilePaneProps {
  workspacePath: string;
  dark: boolean;
  visible?: boolean;
  requestedFile?: {
    path: string;
    line?: number;
    endLine?: number;
    payload?: WorkbenchFilePayload;
    seq: number;
  };
  refreshKey?: number;
  onBindWorkspace: () => void;
}

export function detectHljsLanguage(fileName: string): string | undefined {
  const lower = fileName.toLowerCase();
  if (lower === 'dockerfile') return 'dockerfile';
  if (lower === 'makefile') return 'makefile';
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    json: 'json',
    jsonc: 'json',
    css: 'css',
    scss: 'scss',
    less: 'less',
    html: 'xml',
    htm: 'xml',
    svg: 'xml',
    vue: 'xml',
    svelte: 'xml',
    md: 'markdown',
    mdx: 'markdown',
    py: 'python',
    rs: 'rust',
    go: 'go',
    java: 'java',
    kt: 'kotlin',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    hpp: 'cpp',
    cs: 'csharp',
    rb: 'ruby',
    php: 'php',
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'ini',
    ini: 'ini',
    tscn: 'ini',
    tres: 'ini',
    godot: 'ini',
    cfg: 'ini',
    env: 'ini',
    editorconfig: 'ini',
    sql: 'sql',
    diff: 'diff',
    patch: 'diff',
    gd: 'python',
  };
  const lang = map[ext];
  return lang && hljs.getLanguage(lang) ? lang : undefined;
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Splits highlight.js HTML output across newlines while preserving open `<span ...>` tags
 * so multi-line comments and template literals retain accurate highlighting on every line.
 */
export function splitHighlightedHtmlLines(html: string): string[] {
  const rawLines = html.split('\n');
  const result: string[] = [];
  let openStack: string[] = [];
  const tagRegex = /<\/?span\b[^>]*>/g;

  for (const rawLine of rawLines) {
    const prefix = openStack.join('');
    let match: RegExpExecArray | null;
    tagRegex.lastIndex = 0;
    const nextStack = [...openStack];
    while ((match = tagRegex.exec(rawLine)) !== null) {
      const tag = match[0];
      if (tag.startsWith('</')) {
        nextStack.pop();
      } else if (!tag.endsWith('/>')) {
        nextStack.push(tag);
      }
    }
    const suffix = '</span>'.repeat(nextStack.length);
    result.push(`${prefix}${rawLine}${suffix}`);
    openStack = nextStack;
  }
  return result;
}

export function highlightCodeLines(content: string, fileName: string): string[] {
  if (!content) return [''];
  const normalized = content.replace(/\r\n/g, '\n');
  // Cap expensive tokenization on massive files (> 180 KB) for instant responsiveness.
  if (normalized.length > 180_000) {
    return normalized.split('\n').map(escapeHtml);
  }
  const lang = detectHljsLanguage(fileName);
  try {
    const highlighted = lang
      ? hljs.highlight(normalized, { language: lang, ignoreIllegals: true }).value
      : escapeHtml(normalized);
    return splitHighlightedHtmlLines(highlighted);
  } catch {
    return normalized.split('\n').map(escapeHtml);
  }
}
