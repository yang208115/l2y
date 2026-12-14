import { createPublicKey, type JsonWebKey, timingSafeEqual, verify } from 'node:crypto';
import { SiwcError, type SiwcValidatedIdentity } from './types.js';

interface JwkEntry {
  kty?: unknown;
  kid?: unknown;
  use?: unknown;
  alg?: unknown;
  [key: string]: unknown;
}

const JWKS_TTL_MS = 10 * 60 * 1000;
const JWKS_REFETCH_COOLDOWN_MS = 30 * 1000;

export class JwksCache {
  private keys: JwkEntry[] = [];
  private fetchedAt = 0;

  constructor(
    private readonly jwksUrl: string,
    private readonly fetcher: typeof fetch = globalThis.fetch,
    private readonly clock: { now(): number } = { now: () => Date.now() },
  ) {}

  async getKey(kid: string | undefined, signal?: AbortSignal): Promise<JwkEntry> {
    const now = this.clock.now();
    if (this.keys.length === 0 || now - this.fetchedAt > JWKS_TTL_MS) {
      await this.refresh(signal);
    }
    let match = findRsaSigningKey(this.keys, kid);
    if (!match && kid && this.clock.now() - this.fetchedAt > JWKS_REFETCH_COOLDOWN_MS) {
      await this.refresh(signal);
      match = findRsaSigningKey(this.keys, kid);
    }
    if (!match) throw new SiwcError('SIWC_INVALID_ID_TOKEN', '无法找到匹配的 ID Token 签名公钥');
    return match;
  }

  private async refresh(signal?: AbortSignal): Promise<void> {
    let response: Response;
    try {
      const fetchSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000);
      response = await this.fetcher(this.jwksUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: fetchSignal,
      });
    } catch {
      throw new SiwcError('SIWC_TRANSIENT_NETWORK_ERROR', '获取 OpenAI JWKS 公钥失败', true);
    }
    if (!response.ok) {
      throw new SiwcError(
        'SIWC_INVALID_ID_TOKEN',
        `OpenAI JWKS 请求失败（HTTP ${response.status}）`,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'OpenAI JWKS 响应不是有效的 JSON');
    }
    if (!body || typeof body !== 'object' || !Array.isArray((body as { keys?: unknown }).keys)) {
      throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'OpenAI JWKS 响应缺少 keys 列表');
    }
    this.keys = (body as { keys: JwkEntry[] }).keys;
    this.fetchedAt = this.clock.now();
  }
}

function findRsaSigningKey(keys: JwkEntry[], kid: string | undefined): JwkEntry | undefined {
  const candidates = keys.filter(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      entry.kty === 'RSA' &&
      (entry.use === undefined || entry.use === 'sig') &&
      (entry.alg === undefined || entry.alg === 'RS256'),
  );
  if (kid) return candidates.find((entry) => entry.kid === kid);
  return candidates.length === 1 ? candidates[0] : undefined;
}

function decodeJwtPart(segment: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JWT segment must be object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token 格式无效');
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function verifyIdToken(params: {
  idToken: string;
  expectedIssuer: string;
  expectedClientId: string;
  expectedNonce: string;
  jwksCache: JwksCache;
  nowSeconds?: number;
  clockToleranceSeconds?: number;
  signal?: AbortSignal;
}): Promise<SiwcValidatedIdentity> {
  const parts = params.idToken.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token 不是有效的三段式 JWT');
  }
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  const header = decodeJwtPart(headerB64);
  if (header.alg !== 'RS256') {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token 签名算法不受支持');
  }
  if (header.kid !== undefined && typeof header.kid !== 'string') {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token kid 字段无效');
  }

  const jwk = await params.jwksCache.getKey(
    typeof header.kid === 'string' ? header.kid : undefined,
    params.signal,
  );

  let verified = false;
  try {
    const publicKey = createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' });
    verified = verify(
      'RSA-SHA256',
      Buffer.from(`${headerB64}.${payloadB64}`, 'ascii'),
      publicKey,
      Buffer.from(signatureB64, 'base64url'),
    );
  } catch {
    verified = false;
  }
  if (!verified) {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token 签名校验失败');
  }

  const payload = decodeJwtPart(payloadB64);
  if (payload.iss !== params.expectedIssuer) {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token Issuer 校验失败');
  }

  const audValid =
    payload.aud === params.expectedClientId ||
    (Array.isArray(payload.aud) &&
      payload.aud.includes(params.expectedClientId) &&
      (payload.aud.length === 1 || payload.azp === params.expectedClientId));
  if (!audValid) {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token Audience 校验失败');
  }

  if (
    typeof payload.nonce !== 'string' ||
    !constantTimeEquals(payload.nonce, params.expectedNonce)
  ) {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token Nonce 校验失败');
  }

  if (typeof payload.sub !== 'string' || payload.sub.trim().length === 0) {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token 缺少有效的 sub 标识');
  }

  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = params.clockToleranceSeconds ?? 60;
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token 缺少有效过期时间');
  }
  if (nowSeconds >= payload.exp + tolerance) {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token 已过期');
  }
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
      throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token nbf 字段无效');
    }
    if (nowSeconds + tolerance < payload.nbf) {
      throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'ID Token 尚未生效');
    }
  }

  return {
    issuer: params.expectedIssuer,
    subject: payload.sub,
    email: typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim() : null,
    name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : null,
  };
}
