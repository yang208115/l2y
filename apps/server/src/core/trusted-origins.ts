import { isLoopbackHost } from '../siwc/constants.js';

export interface TrustedOriginEntry {
  origin: string;
  protocol: 'http:' | 'https:';
  host: string;
  hostname: string;
}

type TrustedOriginsProvider = () => ReadonlySet<string>;

let activeProvider: TrustedOriginsProvider | null = null;

export function setTrustedOriginsProvider(provider: TrustedOriginsProvider | null): void {
  activeProvider = provider;
}

export function parseSingleTrustedOrigin(raw: string): TrustedOriginEntry | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  return {
    origin: parsed.origin,
    protocol: parsed.protocol,
    host: parsed.host.toLowerCase(),
    hostname: parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ''),
  };
}

export function parseTrustedOrigins(
  raw = process.env.L2Y_TRUSTED_ORIGINS,
): TrustedOriginEntry[] {
  if (!raw?.trim()) return [];
  const entries: TrustedOriginEntry[] = [];
  const seen = new Set<string>();

  for (const part of raw.split(',')) {
    const entry = parseSingleTrustedOrigin(part);
    if (!entry || seen.has(entry.origin)) continue;
    seen.add(entry.origin);
    entries.push(entry);
  }

  return entries;
}

export function getTrustedOriginSet(raw?: string): Set<string> {
  if (raw !== undefined) {
    return new Set(parseTrustedOrigins(raw).map((entry) => entry.origin));
  }
  if (activeProvider !== null) {
    return new Set(activeProvider());
  }
  return new Set(parseTrustedOrigins(process.env.L2Y_TRUSTED_ORIGINS).map((entry) => entry.origin));
}

export function isTrustedOrigin(
  originHeader: string | undefined | null,
  raw?: string,
): boolean {
  const trimmed = originHeader?.trim();
  if (!trimmed) return false;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false;
  return isLoopbackHost(parsed.hostname) || getTrustedOriginSet(raw).has(parsed.origin);
}

export function isAllowedLocalOrTrustedRequest(
  originHeader: string | undefined | null,
  secFetchSiteHeader: string | undefined | null,
  raw?: string,
): boolean {
  const secFetchSite = (secFetchSiteHeader ?? '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  if (originHeader?.trim()) {
    return isTrustedOrigin(originHeader, raw);
  }
  return true;
}

function matchesProtocolHost(
  proto: 'http' | 'https',
  hostVal: string,
  trusted: Set<string>,
): boolean {
  const parsed = URL.parse(`${proto}://${hostVal}`);
  if (!parsed) return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.pathname !== '/') return false;
  return trusted.has(parsed.origin);
}

export function isTrustedProxyHost(
  rawHostHeader: string | undefined | null,
  rawProtoHeader?: string | undefined | null,
  raw?: string,
): boolean {
  const hostVal = rawHostHeader?.split(',')[0]?.trim() ?? '';
  if (!hostVal) return false;
  const trusted = getTrustedOriginSet(raw);
  if (trusted.size === 0) return false;
  const proto = rawProtoHeader?.split(',')[0]?.trim().toLowerCase() ?? '';
  if (proto === 'http' || proto === 'https') {
    return matchesProtocolHost(proto, hostVal, trusted);
  }
  if (!proto) {
    return matchesProtocolHost('http', hostVal, trusted)
      || matchesProtocolHost('https', hostVal, trusted);
  }
  return false;
}
