import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  McpApprovalMode,
  McpServer,
  McpServerTestResult,
  McpTransport,
} from '@l2y/shared';
import {
  CheckCircle2,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  createMcpServer,
  deleteMcpServer,
  importMcpJson,
  listMcpServers,
  testMcpServer,
  updateMcpServer,
} from '../api/client.js';
import { FilterPillBar } from './settings/FilterPillBar.js';
import type { SettingsSubView } from './settings/types.js';

const APPROVAL_LABELS: Record<McpApprovalMode, string> = {
  always: '每次调用审批',
  write_only: '仅写操作/未知审批',
  never: '自动执行（免审批）',
};

function parseKeyValueLines(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sep = trimmed.includes('=') ? '=' : trimmed.includes(':') ? ':' : '';
    if (!sep) continue;
    const idx = trimmed.indexOf(sep);
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function formatKeyValueLines(obj: Record<string, string>, sep = '='): string {
  return Object.entries(obj)
    .map(([k, v]) => `${k}${sep}${v}`)
    .join('\n');
}

function parseArgsText(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // fall back to whitespace splitting
    }
  }
  return trimmed.split(/\r?\n|\s+/).filter(Boolean);
}

export function McpManager({
  workspacePath,
  onChanged,
  onSubViewChange,
}: {
  workspacePath?: string;
  onChanged?: () => void;
  onSubViewChange?: (subView: SettingsSubView | null) => void;
}) {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [formMode, setFormMode] = useState<'closed' | 'create' | 'edit'>('closed');
  const [editing, setEditing] = useState<McpServer | undefined>();
  const [slugDraft, setSlugDraft] = useState('');
  const [nameDraft, setNameDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [transportDraft, setTransportDraft] = useState<McpTransport>('stdio');
  const [commandDraft, setCommandDraft] = useState('');
  const [argsDraft, setArgsDraft] = useState('');
  const [envDraft, setEnvDraft] = useState('');
  const [cwdDraft, setCwdDraft] = useState('');
  const [urlDraft, setUrlDraft] = useState('');
  const [headersDraft, setHeadersDraft] = useState('');
  const [approvalDraft, setApprovalDraft] = useState<McpApprovalMode>('always');
  const [timeoutDraft, setTimeoutDraft] = useState('30000');
  const [enabledDraft, setEnabledDraft] = useState(true);
  const [saving, setSaving] = useState(false);

  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const [jsonApproval, setJsonApproval] = useState<McpApprovalMode>('always');
  const [importingJson, setImportingJson] = useState(false);

  const [testingIds, setTestingIds] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, McpServerTestResult>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setServers(await listMcpServers(workspacePath || undefined));
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 MCP 服务列表失败');
    } finally {
      setLoading(false);
    }
  }, [workspacePath]);

  useEffect(() => {
    void load();
  }, [load]);

  const inSubView = jsonOpen || formMode !== 'closed';
  useEffect(() => {
    if (!onSubViewChange) return;
    if (!inSubView) {
      onSubViewChange(null);
      return;
    }
    onSubViewChange({
      title: jsonOpen
        ? 'JSON 导入 MCP'
        : formMode === 'edit'
          ? `编辑 MCP：${editing?.name ?? ''}`
          : '添加 MCP 服务',
      onBack: () => {
        setJsonOpen(false);
        setFormMode('closed');
        setEditing(undefined);
      },
    });
  }, [inSubView, jsonOpen, formMode, editing?.name, onSubViewChange]);

  useEffect(() => {
    return () => onSubViewChange?.(null);
  }, [onSubViewChange]);

  function openCreate() {
    setFormMode('create');
    setEditing(undefined);
    setJsonOpen(false);
    setError('');
    setNotice('');
    setSlugDraft('');
    setNameDraft('');
    setDescDraft('');
    setTransportDraft('stdio');
    setCommandDraft('');
    setArgsDraft('');
    setEnvDraft('');
    setCwdDraft('');
    setUrlDraft('');
    setHeadersDraft('');
    setApprovalDraft('always');
    setTimeoutDraft('30000');
    setEnabledDraft(true);
  }

  function openEdit(server: McpServer) {
    setFormMode('edit');
    setEditing(server);
    setJsonOpen(false);
    setError('');
    setNotice('');
    setSlugDraft(server.slug);
    setNameDraft(server.name);
    setDescDraft(server.description);
    setTransportDraft(server.transport);
    setCommandDraft(server.command ?? '');
    setArgsDraft(server.args.join('\n'));
    setEnvDraft(formatKeyValueLines(server.env, '='));
    setCwdDraft(server.cwd ?? '');
    setUrlDraft(server.url ?? '');
    setHeadersDraft(formatKeyValueLines(server.headers, ': '));
    setApprovalDraft(server.approvalMode);
    setTimeoutDraft(String(server.timeoutMs));
    setEnabledDraft(server.enabled);
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!slugDraft.trim() || !nameDraft.trim() || saving) return;
    const timeoutMs = Number(timeoutDraft) || 30_000;
    if (timeoutMs < 1000 || timeoutMs > 300_000) {
      setError('超时时间需在 1000 到 300000 毫秒之间');
      return;
    }

    setSaving(true);
    setError('');
    setNotice('');
    const args = parseArgsText(argsDraft);
    const env = parseKeyValueLines(envDraft);
    const headers = parseKeyValueLines(headersDraft);

    try {
      if (formMode === 'edit' && editing) {
        await updateMcpServer(editing.id, {
          slug: slugDraft.trim().toLowerCase(),
          name: nameDraft.trim(),
          description: descDraft.trim(),
          transport: transportDraft,
          command: transportDraft === 'stdio' ? commandDraft.trim() : null,
          args: transportDraft === 'stdio' ? args : [],
          env: transportDraft === 'stdio' ? env : {},
          cwd: transportDraft === 'stdio' ? (cwdDraft.trim() || null) : null,
          url: transportDraft !== 'stdio' ? urlDraft.trim() : null,
          headers: transportDraft !== 'stdio' ? headers : {},
          approvalMode: approvalDraft,
          timeoutMs,
          enabled: enabledDraft,
        });
        setNotice(`已更新 MCP 服务 ${nameDraft.trim()}`);
      } else {
        await createMcpServer({
          slug: slugDraft.trim().toLowerCase(),
          name: nameDraft.trim(),
          description: descDraft.trim(),
          transport: transportDraft,
          command: transportDraft === 'stdio' ? commandDraft.trim() : undefined,
          args: transportDraft === 'stdio' ? args : [],
          env: transportDraft === 'stdio' ? env : {},
          cwd: transportDraft === 'stdio' ? (cwdDraft.trim() || undefined) : undefined,
          url: transportDraft !== 'stdio' ? urlDraft.trim() : undefined,
          headers: transportDraft !== 'stdio' ? headers : {},
          approvalMode: approvalDraft,
          timeoutMs,
          enabled: enabledDraft,
        });
        setNotice(`已添加 MCP 服务 ${nameDraft.trim()}`);
      }
      setFormMode('closed');
      setEditing(undefined);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存 MCP 配置失败');
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(server: McpServer) {
    setError('');
    try {
      await updateMcpServer(server.id, { enabled: !server.enabled });
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新状态失败');
    }
  }

  async function handleDelete(server: McpServer) {
    setError('');
    try {
      await deleteMcpServer(server.id);
      if (editing?.id === server.id) {
        setFormMode('closed');
        setEditing(undefined);
      }
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除 MCP 服务失败');
    }
  }

  async function handleTest(server: McpServer) {
    setTestingIds((prev) => ({ ...prev, [server.id]: true }));
    setError('');
    try {
      const res = await testMcpServer(server.id, workspacePath);
      setTestResults((prev) => ({ ...prev, [server.id]: res }));
    } catch (err) {
      setError(err instanceof Error ? err.message : '连接测试失败');
    } finally {
      setTestingIds((prev) => ({ ...prev, [server.id]: false }));
    }
  }

  async function handleImportJson(e: FormEvent) {
    e.preventDefault();
    if (!jsonText.trim() || importingJson) return;
    setImportingJson(true);
    setError('');
    setNotice('');
    try {
      const res = await importMcpJson({
        json: jsonText,
        approvalMode: jsonApproval,
        overwrite: true,
      });
      if (res.errors.length > 0) {
        setError(res.errors.join('；'));
      }
      if (res.imported.length > 0) {
        setNotice(`成功导入 ${res.imported.length} 个 MCP 服务`);
        setJsonText('');
      }
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入 JSON 失败');
    } finally {
      setImportingJson(false);
    }
  }

  const q = query.trim().toLowerCase();
  const matchedByQuery = q
    ? servers.filter(
        (s) =>
          s.slug.toLowerCase().includes(q) ||
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          (s.command ?? '').toLowerCase().includes(q) ||
          (s.url ?? '').toLowerCase().includes(q),
      )
    : servers;
  const enabledCount = matchedByQuery.filter((s) => s.enabled).length;
  const disabledCount = matchedByQuery.length - enabledCount;
  const visibleServers = matchedByQuery.filter((s) => {
    if (statusFilter === 'enabled') return s.enabled;
    if (statusFilter === 'disabled') return !s.enabled;
    return true;
  });

  return (
    <div className="fields">
      {!inSubView && (
        <>
          <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
            通过标准 Model Context Protocol 为个人助手接入外部工具（支持 <code>stdio</code>、<code>http</code> Streamable HTTP 与 <code>sse</code>）。工具会以 <code>mcp__&lt;slug&gt;__&lt;tool&gt;</code> 暴露给模型，并受统一 Web 审批门控保护。
          </p>

          <FilterPillBar
            query={query}
            onQueryChange={setQuery}
            searchPlaceholder="搜索 MCP 名称、slug、命令或 URL..."
            searchAriaLabel="搜索 MCP 服务"
            clearAriaLabel="清除 MCP 搜索"
            filterAriaLabel="MCP 状态筛选"
            activeFilter={statusFilter}
            onFilterChange={setStatusFilter}
            pills={[
              { value: 'all', label: '全部', count: matchedByQuery.length },
              { value: 'enabled', label: '已启用', count: enabledCount },
              { value: 'disabled', label: '已停用', count: disabledCount },
            ]}
            actions={
              <>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setJsonOpen(true);
                    setFormMode('closed');
                  }}
                >
                  <Upload size={14} />
                  <span>JSON 导入</span>
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => openCreate()}
                >
                  <Plus size={14} />
                  <span>添加 MCP</span>
                </button>
              </>
            }
          />
        </>
      )}

      {error && <p role="alert">{error}</p>}
      {notice && (
        <p role="status" className="success text-[12px] font-medium">
          {notice}
        </p>
      )}

      {jsonOpen && (
        <form className="settings-card" onSubmit={(e) => void handleImportJson(e)}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-[13px] text-[var(--ink-primary)]">导入 mcpServers JSON</strong>
            <select
              aria-label="默认审批策略"
              className="!mt-0 !w-auto text-[12px]"
              value={jsonApproval}
              onChange={(e) => setJsonApproval(e.target.value as McpApprovalMode)}
            >
              <option value="always">每次调用审批</option>
              <option value="write_only">仅写操作/未知审批</option>
              <option value="never">自动执行（免审批）</option>
            </select>
          </div>
          <label>
            粘贴配置 JSON（兼容 Claude / Cursor / Antigravity 格式）
            <textarea
              rows={6}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              placeholder={'{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]\n    }\n  }\n}'}
            />
          </label>
          <div className="flex justify-end">
            <button
              type="submit"
              className="btn-primary"
              disabled={importingJson || !jsonText.trim()}
            >
              {importingJson ? '导入中...' : '解析并导入'}
            </button>
          </div>
        </form>
      )}

      {formMode !== 'closed' && (
        <form className="settings-card" onSubmit={(e) => void handleSave(e)}>
          <strong className="text-[13px] text-[var(--ink-primary)]">
            {formMode === 'edit' ? `编辑 MCP 服务：${editing?.name}` : '添加 MCP 服务'}
          </strong>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <label>
              标识 Slug
              <input
                required
                pattern="^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$"
                value={slugDraft}
                onChange={(e) => setSlugDraft(e.target.value.toLowerCase())}
                placeholder="如 github / sqlite"
              />
            </label>
            <label>
              显示名称
              <input
                required
                maxLength={80}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder="如 GitHub MCP"
              />
            </label>
            <label>
              传输方式
              <select
                value={transportDraft}
                onChange={(e) => setTransportDraft(e.target.value as McpTransport)}
              >
                <option value="stdio">stdio（本地子进程）</option>
                <option value="http">http（Streamable HTTP）</option>
                <option value="sse">sse（Legacy SSE）</option>
              </select>
            </label>
          </div>

          <label>
            说明（可选）
            <input
              maxLength={400}
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
              placeholder="简要描述该 MCP 服务提供的能力"
            />
          </label>

          {transportDraft === 'stdio' ? (
            <>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_1fr]">
                <label>
                  启动命令 Command
                  <input
                    required
                    value={commandDraft}
                    onChange={(e) => setCommandDraft(e.target.value)}
                    placeholder="如 npx / uvx / node"
                  />
                </label>
                <label>
                  工作目录 cwd（可选，默认当前房间工作区）
                  <input
                    value={cwdDraft}
                    onChange={(e) => setCwdDraft(e.target.value)}
                    placeholder="绝对路径或相对工作区路径"
                  />
                </label>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label>
                  参数 Args（空格或换行分隔）
                  <textarea
                    rows={3}
                    value={argsDraft}
                    onChange={(e) => setArgsDraft(e.target.value)}
                    placeholder={'-y\n@modelcontextprotocol/server-everything'}
                  />
                </label>
                <label>
                  环境变量 Env（每行 KEY=VALUE）
                  <textarea
                    rows={3}
                    value={envDraft}
                    onChange={(e) => setEnvDraft(e.target.value)}
                    placeholder={'API_TOKEN=xxx'}
                  />
                </label>
              </div>
            </>
          ) : (
            <>
              <label>
                服务 URL
                <input
                  required
                  type="url"
                  value={urlDraft}
                  onChange={(e) => setUrlDraft(e.target.value)}
                  placeholder="https://example.com/mcp"
                />
              </label>
              <label>
                请求头 Headers（每行 Key: Value）
                <textarea
                  rows={3}
                  value={headersDraft}
                  onChange={(e) => setHeadersDraft(e.target.value)}
                  placeholder={'Authorization: Bearer ...'}
                />
              </label>
            </>
          )}

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label>
              安全审批策略
              <select
                value={approvalDraft}
                onChange={(e) => setApprovalDraft(e.target.value as McpApprovalMode)}
              >
                <option value="always">每次调用审批（最安全）</option>
                <option value="write_only">只读工具自动执行，写操作/未知需审批</option>
                <option value="never">全部自动执行（仅用于可信本地工具）</option>
              </select>
            </label>
            <label>
              请求超时 (ms)
              <input
                type="number"
                min={1000}
                max={300000}
                step={1000}
                value={timeoutDraft}
                onChange={(e) => setTimeoutDraft(e.target.value)}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="check">
              <input
                type="checkbox"
                checked={enabledDraft}
                onChange={(e) => setEnabledDraft(e.target.checked)}
              />
              <span>启用此 MCP 服务</span>
            </label>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setFormMode('closed');
                  setEditing(undefined);
                }}
              >
                取消
              </button>
              <button type="submit" className="btn-primary" disabled={saving}>
                {saving ? '保存中...' : '保存配置'}
              </button>
            </div>
          </div>
        </form>
      )}

      {!inSubView && (
        loading ? (
          <p className="muted text-[12.5px]">正在加载 MCP 服务...</p>
        ) : visibleServers.length === 0 ? (
          <div className="settings-card items-center py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
            {servers.length === 0
              ? '尚未配置任何 MCP 服务。点击右上角「添加 MCP」或「JSON 导入」。'
              : '没有符合当前筛选条件的 MCP 服务。'}
          </div>
        ) : (
          <div className="grid gap-2.5">
            {visibleServers.map((server) => {
            const isPlugin = server.source === 'plugin';
            const testing = Boolean(testingIds[server.id]);
            const testResult = testResults[server.id];
            return (
              <section key={server.id} className="settings-card">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11.5px] font-semibold text-[var(--ink-primary)]">
                        {server.slug}
                      </code>
                      <strong className="text-[13.5px] text-[var(--ink-primary)]">{server.name}</strong>
                      {isPlugin && (
                        <span className="status-pill">插件 · {server.pluginName ?? server.pluginId}</span>
                      )}
                      <span className="status-pill">{server.transport}</span>
                      <span className="status-pill">{APPROVAL_LABELS[server.approvalMode]}</span>
                      {server.conflictReason ? (
                        <span className="status-pill text-[var(--danger)]">冲突暂停</span>
                      ) : (
                        <span className={server.enabled ? 'status-pill good' : 'status-pill'}>
                          {server.enabled ? '已启用' : '已停用'}
                        </span>
                      )}
                    </div>
                    {server.conflictReason && (
                      <p className="mt-1 text-[11.5px] text-[var(--danger)]">
                        {server.conflictReason}
                      </p>
                    )}
                    <p className="mt-1 truncate text-[12px] text-[var(--ink-muted)]">
                      {server.transport === 'stdio'
                        ? [server.command, ...server.args].filter(Boolean).join(' ')
                        : server.url}
                    </p>
                    {server.description && (
                      <p className="mt-0.5 text-[12px] text-[var(--ink-secondary)]">
                        {server.description}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {isPlugin ? (
                      <span className="status-pill">由插件管理</span>
                    ) : (
                    <>
                    <button
                      type="button"
                      className="btn-secondary px-2 py-1 text-[11.5px]"
                      disabled={testing}
                      onClick={() => void handleTest(server)}
                    >
                      {testing ? <Loader2 size={12} className="animate-spin" /> : <PlugZap size={12} />}
                      <span>{testing ? '测试中' : '测试连接'}</span>
                    </button>
                    <button
                      type="button"
                      className="btn-secondary px-2 py-1 text-[11.5px]"
                      onClick={() => void handleToggle(server)}
                    >
                      {server.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="编辑 MCP"
                      aria-label={`编辑 MCP ${server.name}`}
                      onClick={() => openEdit(server)}
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn text-[var(--danger)]"
                      title="删除 MCP"
                      aria-label={`删除 MCP ${server.name}`}
                      onClick={() => void handleDelete(server)}
                    >
                      <Trash2 size={13} />
                    </button>
                    </>
                    )}
                  </div>
                </div>

                {testResult && (
                  <div className="mt-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5 text-[12px]">
                    <div className="flex items-center gap-1.5 font-medium">
                      {testResult.ok ? (
                        <>
                          <CheckCircle2 size={13} className="text-[var(--good)]" />
                          <span className="text-[var(--ink-primary)]">
                            连接成功 · {testResult.tools.length} 个工具 ({testResult.latencyMs}ms)
                          </span>
                        </>
                      ) : (
                        <>
                          <XCircle size={13} className="text-[var(--danger)]" />
                          <span className="text-[var(--danger)]">
                            连接失败：{testResult.error || '未知错误'}
                          </span>
                        </>
                      )}
                    </div>
                    {testResult.tools.length > 0 && (
                      <div className="mt-1.5 grid gap-1">
                        {testResult.tools.map((tool) => (
                          <div
                            key={tool.name}
                            className="flex items-center justify-between gap-2 rounded bg-[var(--bg-surface)] px-2 py-1"
                          >
                            <div className="min-w-0 flex-1">
                              <code className="text-[11px] text-[var(--accent-ink)]">
                                {tool.exposedName || tool.name}
                              </code>
                              {tool.description && (
                                <span className="ml-2 text-[11px] text-[var(--ink-muted)]">
                                  {tool.description}
                                </span>
                              )}
                            </div>
                            {tool.readOnlyHint && !tool.destructiveHint && (
                              <span className="status-pill shrink-0">只读</span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
        )
      )}
    </div>
  );
}
