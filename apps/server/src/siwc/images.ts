import { randomUUID } from 'node:crypto';
import {
  CODEX_IMAGE_MODELS,
  CODEX_IMAGE_MODEL_QUALITIES,
  DEFAULT_CODEX_IMAGE_MODEL,
  type CodexImageBackground,
  type CodexImageModel,
  type CodexImageQuality,
} from '@l2y/shared';
import type { SiwcAuthManager } from './auth-manager.js';
import {
  CODEX_BACKEND_BASE_URL,
  CODEX_OAUTH_ORIGINATOR,
  CODEX_USER_AGENT,
} from './constants.js';
import { classifyCodexHttpFailure, readJsonWithin, readTextWithin } from './http-error.js';
import { SiwcError } from './types.js';

export const MAX_CODEX_IMAGE_BYTES = 20 * 1024 * 1024;
export const RESPONSE_ENVELOPE_BYTES = 1024 * 1024;
const IMAGE_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF87A_SIGNATURE = Buffer.from('GIF87a', 'ascii');
const GIF89A_SIGNATURE = Buffer.from('GIF89a', 'ascii');
const IMAGE_BACKGROUNDS = new Set<CodexImageBackground>(['auto', 'transparent', 'opaque']);

export interface CodexImageGifOptions {
  frameCount?: number;
  frameDurationMs?: number;
}

export interface CodexImageReference {
  mimeType: string;
  data: Buffer;
}

export interface GeneratedCodexImage {
  data: Buffer;
  mimeType: 'image/png' | 'image/gif';
  width: number;
  height: number;
  requestedModel: CodexImageModel;
  reportedModel?: string;
  size: string;
  quality: CodexImageQuality;
  background: CodexImageBackground;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function validBase64Body(value: string, end: number): boolean {
  for (let i = 0; i < end; i++) {
    const code = value.charCodeAt(i);
    if (
      !(
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 43 ||
        code === 47
      )
    ) {
      return false;
    }
  }
  return true;
}

function decodeImageBytes(rawValue: unknown, maxBytes: number, format: string): Buffer {
  const encoded = nonEmpty(rawValue);
  const padding = encoded?.endsWith('==') ? 2 : encoded?.endsWith('=') ? 1 : 0;
  if (
    encoded === undefined ||
    encoded.length % 4 !== 0 ||
    !validBase64Body(encoded, encoded.length - padding)
  ) {
    throw new Error(`Codex 返回了无效的 base64 ${format} 图片数据`);
  }
  const decodedBytes = (encoded.length / 4) * 3 - padding;
  if (decodedBytes > maxBytes) {
    throw new Error('Codex 返回的图片体积超出限制');
  }
  const data = Buffer.from(encoded, 'base64');
  if (data.length !== decodedBytes) {
    throw new Error(`Codex 返回了损坏的 ${format} 图片数据`);
  }
  return data;
}

export function decodeCodexPng(
  rawValue: unknown,
  maxBytes = MAX_CODEX_IMAGE_BYTES,
): { data: Buffer; width: number; height: number } {
  const data = decodeImageBytes(rawValue, maxBytes, 'PNG');
  if (data.length < 24 || !data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error('Codex 返回的不是有效的 PNG 图片');
  }
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width * height > 8_294_400) {
    throw new Error('Codex 返回的 PNG 尺寸无效或超出限制');
  }
  return { data, width, height };
}

