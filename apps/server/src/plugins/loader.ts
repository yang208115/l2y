import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PluginAgentSlugSchema,
  McpServerSlugSchema,
  PluginManifestSchema,
  SkillSlugSchema,
  WORKBENCH_BUILTIN_TOOL_SLUGS,
  type InstalledPlugin,
  type PluginAgentSnapshot,
  type PluginConflict,
  type PluginManifest,
  type PluginMcpSnapshot,
  type PluginPanelSnapshot,
  type PluginRuntimeManifest,
  type PluginSkillSnapshot,
} from '@l2y/shared';
import { parseSkillMarkdown } from '../skills/loader.js';
import { TOOL_REGISTRY } from '../tools/registry.js';

export const MAX_PLUGIN_FILES = 51;
export const MAX_PLUGIN_MANIFEST_BYTES = 64 * 1024;
export const MAX_PLUGIN_SKILL_BYTES = 256 * 1024;
export const MAX_PLUGIN_RUNTIME_ENTRY_BYTES = 1024 * 1024;
export const MAX_PLUGIN_TOTAL_BYTES = 2 * 1024 * 1024;
export const ALLOWED_PLUGIN_RUNTIME_EXTS = new Set(['.mjs', '.js', '.ts']);
const RUNTIME_FILE_EXTS = new Set([...ALLOWED_PLUGIN_RUNTIME_EXTS, '.cjs', '.cts', '.mts', '.json']);
export const ALLOWED_PLUGIN_UI_ENTRY_EXTS = new Set(['.html', '.htm']);
export const PLUGIN_UI_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};
export const ALLOWED_PLUGIN_UI_ASSET_EXTS = new Set(Object.keys(PLUGIN_UI_MIME_TYPES));

export const PLUGIN_AGENT_FORBIDDEN_TOOLS = new Set(['delegate_agent', 'ask_question']);

export class PluginValidationError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
    readonly conflicts?: PluginConflict[],
  ) {
    super(message);
    this.name = 'PluginValidationError';
  }
}

export interface LoadedLocalPlugin {
  sourceDir: string;
  digest: string;
  manifest: PluginManifest;
  skills: PluginSkillSnapshot[];
  agents: PluginAgentSnapshot[];
  mcp: PluginMcpSnapshot[];
  panels: PluginPanelSnapshot[];
  runtime?: PluginRuntimeManifest;
  files: ReadonlyMap<string, Buffer>;
  permissions: string[];
  totalBytes: number;
  fileCount: number;
}

