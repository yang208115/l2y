import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderKind } from '@l2y/shared';
import { ProviderKindSchema } from '@l2y/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../../..');

function loadEnvFile(envPath: string): void {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(REPO_ROOT, '.env'));

export interface AppConfig {
  host: string;
  port: number;
  webPort?: number;
  pluginIngressHost?: string;
  pluginIngressPort?: number;
  dataDir: string;
  dbPath: string;
  artifactsDir: string;
  defaultProvider: ProviderKind;
  defaultModel: string;
  defaultBaseUrl?: string;
}

export function loadConfig(): AppConfig {
  const host = process.env.L2Y_HOST || '127.0.0.1';
  const port = Number.parseInt(process.env.L2Y_PORT || '4321', 10);
  const rawWebPort = Number.parseInt(process.env.L2Y_WEB_PORT || '', 10);
  const webPort = Number.isInteger(rawWebPort) && rawWebPort >= 1 && rawWebPort <= 65535
    ? rawWebPort
    : 5173;
  const pluginIngressHost = process.env.L2Y_PLUGIN_INGRESS_HOST?.trim() || undefined;
  const rawIngressPort = Number.parseInt(process.env.L2Y_PLUGIN_INGRESS_PORT || '', 10);
  const pluginIngressPort = Number.isInteger(rawIngressPort) && rawIngressPort >= 1 && rawIngressPort <= 65535
    ? rawIngressPort
    : undefined;
  const rawDataDir = process.env.L2Y_DATA_DIR || '.l2y';
  const dataDir = path.isAbsolute(rawDataDir)
    ? rawDataDir
    : path.resolve(REPO_ROOT, rawDataDir);
  const dbPath = path.join(dataDir, 'l2y.db');
  const artifactsDir = path.join(dataDir, 'artifacts');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });

  const parsedProvider = ProviderKindSchema.safeParse(process.env.L2Y_DEFAULT_PROVIDER);
  const defaultProvider: ProviderKind = parsedProvider.success
    ? parsedProvider.data
    : 'openai-compatible';
  const defaultModel = process.env.L2Y_DEFAULT_MODEL || 'gpt-4o-mini';
  const defaultBaseUrl = defaultProvider === 'openai' || defaultProvider === 'openai-compatible'
    ? process.env.OPENAI_BASE_URL || undefined
    : undefined;

  return {
    host,
    port: Number.isFinite(port) && port > 0 ? port : 4321,
    webPort,
    pluginIngressHost,
    pluginIngressPort,
    dataDir,
    dbPath,
    artifactsDir,
    defaultProvider,
    defaultModel,
    defaultBaseUrl,
  };
}
