import {
  Bot,
  Braces,
  File,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Image as ImageIcon,
  Info,
  Puzzle,
  Settings,
  Sparkles,
  TerminalSquare,
} from 'lucide-react';

function folderColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower === '.godot' || lower === 'src' || lower === 'apps' || lower === 'tools' || lower === '.github') {
    return '#4daafc';
  }
  if (lower === 'assets' || lower === 'public' || lower === 'images' || lower === 'packages') {
    return '#e2b86b';
  }
  if (lower === 'shaders' || lower === 'components' || lower === 'styles' || lower === 'routes') {
    return '#c586c0';
  }
  if (lower === 'scenes' || lower === 'docs' || lower === 'core' || lower === 'adapters') {
    return '#4ec9b0';
  }
  if (lower === 'scripts' || lower === 'db' || lower === 'test' || lower === 'tests') {
    return '#82aaff';
  }
  return '#9da5b4';
}

export function FolderTypeIcon({
  name,
  open = false,
  size = 15,
}: {
  name: string;
  open?: boolean;
  size?: number;
}) {
  const color = folderColor(name);
  const Icon = open ? FolderOpen : Folder;
  return <Icon size={size} style={{ color }} className="shrink-0" aria-hidden="true" />;
}

export function FileTypeIcon({ name, size = 15 }: { name: string; size?: number }) {
  const lower = name.toLowerCase();

  if (lower === 'readme.md' || lower === 'readme') {
    return <Info size={size} style={{ color: '#4fc1ff' }} className="shrink-0" aria-hidden="true" />;
  }
  if (lower === 'agents.md' || lower === 'claude.md') {
    return <Bot size={size} style={{ color: '#e06c75' }} className="shrink-0" aria-hidden="true" />;
  }
  if (lower.startsWith('.git')) {
    return <GitBranch size={size} style={{ color: '#f14e32' }} className="shrink-0" aria-hidden="true" />;
  }
  if (
    lower === '.editorconfig' ||
    lower.startsWith('.env') ||
    lower.startsWith('tsconfig') ||
    lower.includes('.config.')
  ) {
    return <Settings size={size} style={{ color: '#9cdcfe' }} className="shrink-0" aria-hidden="true" />;
  }

  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';

  switch (ext) {
    case 'svg':
      return <Sparkles size={size} style={{ color: '#f5b841' }} className="shrink-0" aria-hidden="true" />;
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'webp':
    case 'ico':
      return <ImageIcon size={size} style={{ color: '#4ec9b0' }} className="shrink-0" aria-hidden="true" />;
    case 'tscn':
    case 'tres':
    case 'godot':
      return <Puzzle size={size} style={{ color: '#57c785' }} className="shrink-0" aria-hidden="true" />;
    case 'ts':
    case 'tsx':
      return <FileCode2 size={size} style={{ color: '#4daafc' }} className="shrink-0" aria-hidden="true" />;
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return <FileCode2 size={size} style={{ color: '#f1e05a' }} className="shrink-0" aria-hidden="true" />;
    case 'json':
    case 'jsonc':
      return <Braces size={size} style={{ color: '#e5c07b' }} className="shrink-0" aria-hidden="true" />;
    case 'css':
    case 'scss':
    case 'less':
      return <FileCode2 size={size} style={{ color: '#c586c0' }} className="shrink-0" aria-hidden="true" />;
    case 'html':
    case 'vue':
    case 'svelte':
      return <FileCode2 size={size} style={{ color: '#e06c75' }} className="shrink-0" aria-hidden="true" />;
    case 'py':
    case 'rs':
    case 'go':
    case 'c':
    case 'cpp':
    case 'h':
    case 'java':
    case 'gd':
      return <FileCode2 size={size} style={{ color: '#61afef' }} className="shrink-0" aria-hidden="true" />;
    case 'sh':
    case 'zsh':
    case 'bash':
      return <TerminalSquare size={size} style={{ color: '#73c991' }} className="shrink-0" aria-hidden="true" />;
    case 'csv':
    case 'xlsx':
      return <FileSpreadsheet size={size} style={{ color: '#73c991' }} className="shrink-0" aria-hidden="true" />;
    case 'md':
    case 'mdx':
    case 'txt':
    case 'yaml':
    case 'yml':
    case 'toml':
      return <FileText size={size} style={{ color: '#9aa5ce' }} className="shrink-0" aria-hidden="true" />;
    default:
      return <File size={size} style={{ color: '#8b949e' }} className="shrink-0" aria-hidden="true" />;
  }
}
