import fs from 'node:fs';
import {
  CodexImageBackgroundSchema,
  CodexImageModelSchema,
  CodexImageQualitySchema,
} from '@l2y/shared';
import { z } from 'zod';
import { inferMimeType } from '../core/artifacts.js';
import { type CodexImageReference, generateCodexImage } from '../siwc/index.js';
import { resolveInWorkspace } from './fs.js';
import type { LocalToolDef, ToolExecContext } from './registry.js';

const ALLOWED_REFERENCE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_REFERENCE_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_REFERENCE_TOTAL_BYTES = 30 * 1024 * 1024;

const ReferenceImageInputSchema = z
  .object({
    artifactId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Artifact or uploaded attachment ID in the current chatroom'),
    filePath: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Relative path to a reference image inside the bound workspace'),
  })
  .refine((item) => Boolean(item.artifactId) !== Boolean(item.filePath), {
    message: 'Each reference image must specify exactly one of artifactId or filePath.',
  });

function resolveReferenceImages(
  inputs: ReadonlyArray<{ artifactId?: string; filePath?: string }>,
  ctx: ToolExecContext,
): CodexImageReference[] {
  const resolved: CodexImageReference[] = [];
  let totalBytes = 0;

  for (const item of inputs) {
    let data: Buffer;
    let mimeType: string;

    if (item.artifactId) {
      if (!ctx.resolveRoomImageArtifact) {
        throw new Error('当前上下文不支持读取聊天室图片产物作为参考图');
      }
      const hit = ctx.resolveRoomImageArtifact(item.artifactId);
      if (!hit) {
        throw new Error(`找不到指定参考图产物：${item.artifactId}`);
      }
      mimeType = hit.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
      data = hit.data;
    } else if (item.filePath) {
      if (!ctx.workspacePath?.trim()) {
        throw new Error('未绑定本地工作区，无法按 filePath 读取参考图；请改用聊天室图片附件的 artifactId');
      }
      const absPath = resolveInWorkspace(ctx.workspacePath, item.filePath);
      const stat = fs.statSync(absPath, { throwIfNoEntry: false });
      if (!stat || !stat.isFile()) {
        throw new Error(`参考图文件不存在：${item.filePath}`);
      }
      mimeType = inferMimeType(absPath);
      data = fs.readFileSync(absPath);
    } else {
      continue;
    }

    if (!ALLOWED_REFERENCE_MIMES.has(mimeType)) {
      throw new Error(`不支持的参考图格式（${mimeType || 'unknown'}），仅支持 PNG、JPEG、WebP 或 GIF`);
    }
    if (data.length === 0 || data.length > MAX_REFERENCE_IMAGE_BYTES) {
      throw new Error('单张参考图大小无效或超过 15 MiB 限制');
    }
    totalBytes += data.length;
    if (totalBytes > MAX_REFERENCE_TOTAL_BYTES) {
      throw new Error('参考图总大小超过 30 MiB 限制');
    }
    resolved.push({ mimeType, data });
  }

  return resolved;
}

const generateImageInputSchema = z.object({
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe('Self-contained prompt describing the subject, style, composition, or edits'),
  model: CodexImageModelSchema.optional().describe('Optional image engine (defaults to gpt-image-2)'),
  size: z
    .string()
    .trim()
    .max(32)
    .optional()
    .describe('Optional WxH resolution (e.g. 1536x1024, 1024x1536) or "auto"'),
  quality: CodexImageQualitySchema.optional().describe(
    'Optional quality: auto, low, medium, high (xhigh/max only on experimental models)',
  ),
  background: CodexImageBackgroundSchema.optional().describe(
    'Optional background: auto, transparent, or opaque',
  ),
  gif: z
    .object({
      frameCount: z.number().int().min(2).max(16).optional(),
      frameDurationMs: z.number().int().min(20).max(655350).optional(),
    })
    .optional()
    .describe('Only when the user explicitly requests an animated GIF'),
  referenceImages: z
    .array(ReferenceImageInputSchema)
    .min(1)
    .max(5)
    .optional()
    .describe('1-5 reference images for editing or guided creation'),
});

export const generateImageTool: LocalToolDef<typeof generateImageInputSchema> = {
  name: 'generate_image',
  label: '图片生成与编辑',
  description:
    'Generate new images or edit existing images using the active ChatGPT Codex subscription (GPT Image 2). Omit referenceImages for text-to-image generation, or pass 1-5 referenceImages (by room artifactId or workspace filePath) for reference-guided edits.',
  userDescription: '使用已连接的 ChatGPT 订阅生成或基于参考图编辑图片（支持多尺寸与 PNG/GIF）',
  scope: 'always',
  category: 'media',
  requiresApproval: false,
  inputSchema: generateImageInputSchema,
  async execute(input, ctx: ToolExecContext): Promise<string> {
    if (!ctx.siwc) {
      throw new Error('ChatGPT 订阅服务未就绪，请先在设置中登录 ChatGPT 订阅账号。');
    }
    if (!ctx.saveBinaryArtifact) {
      throw new Error('当前执行上下文不支持保存生成图片产物。');
    }

    const referenceImages =
      input.referenceImages && input.referenceImages.length > 0
        ? resolveReferenceImages(input.referenceImages, ctx)
        : undefined;

    const generated = await generateCodexImage(ctx.siwc, {
      prompt: input.prompt,
      model: input.model,
      size: input.size,
      quality: input.quality,
      background: input.background,
      gif: input.gif,
      referenceImages,
      turnId: ctx.toolCallId,
      signal: ctx.signal,
    });

    const ext = generated.mimeType === 'image/gif' ? 'gif' : 'png';
    const suffix = (ctx.toolCallId || 'img').replace(/[^a-zA-Z0-9_-]/g, '').slice(-8) || 'output';
    const title = `generated-${suffix}.${ext}`;
    const modelUsed = generated.reportedModel ?? generated.requestedModel;
    const summaryPrompt = input.prompt.replace(/\s+/g, ' ').trim().slice(0, 100);
    const summary = `${modelUsed} · ${generated.size} · ${summaryPrompt}`;

    const artifact = ctx.saveBinaryArtifact({
      type: 'generated_image',
      title,
      summary,
      mimeType: generated.mimeType,
      originalFilename: title,
      data: generated.data,
    });

    return [
      `Generated ${ext.toUpperCase()} image (${generated.size}, model: ${modelUsed}).`,
      `artifactId: ${artifact.id}`,
      `title: ${artifact.title}`,
      `filePath: ${artifact.filePath}`,
      'The generated image is already displayed inline to the user in the chat timeline and saved as a room artifact. Do not output a fabricated markdown image link.',
    ].join('\n');
  },
};
