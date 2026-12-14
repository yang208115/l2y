import { z } from 'zod';
import { fetchCodexWebPage, searchCodexWeb } from '../siwc/index.js';
import type { LocalToolDef, ToolExecContext } from './registry.js';

const MAX_INLINE_FETCH_CHARS = 24_000;
const EXCERPT_FETCH_CHARS = 16_000;

const webSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(500).describe('Search query keywords'),
  mode: z
    .enum(['live', 'cached'])
    .optional()
    .describe('Use live web access (default) or cached web index'),
  domains: z
    .array(z.string().trim().min(1).max(120))
    .max(10)
    .optional()
    .describe('Optional domain filter list, e.g. ["openai.com", "github.com"]'),
});

const webFetchInputSchema = z.object({
  url: z.string().trim().min(1).max(8192).describe('Full http:// or https:// URL to fetch'),
});

export const webSearchTool: LocalToolDef<typeof webSearchInputSchema> = {
  name: 'web_search',
  label: '联网搜索',
  description:
    'Search the web using the active ChatGPT Codex subscription. Use for current documentation, recent releases, live facts, or online references.',
  userDescription: '使用已连接的 ChatGPT 订阅额度联网搜索实时网页信息（所有人设/模型可用）',
  scope: 'always',
  category: 'web',
  requiresApproval: false,
  inputSchema: webSearchInputSchema,
  async execute(input, ctx: ToolExecContext): Promise<string> {
    if (!ctx.siwc) {
      throw new Error('ChatGPT 订阅服务未就绪，请先在设置中登录 ChatGPT 订阅账号。');
    }
    const result = await searchCodexWeb(ctx.siwc, {
      query: input.query,
      mode: input.mode,
      domains: input.domains,
      signal: ctx.signal,
    });

    if (result.sources.length === 0 && !result.output) {
      return `未找到与「${input.query}」相关的网页结果。`;
    }

    const lines: string[] = [];
    if (result.sources.length > 0) {
      lines.push(`搜索结果（共 ${result.sources.length} 条）：`);
      result.sources.forEach((source, index) => {
        const meta = source.publishedAt ? ` [${source.publishedAt}]` : '';
        lines.push(`${index + 1}. ${source.title}${meta}`);
        lines.push(`   URL: ${source.url}`);
        if (source.snippet) {
          lines.push(`   摘要: ${source.snippet}`);
        }
      });
    }
    if (result.output) {
      lines.push('', '检索摘要：', result.output);
    }
    return lines.join('\n');
  },
};

export const webFetchTool: LocalToolDef<typeof webFetchInputSchema> = {
  name: 'web_fetch',
  label: '读取网页',
  description:
    'Fetch and read the text content of a specific http:// or https:// webpage using the active ChatGPT Codex subscription.',
  userDescription: '使用已连接的 ChatGPT 订阅读取指定网址的网页正文（所有人设/模型可用）',
  scope: 'always',
  category: 'web',
  requiresApproval: false,
  inputSchema: webFetchInputSchema,
  async execute(input, ctx: ToolExecContext): Promise<string> {
    if (!ctx.siwc) {
      throw new Error('ChatGPT 订阅服务未就绪，请先在设置中登录 ChatGPT 订阅账号。');
    }
    const result = await fetchCodexWebPage(ctx.siwc, {
      url: input.url,
      signal: ctx.signal,
    });

    if (result.content.length > MAX_INLINE_FETCH_CHARS && ctx.saveArtifact) {
      const artifact = ctx.saveArtifact({
        type: 'markdown_report',
        title: `webpage-${new URL(result.url).hostname}`,
        summary: `${result.url} (${result.content.length} chars)`,
        content: `# ${result.url}\n\n${result.content}`,
      });
      return [
        `URL: ${result.url}`,
        `网页正文较长（${result.content.length} 字符），完整内容已保存为产物 ${artifact.id}（${artifact.filePath}）。`,
        '',
        result.content.slice(0, EXCERPT_FETCH_CHARS),
        '\n... [truncated; read full artifact if needed]',
      ].join('\n');
    }

    return [
      `URL: ${result.url}${result.truncated ? ' (内容已按 64,000 字符截断)' : ''}`,
      '',
      result.content,
    ].join('\n');
  },
};