export function decodeCodexGif(
  rawValue: unknown,
  maxBytes = MAX_CODEX_IMAGE_BYTES,
): { data: Buffer; width: number; height: number } {
  const data = decodeImageBytes(rawValue, maxBytes, 'GIF');
  if (
    data.length < 14 ||
    (!data.subarray(0, 6).equals(GIF87A_SIGNATURE) &&
      !data.subarray(0, 6).equals(GIF89A_SIGNATURE))
  ) {
    throw new Error('Codex 返回的不是有效的 GIF 动图');
  }
  const width = data.readUInt16LE(6);
  const height = data.readUInt16LE(8);
  if (width <= 0 || height <= 0 || width * height > 8_294_400) {
    throw new Error('Codex 返回的 GIF 尺寸超出允许像素上限');
  }

  let offset = 13 + (data[10] & 0x80 ? 3 * (2 << (data[10] & 7)) : 0);
  let frames = 0;
  while (offset < data.length) {
    const kind = data[offset++];
    if (kind === 0x3b && offset === data.length && frames > 1) {
      return { data, width, height };
    }
    if (kind === 0x21) {
      offset++;
    } else if (kind === 0x2c && offset + 9 < data.length) {
      const frameWidth = data.readUInt16LE(offset + 4);
      const frameHeight = data.readUInt16LE(offset + 6);
      if (frameWidth === 0 || frameHeight === 0 || frameWidth > width || frameHeight > height) {
        break;
      }
      const flags = data[offset + 8];
      offset += 10 + (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
      if (++frames > 16) break;
    } else {
      break;
    }
    while (offset < data.length && data[offset] !== 0) {
      offset += 1 + data[offset];
    }
    offset++;
  }
  throw new Error('Codex 未返回有效的 GIF 动图帧');
}

export function normalizeCodexImageOptions(input: {
  model?: string;
  quality?: string;
  background?: string;
  size?: string;
  gif?: CodexImageGifOptions;
  editing?: boolean;
}): {
  model: CodexImageModel;
  quality: CodexImageQuality;
  background: CodexImageBackground;
  size: string;
  animation?: { output_format: 'gif'; frame_count?: number; frame_duration_ms?: number };
} {
  const modelRaw = nonEmpty(input.model) ?? DEFAULT_CODEX_IMAGE_MODEL;
  if (!(CODEX_IMAGE_MODELS as readonly string[]).includes(modelRaw)) {
    throw new Error(`不支持的图片模型：${modelRaw}`);
  }
  const model = modelRaw as CodexImageModel;

  const qualityRaw = nonEmpty(input.quality) ?? 'auto';
  const allowedQualities = CODEX_IMAGE_MODEL_QUALITIES[model];
  if (!(allowedQualities as readonly string[]).includes(qualityRaw)) {
    throw new Error(`模型 ${model} 不支持质量参数 ${qualityRaw}`);
  }
  const quality = qualityRaw as CodexImageQuality;

  const backgroundRaw = nonEmpty(input.background) ?? 'auto';
  if (!IMAGE_BACKGROUNDS.has(backgroundRaw as CodexImageBackground)) {
    throw new Error('background 必须是 auto、transparent 或 opaque');
  }
  const background = backgroundRaw as CodexImageBackground;

  const size = nonEmpty(input.size) ?? 'auto';
  if (size !== 'auto') {
    const match = /^(\d+)x(\d+)$/u.exec(size);
    const width = Number(match?.[1]);
    const height = Number(match?.[2]);
    const short = Math.min(width, height);
    const long = Math.max(width, height);
    const pixels = width * height;
    if (
      !match ||
      width % 16 !== 0 ||
      height % 16 !== 0 ||
      long > 3840 ||
      long > short * 3 ||
      pixels < 655_360 ||
      pixels > 8_294_400
    ) {
      throw new Error(
        'size 必须为 auto 或有效的 GPT Image 2 像素尺寸（宽高为 16 的倍数，长边<=3840，比例<=3:1，总像素在 655,360~8,294,400 之间）',
      );
    }
  }

  let animation: { output_format: 'gif'; frame_count?: number; frame_duration_ms?: number } | undefined;
  if (input.gif !== undefined) {
    if (input.editing) {
      throw new Error('Codex 订阅接口暂不支持带参考图的 GIF 动图编辑');
    }
    const { frameCount, frameDurationMs } = input.gif;
    if (
      (frameCount !== undefined && (!Number.isInteger(frameCount) || frameCount < 2 || frameCount > 16)) ||
      (frameDurationMs !== undefined &&
        (!Number.isInteger(frameDurationMs) || frameDurationMs < 20 || frameDurationMs > 655_350))
    ) {
      throw new Error('GIF 参数无效：frameCount 需为 2-16 的整数，frameDurationMs 需为 20-655350');
    }
    animation = {
      output_format: 'gif',
      ...(frameCount !== undefined ? { frame_count: frameCount } : {}),
      ...(frameDurationMs !== undefined ? { frame_duration_ms: frameDurationMs } : {}),
    };
  }

  return { model, quality, background, size, ...(animation ? { animation } : {}) };
}

export async function generateCodexImage(
  siwc: SiwcAuthManager,
  params: {
    prompt: string;
    model?: CodexImageModel;
    size?: string;
    quality?: CodexImageQuality;
    background?: CodexImageBackground;
    gif?: CodexImageGifOptions;
    referenceImages?: readonly CodexImageReference[];
    turnId?: string;
    reference?: string;
    signal?: AbortSignal;
    fetch?: typeof globalThis.fetch;
  },
): Promise<GeneratedCodexImage> {
  params.signal?.throwIfAborted();
  const prompt = params.prompt.trim();
  if (!prompt) {
    throw new Error('生图提示词 prompt 不能为空');
  }

  const editing = Boolean(params.referenceImages && params.referenceImages.length > 0);
  const options = normalizeCodexImageOptions({
    model: params.model,
    quality: params.quality,
    background: params.background,
    size: params.size,
    gif: params.gif,
    editing,
  });

  const reference = params.reference ?? 'siwc:active';
  const fetcher = params.fetch ?? siwc.fetcher;
  const baseUrl = (siwc.endpoints.codexBackendBaseUrl || CODEX_BACKEND_BASE_URL).replace(/\/+$/, '');
  const endpointUrl = `${baseUrl}/codex/images/${editing ? 'edits' : 'generations'}`;
  const turnId = params.turnId?.trim() || randomUUID();
  const animated = Boolean(options.animation);

  const images = editing
    ? params.referenceImages!.map((img) => ({
        image_url: `data:${img.mimeType};base64,${img.data.toString('base64')}`,
      }))
    : undefined;

  let creds = await siwc.getCodexCredentials(reference, params.signal);

  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      const fetchSignal = params.signal
        ? AbortSignal.any([params.signal, AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS);
      response = await fetcher(endpointUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${creds.accessToken}`,
          'chatgpt-account-id': creds.accountId,
          accept: 'application/json',
          'content-type': 'application/json',
          originator: CODEX_OAUTH_ORIGINATOR,
          'x-codex-image-turn-id': turnId,
          'user-agent': CODEX_USER_AGENT,
        },
        body: JSON.stringify({
          ...(images ? { images } : {}),
          prompt,
          background: options.background,
          model: options.model,
          quality: options.quality,
          size: options.size,
          ...(options.animation ?? {}),
        }),
        signal: fetchSignal,
      });
    } catch (err) {
      if (params.signal?.aborted) throw params.signal.reason;
      throw new Error(
        err instanceof Error && err.name === 'TimeoutError'
          ? `Codex 图片${editing ? '编辑' : '生成'}请求超时`
          : `Codex 图片${editing ? '编辑' : '生成'}请求失败`,
      );
    }

    params.signal?.throwIfAborted();

    if (response.status === 401 && attempt === 0) {
      await siwc.refreshAccessToken(reference, params.signal);
      creds = await siwc.getCodexCredentials(reference, params.signal);
      continue;
    }

    if (!response.ok) {
      if (animated && response.status === 400) {
        const text = await readTextWithin(response, 16 * 1024);
        if (/GIF output is not enabled for this request/iu.test(text)) {
          throw new Error('当前订阅通道暂未开放 GIF 动图生成，请尝试生成静态 PNG 图片或前往 ChatGPT 网页端。');
        }
      }
      const failure = await classifyCodexHttpFailure(response);
      const idSuffix = failure.requestId ? ` (request ${failure.requestId})` : '';
      if (failure.kind === 'renew') {
        throw new SiwcError('SIWC_AUTH_EXPIRED', `${failure.message}${idSuffix}`, false, 401);
      }
      throw new Error(`${failure.message}${idSuffix}`);
    }

    const maxEnvelopeBytes = Math.ceil(MAX_CODEX_IMAGE_BYTES / 3) * 4 + RESPONSE_ENVELOPE_BYTES;
    const payload = await readJsonWithin(response, maxEnvelopeBytes);
    if (!isRecord(payload)) {
      throw new Error('Codex 图片接口返回了无效的响应格式');
    }
    const firstItem = Array.isArray(payload.data) ? payload.data[0] : undefined;
    const encoded = isRecord(firstItem) ? firstItem.b64_json : undefined;
    if (typeof encoded !== 'string') {
      throw new Error('Codex 未返回任何图片数据');
    }

    const decoded = animated
      ? decodeCodexGif(encoded, MAX_CODEX_IMAGE_BYTES)
      : decodeCodexPng(encoded, MAX_CODEX_IMAGE_BYTES);
    const reportedModel = nonEmpty(payload.model);
    const reportedQuality = nonEmpty(payload.quality) as CodexImageQuality | undefined;
    const reportedBackground = nonEmpty(payload.background) as CodexImageBackground | undefined;

    return {
      data: decoded.data,
      mimeType: animated ? 'image/gif' : 'image/png',
      width: decoded.width,
      height: decoded.height,
      requestedModel: options.model,
      ...(reportedModel ? { reportedModel } : {}),
      size: `${decoded.width}x${decoded.height}`,
      quality: reportedQuality ?? options.quality,
      background: reportedBackground ?? options.background,
    };
  }

  throw new Error('ChatGPT 订阅授权已失效，请重新登录');
}