function isInsideDir(baseRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(baseRealPath, candidateRealPath);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function hasUnsafeRelativePath(rawRelPath: string): boolean {
  if (!rawRelPath || rawRelPath.includes('\0')) return true;
  if (rawRelPath.startsWith('/') || rawRelPath.startsWith('\\')) return true;
  if (/^[a-zA-Z]:[\\/]/.test(rawRelPath)) return true;
  if (path.isAbsolute(rawRelPath)) return true;
  const normalized = path.posix.normalize(rawRelPath.replace(/\\/g, '/'));
  if (normalized === '..' || normalized.startsWith('../')) return true;
  return false;
}

function formatManifestIssues(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string {
  const first = issues[0];
  if (!first) return 'Invalid plugin.json manifest.';
  const fieldPath = first.path.map(String).join('.');
  return fieldPath ? `plugin.json field "${fieldPath}": ${first.message}` : `plugin.json: ${first.message}`;
}

function updateFramed(hash: crypto.Hash, tag: string, payload: Buffer | string): void {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  hash.update(tag, 'utf8');
  hash.update('\0', 'utf8');
  hash.update(String(buf.byteLength), 'utf8');
  hash.update('\0', 'utf8');
  hash.update(buf);
  hash.update('\n', 'utf8');
}

function readContainedTextFile(
  rootReal: string,
  rawRelPath: string,
  label: string,
  maxBytes = MAX_PLUGIN_SKILL_BYTES,
): { bytes: Buffer; normalizedRelPath: string } {
  const trimmed = rawRelPath.trim();
  if (hasUnsafeRelativePath(trimmed)) {
    throw new PluginValidationError(400, `${label} 路径非法（仅支持相对路径）：${rawRelPath}`);
  }
  const candidate = path.resolve(rootReal, trimmed);
  if (!isInsideDir(rootReal, candidate)) {
    throw new PluginValidationError(400, `${label} 路径越界：${rawRelPath}`);
  }
  let realFile: string;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    throw new PluginValidationError(400, `${label} 文件不存在：${rawRelPath}`);
  }
  if (!isInsideDir(rootReal, realFile)) {
    throw new PluginValidationError(
      400,
      `${label} 符号链接越界（不允许指向插件目录外）：${rawRelPath}`,
    );
  }
  const stat = fs.statSync(realFile);
  if (!stat.isFile()) {
    throw new PluginValidationError(400, `${label} 目标不是普通文件：${rawRelPath}`);
  }
  const limitLabel = maxBytes >= 1024 * 1024
    ? `${Math.round(maxBytes / (1024 * 1024))} MiB`
    : `${Math.round(maxBytes / 1024)} KiB`;
  if (stat.size === 0 || stat.size > maxBytes) {
    throw new PluginValidationError(400, `${label} 文件为空或超过 ${limitLabel} 限制：${rawRelPath}`);
  }
  const bytes = fs.readFileSync(realFile);
  if (!bytes.toString('utf8').trim()) {
    throw new PluginValidationError(400, `${label} 内容为空：${rawRelPath}`);
  }
  const normalizedRelPath = path.relative(rootReal, realFile).split(path.sep).join('/');
  return { bytes, normalizedRelPath };
}

export function loadVerifiedPlugin(plugin: InstalledPlugin): LoadedLocalPlugin {
  const loaded = loadLocalPluginDirectory(plugin.sourceDir);
  if (loaded.digest !== plugin.digest) {
    throw new PluginValidationError(409, '插件源文件已更改，请重新预览、安装并授权。');
  }
  return loaded;
}

export function resolvePluginUiFile(
  plugin: LoadedLocalPlugin,
  requestedSubPath: string,
): { bytes: Buffer; contentType: string } | null {
  const entry = plugin.runtime?.ui?.entry;
  if (!entry) return null;
  const rel = requestedSubPath || path.posix.basename(entry);
  if (hasUnsafeRelativePath(rel) || rel.includes('\\')) return null;
  const key = path.posix.join(path.posix.dirname(entry), rel);
  if (path.posix.basename(key).toLowerCase() === 'plugin.json') return null;
  const contentType = PLUGIN_UI_MIME_TYPES[path.posix.extname(key).toLowerCase()];
  const bytes = plugin.files.get(key);
  if (!contentType || !bytes) return null;
  return { bytes, contentType };
}

/**
 * Strictly read and validate a local declarative plugin directory without executing scripts,
 * spawning MCP processes, or opening network connections.
 */
export function loadLocalPluginDirectory(rawSourceDir: string): LoadedLocalPlugin {
  const trimmed = rawSourceDir.trim();
  if (!trimmed) {
    throw new PluginValidationError(400, '请选择插件本地目录。');
  }

  const rootPath = path.resolve(trimmed);
  if (!fs.existsSync(rootPath)) {
    throw new PluginValidationError(404, `插件目录不存在：${rootPath}`);
  }
  let rootStat: fs.Stats;
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(rootPath);
    rootStat = fs.statSync(rootReal);
  } catch (err) {
    throw new PluginValidationError(
      400,
      `无法读取插件目录：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!rootStat.isDirectory()) {
    throw new PluginValidationError(400, `指定路径不是目录：${rootPath}`);
  }

  const manifestCandidate = path.join(rootReal, 'plugin.json');
  let manifestReal: string;
  try {
    manifestReal = fs.realpathSync(manifestCandidate);
  } catch {
    throw new PluginValidationError(400, `未找到 plugin.json：${manifestCandidate}`);
  }
  if (!isInsideDir(rootReal, manifestReal)) {
    throw new PluginValidationError(400, 'plugin.json 越界（不允许符号链接指向插件目录外）。');
  }

  const manifestStat = fs.statSync(manifestReal);
  if (!manifestStat.isFile()) {
    throw new PluginValidationError(400, 'plugin.json 必须是普通文件。');
  }
  if (manifestStat.size === 0 || manifestStat.size > MAX_PLUGIN_MANIFEST_BYTES) {
    throw new PluginValidationError(400, 'plugin.json 文件为空或超过 64 KiB 限制。');
  }

  const manifestRawBytes = fs.readFileSync(manifestReal);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestRawBytes.toString('utf8'));
  } catch (err) {
    throw new PluginValidationError(
      400,
      `plugin.json 解析失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const manifestParsed = PluginManifestSchema.safeParse(parsedJson);
  if (!manifestParsed.success) {
    throw new PluginValidationError(400, formatManifestIssues(manifestParsed.error.issues));
  }
  const manifest = manifestParsed.data;

  let fileCount = 1;
  let totalBytes = manifestRawBytes.byteLength;
  const skills: PluginSkillSnapshot[] = [];
  const agents: PluginAgentSnapshot[] = [];
  const mcp: PluginMcpSnapshot[] = [];
  const panels: PluginPanelSnapshot[] = [];
  const rawSkillDigestEntries: Array<{ id: string; relPath: string; bytes: Buffer }> = [];
  const rawAgentDigestEntries: Array<{ id: string; relPath: string; bytes: Buffer; meta: string }> = [];

  for (const contrib of manifest.contributes.skills) {
    fileCount += 1;
    if (fileCount > MAX_PLUGIN_FILES) {
      throw new PluginValidationError(400, `插件文件数量超过上限（最多 ${MAX_PLUGIN_FILES} 个文件）。`);
    }
    const slug = `${manifest.id}-${contrib.id}`;
    const slugCheck = SkillSlugSchema.safeParse(slug);
    if (!slugCheck.success) {
      throw new PluginValidationError(400, `插件命令名 "/${slug}" 不合法或超过 64 字符限制。`);
    }
    const { bytes, normalizedRelPath } = readContainedTextFile(
      rootReal,
      contrib.path,
      `技能 "${contrib.id}"`,
    );
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
      throw new PluginValidationError(400, '插件文件总大小超过 2 MiB 限制。');
    }
    const parsedSkill = parseSkillMarkdown(bytes.toString('utf8'), contrib.id);
    skills.push({
      id: `plugin:${manifest.id}:skill:${contrib.id}`,
      skillId: contrib.id,
      slug: slugCheck.data,
      relativePath: normalizedRelPath,
      name: parsedSkill.name,
      description: parsedSkill.description,
      content: parsedSkill.content,
      tags: parsedSkill.tags,
      byteSize: bytes.byteLength,
    });
    rawSkillDigestEntries.push({ id: contrib.id, relPath: normalizedRelPath, bytes });
  }

  for (const contrib of manifest.contributes.agents) {
    fileCount += 1;
    if (fileCount > MAX_PLUGIN_FILES) {
      throw new PluginValidationError(400, `插件文件数量超过上限（最多 ${MAX_PLUGIN_FILES} 个文件）。`);
    }
    const slug = `${manifest.id}-${contrib.id}`;
    const slugCheck = PluginAgentSlugSchema.safeParse(slug);
    if (!slugCheck.success) {
      throw new PluginValidationError(
        400,
        `插件智能体标识 "@${slug}" 不合法、与内置智能体冲突或超过 48 字符限制。`,
      );
    }

    for (const toolName of contrib.allowedTools) {
      if (PLUGIN_AGENT_FORBIDDEN_TOOLS.has(toolName)) {
        throw new PluginValidationError(
          400,
          `插件智能体 "@${slug}" 不允许申请受限工具 "${toolName}"。`,
        );
      }
      if (!TOOL_REGISTRY.has(toolName)) {
        throw new PluginValidationError(
          400,
          `插件智能体 "@${slug}" 声明了未知工具 "${toolName}"。`,
        );
      }
    }

    const { bytes, normalizedRelPath } = readContainedTextFile(
      rootReal,
      contrib.promptPath,
      `智能体 "${contrib.id}" 提示词`,
    );
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
      throw new PluginValidationError(400, '插件文件总大小超过 2 MiB 限制。');
    }

    const dedupTools = Array.from(new Set(contrib.allowedTools));
    const snapshot: PluginAgentSnapshot = {
      id: `plugin:${manifest.id}:agent:${contrib.id}`,
      agentId: contrib.id,
      slug: slugCheck.data,
      relativePath: normalizedRelPath,
      name: contrib.name,
      description: contrib.description,
      ...(contrib.avatar ? { avatar: contrib.avatar } : {}),
      systemPrompt: bytes.toString('utf8').trim(),
      allowedTools: dedupTools,
      ...(contrib.allowedSkills !== undefined ? { allowedSkills: [...contrib.allowedSkills] } : {}),
      ...(contrib.allowedMcp !== undefined ? { allowedMcp: [...contrib.allowedMcp] } : {}),
      ...(contrib.maxSteps !== undefined ? { maxSteps: contrib.maxSteps } : {}),
      ...(contrib.modelProfile ? { modelProfile: contrib.modelProfile } : {}),
      byteSize: bytes.byteLength,
    };
    agents.push(snapshot);
    rawAgentDigestEntries.push({
      id: contrib.id,
      relPath: normalizedRelPath,
      bytes,
      meta: JSON.stringify({
        name: snapshot.name,
        description: snapshot.description,
        allowedTools: snapshot.allowedTools,
        allowedSkills: snapshot.allowedSkills,
        allowedMcp: snapshot.allowedMcp,
        maxSteps: snapshot.maxSteps,
        modelProfile: snapshot.modelProfile,
      }),
    });
  }

  for (const contrib of manifest.contributes.mcp) {
    const slug = `${manifest.id}-${contrib.id}`;
    const slugCheck = McpServerSlugSchema.safeParse(slug);
    if (!slugCheck.success) {
      throw new PluginValidationError(
        400,
        `插件 MCP 标识 "${slug}" 不合法或超过 48 字符限制。`,
      );
    }

    if (contrib.mode === 'declared') {
      if (contrib.transport === 'stdio' && contrib.cwd?.trim()) {
        if (hasUnsafeRelativePath(contrib.cwd.trim())) {
          throw new PluginValidationError(
            400,
            `插件 MCP "${contrib.id}" 的 cwd 必须是工作区内的安全相对路径：${contrib.cwd}`,
          );
        }
      }
      mcp.push({
        id: `plugin:${manifest.id}:mcp:${contrib.id}`,
        mcpId: contrib.id,
        slug: slugCheck.data,
        mode: 'declared',
        name: contrib.name,
        description: contrib.description,
        transport: contrib.transport,
        ...(contrib.command ? { command: contrib.command } : {}),
        ...(contrib.args.length > 0 ? { args: [...contrib.args] } : {}),
        ...(contrib.cwd?.trim() ? { cwd: contrib.cwd.trim() } : {}),
        ...(contrib.envKeys.length > 0 ? { envKeys: Array.from(new Set(contrib.envKeys)) } : {}),
        ...(contrib.url ? { url: contrib.url } : {}),
        ...(contrib.headerKeys.length > 0
          ? { headerKeys: Array.from(new Set(contrib.headerKeys)) }
          : {}),
        approvalMode: contrib.approvalMode,
        timeoutMs: contrib.timeoutMs,
      });
    } else {
      mcp.push({
        id: `plugin:${manifest.id}:mcp:${contrib.id}`,
        mcpId: contrib.id,
        slug: slugCheck.data,
        mode: 'bind_host',
        name: contrib.name,
        description: contrib.description,
        ...(contrib.suggestedHostSlug ? { suggestedHostSlug: contrib.suggestedHostSlug } : {}),
      });
    }
  }

  const builtinWorkbenchSlugs = new Set<string>(WORKBENCH_BUILTIN_TOOL_SLUGS);
  for (const contrib of manifest.contributes.panels) {
    const slug = `${manifest.id}-${contrib.id}`;
    const slugCheck = SkillSlugSchema.safeParse(slug);
    if (!slugCheck.success) {
      throw new PluginValidationError(
        400,
        `插件工作台面板标识 "${slug}" 不合法或超过 64 字符限制。`,
      );
    }
    if (builtinWorkbenchSlugs.has(slugCheck.data)) {
      throw new PluginValidationError(
        400,
        `插件工作台面板标识 "${slug}" 与内置工作台工具冲突。`,
      );
    }
    panels.push({
      id: `plugin:${manifest.id}:panel:${contrib.id}`,
      panelId: contrib.id,
      slug: slugCheck.data,
      title: contrib.title,
      description: contrib.description,
      icon: contrib.icon,
      template: contrib.template,
      events: Array.from(new Set(contrib.events)),
    });
  }

  let runtime: PluginRuntimeManifest | undefined;
  let runtimeEntryBytes: Buffer | undefined;
  const runtimeExtraFiles: Array<{ relPath: string; bytes: Buffer }> = [];
  const runtimeUiFiles: Array<{ relPath: string; bytes: Buffer }> = [];
  if (manifest.runtime) {
    fileCount += 1;
    if (fileCount > MAX_PLUGIN_FILES) {
      throw new PluginValidationError(400, `插件文件数量超过上限（最多 ${MAX_PLUGIN_FILES} 个文件）。`);
    }
    const { bytes, normalizedRelPath } = readContainedTextFile(
      rootReal,
      manifest.runtime.entry,
      '运行时入口',
      MAX_PLUGIN_RUNTIME_ENTRY_BYTES,
    );
    const ext = path.extname(normalizedRelPath).toLowerCase();
    if (!ALLOWED_PLUGIN_RUNTIME_EXTS.has(ext)) {
      throw new PluginValidationError(
        400,
        `插件运行时入口仅支持 .mjs / .js / .ts ESM 文件：${normalizedRelPath}`,
      );
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
      throw new PluginValidationError(400, '插件文件总大小超过 2 MiB 限制。');
    }
    runtime = {
      ...manifest.runtime,
      entry: normalizedRelPath,
      capabilities: Array.from(new Set(manifest.runtime.capabilities)),
    };
    runtimeEntryBytes = bytes;

    // Also hash sibling/nested runtime module files so edits to helper modules invalidate prior approval.
    const seenRuntimePaths = new Set<string>([normalizedRelPath]);
    const scanDir = (dir: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const fullPath = path.join(dir, entry.name);
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(fullPath);
        } catch {
          throw new PluginValidationError(400, `插件文件不可读取：${entry.name}`);
        }
        if (!isInsideDir(rootReal, realTarget)) {
          throw new PluginValidationError(400, `插件符号链接越界：${entry.name}`);
        }
        const stat = fs.statSync(realTarget);
        if (stat.isDirectory()) {
          if (!entry.isSymbolicLink()) scanDir(realTarget);
          continue;
        }
        if (!stat.isFile()) continue;
        const fileExt = path.extname(realTarget).toLowerCase();
        if (!RUNTIME_FILE_EXTS.has(fileExt) || realTarget === manifestReal) continue;
        const rel = path.relative(rootReal, realTarget).split(path.sep).join('/');
        if (seenRuntimePaths.has(rel)) continue;
        seenRuntimePaths.add(rel);
        fileCount += 1;
        if (fileCount > MAX_PLUGIN_FILES) {
          throw new PluginValidationError(400, `插件文件数量超过上限（最多 ${MAX_PLUGIN_FILES} 个文件）。`);
        }
        if (stat.size > MAX_PLUGIN_RUNTIME_ENTRY_BYTES) {
          throw new PluginValidationError(400, `插件模块文件超过 1 MiB 限制：${rel}`);
        }
        const extraBytes = fs.readFileSync(realTarget);
        totalBytes += extraBytes.byteLength;
        if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
          throw new PluginValidationError(400, '插件文件总大小超过 2 MiB 限制。');
        }
        runtimeExtraFiles.push({ relPath: rel, bytes: extraBytes });
      }
    };
    scanDir(rootReal);
    runtimeExtraFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));

    if (manifest.runtime.ui) {
      const { bytes: uiEntryBytes, normalizedRelPath: uiEntryRelPath } = readContainedTextFile(
        rootReal,
        manifest.runtime.ui.entry,
        '插件 WebUI 入口',
        MAX_PLUGIN_RUNTIME_ENTRY_BYTES,
      );
      const uiExt = path.extname(uiEntryRelPath).toLowerCase();
      if (!ALLOWED_PLUGIN_UI_ENTRY_EXTS.has(uiExt)) {
        throw new PluginValidationError(
          400,
          `插件 WebUI 入口仅支持 .html / .htm 文件：${uiEntryRelPath}`,
        );
      }
      runtime = {
        ...runtime,
        ui: {
          ...manifest.runtime.ui,
          entry: uiEntryRelPath,
        },
      };
      const uiBaseDir = path.dirname(path.resolve(rootReal, uiEntryRelPath));
      const seenUiPaths = new Set<string>([uiEntryRelPath]);
      fileCount += 1;
      if (fileCount > MAX_PLUGIN_FILES) {
        throw new PluginValidationError(400, `插件文件数量超过上限（最多 ${MAX_PLUGIN_FILES} 个文件）。`);
      }
      totalBytes += uiEntryBytes.byteLength;
      if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
        throw new PluginValidationError(400, '插件文件总大小超过 2 MiB 限制。');
      }
      runtimeUiFiles.push({ relPath: uiEntryRelPath, bytes: uiEntryBytes });

      const scanUiDir = (dir: string): void => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
          const fullPath = path.join(dir, entry.name);
          let realTarget: string;
          try {
            realTarget = fs.realpathSync(fullPath);
          } catch {
            throw new PluginValidationError(400, `插件 WebUI 文件不可读取：${entry.name}`);
          }
          if (!isInsideDir(rootReal, realTarget)) {
            throw new PluginValidationError(400, `插件 WebUI 符号链接越界：${entry.name}`);
          }
          const stat = fs.statSync(realTarget);
          if (stat.isDirectory()) {
            if (!entry.isSymbolicLink()) scanUiDir(realTarget);
            continue;
          }
          if (!stat.isFile()) continue;
          if (path.basename(realTarget).toLowerCase() === 'plugin.json') continue;
          const fileExt = path.extname(realTarget).toLowerCase();
          if (!ALLOWED_PLUGIN_UI_ASSET_EXTS.has(fileExt)) continue;
          const rel = path.relative(rootReal, realTarget).split(path.sep).join('/');
          if (seenUiPaths.has(rel)) continue;
          seenUiPaths.add(rel);
          if (stat.size > MAX_PLUGIN_RUNTIME_ENTRY_BYTES) {
            throw new PluginValidationError(400, `插件 WebUI 资源超过 1 MiB 限制：${rel}`);
          }
          const assetBytes = fs.readFileSync(realTarget);
          if (!seenRuntimePaths.has(rel)) {
            fileCount += 1;
            if (fileCount > MAX_PLUGIN_FILES) {
              throw new PluginValidationError(400, `插件文件数量超过上限（最多 ${MAX_PLUGIN_FILES} 个文件）。`);
            }
            totalBytes += assetBytes.byteLength;
            if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
              throw new PluginValidationError(400, '插件文件总大小超过 2 MiB 限制。');
            }
          }
          runtimeUiFiles.push({ relPath: rel, bytes: assetBytes });
        }
      };
      scanUiDir(uiBaseDir);
      runtimeUiFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));
    }
  }

  const hash = crypto.createHash('sha256');
  updateFramed(hash, 'manifest', manifestRawBytes);

  rawSkillDigestEntries.sort((a, b) => a.id.localeCompare(b.id));
  for (const entry of rawSkillDigestEntries) {
    updateFramed(hash, 'skill-id', entry.id);
    updateFramed(hash, 'skill-path', entry.relPath);
    updateFramed(hash, 'skill-bytes', entry.bytes);
  }

  rawAgentDigestEntries.sort((a, b) => a.id.localeCompare(b.id));
  for (const entry of rawAgentDigestEntries) {
    updateFramed(hash, 'agent-id', entry.id);
    updateFramed(hash, 'agent-path', entry.relPath);
    updateFramed(hash, 'agent-meta', entry.meta);
    updateFramed(hash, 'agent-bytes', entry.bytes);
  }

  const sortedMcp = [...mcp].sort((a, b) => a.mcpId.localeCompare(b.mcpId));
  for (const entry of sortedMcp) {
    updateFramed(hash, 'mcp', JSON.stringify(entry));
  }

  const sortedPanels = [...panels].sort((a, b) => a.panelId.localeCompare(b.panelId));
  for (const entry of sortedPanels) {
    updateFramed(hash, 'panel', JSON.stringify(entry));
  }

  if (runtime && runtimeEntryBytes) {
    updateFramed(hash, 'runtime-meta', JSON.stringify(runtime));
    updateFramed(hash, 'runtime-entry', runtimeEntryBytes);
    for (const extra of runtimeExtraFiles) {
      updateFramed(hash, 'runtime-file-path', extra.relPath);
      updateFramed(hash, 'runtime-file-bytes', extra.bytes);
    }
    for (const uiFile of runtimeUiFiles) {
      updateFramed(hash, 'runtime-ui-file-path', uiFile.relPath);
      updateFramed(hash, 'runtime-ui-file-bytes', uiFile.bytes);
    }
  }

  const digest = hash.digest('hex');
  // Keep the exact bytes covered by the digest. Never reopen source files for execution.
  const files = new Map<string, Buffer>([['plugin.json', manifestRawBytes]]);
  if (runtime && runtimeEntryBytes) {
    files.set(runtime.entry, runtimeEntryBytes);
    for (const file of [...rawSkillDigestEntries, ...rawAgentDigestEntries, ...runtimeExtraFiles, ...runtimeUiFiles]) {
      files.set(file.relPath, file.bytes);
    }
  }

  const permissions: string[] = [];
  if (skills.length > 0) {
    permissions.push(
      `声明式技能提示词：${skills.length} 个命令（复用当前人设已有工具权限，不运行脚本）`,
    );
  }
  for (const agent of agents) {
    const toolsText =
      agent.allowedTools.length > 0
        ? `申请工具 [${agent.allowedTools.join(', ')}]（启用时默认全部关闭，需手动授权）`
        : '不申请任何工具';
    permissions.push(
      `自定义智能体 @${agent.slug}（模型档位：${agent.modelProfile ?? 'room_persona'}，${toolsText}，禁止自动 @交接）`,
    );
  }
  for (const entry of mcp) {
    if (entry.mode === 'bind_host') {
      permissions.push(
        `MCP 服务绑定 "${entry.name}"（仅引用宿主已有 MCP 服务${entry.suggestedHostSlug ? `，建议：${entry.suggestedHostSlug}` : ''}，默认不授权）`,
      );
    } else if (entry.transport === 'stdio') {
      const cmdLine = [entry.command ?? '', ...(entry.args ?? [])].join(' ').trim();
      const extras = [
        entry.cwd ? `cwd=${entry.cwd}` : '',
        entry.envKeys?.length ? `env=[${entry.envKeys.join(', ')}]` : '',
        `审批=${entry.approvalMode ?? 'always'}`,
      ]
        .filter(Boolean)
        .join(', ');
      permissions.push(`声明启动 stdio MCP "${entry.name}"：${cmdLine}（${extras}；预览不启动，启用需显式授权）`);
    } else {
      const extras = [
        entry.headerKeys?.length ? `headers=[${entry.headerKeys.join(', ')}]` : '',
        `审批=${entry.approvalMode ?? 'always'}`,
      ]
        .filter(Boolean)
        .join(', ');
      permissions.push(
        `声明连接 ${entry.transport?.toUpperCase()} MCP "${entry.name}"：${entry.url ?? ''}（${extras}；预览不连接，启用需显式授权）`,
      );
    }
  }

  for (const panel of panels) {
    const eventsLabel =
      panel.events.length > 0 ? `申请事件摘要 [${panel.events.join(', ')}]` : '不订阅房间事件';
    permissions.push(
      `工作台面板「${panel.title}」（宿主模板：${panel.template}，${eventsLabel}；默认不授权，不执行第三方脚本）`,
    );
  }

  if (runtime) {
    permissions.push(
      `⚠️ 可执行同进程 Node ESM 插件（入口：${runtime.entry}，申请能力：[${runtime.capabilities.join(', ')}]）；预览绝不执行代码，启用运行时后将在主服务进程内加载`,
    );
    if (runtime.ui) {
      permissions.push(
        `自带 WebUI 控制面板（${runtime.ui.entry}，在沙箱 iframe 中挂载）`,
      );
    }
  }

  return {
    sourceDir: rootReal,
    files,
    digest,
    manifest,
    skills,
    agents,
    mcp,
    panels,
    ...(runtime ? { runtime } : {}),
    permissions,
    totalBytes,
    fileCount,
  };
}
