import { execFile, spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { SiwcError, type SiwcSecretBackend, type SiwcStoreData } from './types.js';

const HOST_ID_PREFIX = 'urn:uuid:';
const SECRET_SERVICE_NAME = 'l2y-siwc';
const SECRET_TOOL_TIMEOUT_MS = 2000;

export interface SecretToolRunner {
  lookup(
    service: string,
    account: string,
  ): Promise<{ ok: boolean; stdout: string; stderr: string }>;
  store(
    label: string,
    service: string,
    account: string,
    secret: string,
  ): Promise<{ ok: boolean; stderr: string }>;
  clear(service: string, account: string): Promise<{ ok: boolean; stderr: string }>;
}

const defaultSecretToolRunner: SecretToolRunner = {
  lookup(service, account) {
    return new Promise((resolve) => {
      execFile(
        'secret-tool',
        ['lookup', 'service', service, 'account', account],
        { timeout: SECRET_TOOL_TIMEOUT_MS, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ ok: true, stdout, stderr });
            return;
          }
          // `secret-tool lookup` exits 1 with empty stderr when the entry simply does not exist.
          const exitCode = typeof error.code === 'number' ? error.code : null;
          if (exitCode === 1 && !stderr.trim()) {
            resolve({ ok: true, stdout: '', stderr: '' });
            return;
          }
          resolve({ ok: false, stdout: '', stderr: stderr || error.message });
        },
      );
    });
  },
  store(label, service, account, secret) {
    return new Promise((resolve) => {
      const child = spawn(
        'secret-tool',
        ['store', `--label=${label}`, 'service', service, 'account', account],
        { stdio: ['pipe', 'ignore', 'pipe'] },
      );
      let stderr = '';
      let settled = false;
      const done = (ok: boolean, message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok, stderr: message });
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        done(false, 'secret-tool timed out');
      }, SECRET_TOOL_TIMEOUT_MS);

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (error) => done(false, error.message));
      child.on('close', (code) => done(code === 0, stderr));
      child.stdin.end(secret, 'utf8');
    });
  },
  clear(service, account) {
    return new Promise((resolve) => {
      execFile(
        'secret-tool',
        ['clear', 'service', service, 'account', account],
        { timeout: SECRET_TOOL_TIMEOUT_MS, encoding: 'utf8' },
        (error, _stdout, stderr) => {
          if (!error) {
            resolve({ ok: true, stderr: '' });
            return;
          }
          const exitCode = typeof error.code === 'number' ? error.code : null;
          if (exitCode === 1 && !stderr.trim()) {
            resolve({ ok: true, stderr: '' });
            return;
          }
          resolve({ ok: false, stderr: stderr || error.message });
        },
      );
    });
  },
};

export class LinuxSecretServiceBackend implements SiwcSecretBackend {
  readonly kind = 'secret-service' as const;

  constructor(
    private readonly accountKey: string,
    private readonly runner: SecretToolRunner = defaultSecretToolRunner,
  ) {}

  async read(): Promise<string | null> {
    const result = await this.runner.lookup(SECRET_SERVICE_NAME, this.accountKey);
    if (!result.ok) throw new SiwcError('SIWC_STORAGE_ERROR', '系统钥匙串读取失败');
    return result.stdout.trim() ? result.stdout : null;
  }

  async write(payload: string): Promise<void> {
    const result = await this.runner.store(
      'l2y ChatGPT OAuth',
      SECRET_SERVICE_NAME,
      this.accountKey,
      payload,
    );
    if (!result.ok) throw new SiwcError('SIWC_STORAGE_ERROR', '系统钥匙串写入失败');
  }

  async clear(): Promise<void> {
    const result = await this.runner.clear(SECRET_SERVICE_NAME, this.accountKey);
    if (!result.ok) throw new SiwcError('SIWC_STORAGE_ERROR', '系统钥匙串清除失败');
  }
}

export class EncryptedFileSecretBackend implements SiwcSecretBackend {
  readonly kind = 'encrypted-file' as const;
  private readonly keyPath: string;
  private readonly dataPath: string;

  constructor(private readonly directory: string) {
    this.keyPath = join(directory, 'siwc-credentials.key');
    this.dataPath = join(directory, 'siwc-credentials.enc');
  }

  hasDataFile(): boolean {
    return existsSync(this.dataPath);
  }

  async read(): Promise<string | null> {
    if (!existsSync(this.dataPath)) return null;
    try {
      const record = JSON.parse(readFileSync(this.dataPath, 'utf8')) as {
        iv: string;
        tag: string;
        data: string;
      };
      const decipher = createDecipheriv(
        'aes-256-gcm',
        readFileSync(this.keyPath),
        Buffer.from(record.iv, 'hex'),
      );
      decipher.setAuthTag(Buffer.from(record.tag, 'hex'));
      return Buffer.concat([
        decipher.update(Buffer.from(record.data, 'hex')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new SiwcError('SIWC_STORAGE_ERROR', '无法解密本机 ChatGPT 凭据文件');
    }
  }

  async write(payload: string): Promise<void> {
    try {
      mkdirSync(this.directory, { recursive: true });
      if (!existsSync(this.keyPath)) {
        writeFileSync(this.keyPath, randomBytes(32), { mode: 0o600, flag: 'wx' });
      }
      chmodSync(this.keyPath, 0o600);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', readFileSync(this.keyPath), iv);
      const data = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
      const tempPath = `${this.dataPath}.${randomUUID()}.tmp`;
      writeFileSync(
        tempPath,
        JSON.stringify({
          v: 1,
          iv: iv.toString('hex'),
          tag: cipher.getAuthTag().toString('hex'),
          data: data.toString('hex'),
        }),
        { mode: 0o600 },
      );
      renameSync(tempPath, this.dataPath);
      chmodSync(this.dataPath, 0o600);
    } catch {
      throw new SiwcError('SIWC_STORAGE_ERROR', '无法保存本机加密 ChatGPT 凭据文件');
    }
  }

  async clear(): Promise<void> {
    try {
      if (existsSync(this.dataPath)) unlinkSync(this.dataPath);
    } catch {
      throw new SiwcError('SIWC_STORAGE_ERROR', '无法清理本机加密 ChatGPT 凭据文件');
    }
  }
}

export class MemorySecretBackend implements SiwcSecretBackend {
  readonly kind = 'memory' as const;
  private value: string | null = null;

  async read(): Promise<string | null> {
    return this.value;
  }

  async write(payload: string): Promise<void> {
    this.value = payload;
  }

  async clear(): Promise<void> {
    this.value = null;
  }
}

function emptyStore(extAgentHostId: string): SiwcStoreData {
  return {
    version: 1,
    extAgentHostId,
    activeProfileId: null,
    profiles: [],
  };
}

function parseStoreData(raw: string | null, fallbackHostId: string): SiwcStoreData {
  if (!raw) return emptyStore(fallbackHostId);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid store object');
    }
    const obj = parsed as Partial<SiwcStoreData>;
    const extAgentHostId =
      typeof obj.extAgentHostId === 'string' && obj.extAgentHostId.startsWith(HOST_ID_PREFIX)
        ? obj.extAgentHostId
        : fallbackHostId;
    const profiles = (Array.isArray(obj.profiles) ? obj.profiles : []).map((profile) => {
      const p = structuredClone(profile);
      return {
        ...p,
        authMode: p.authMode === 'codex' ? ('codex' as const) : ('siwc' as const),
        accountId: typeof p.accountId === 'string' && p.accountId.trim() ? p.accountId.trim() : null,
      };
    });
    const activeProfileId =
      typeof obj.activeProfileId === 'string' &&
      profiles.some((profile) => profile.profileId === obj.activeProfileId)
        ? obj.activeProfileId
        : (profiles[0]?.profileId ?? null);
    return {
      version: 1,
      extAgentHostId,
      activeProfileId,
      profiles,
    };
  } catch {
    throw new SiwcError('SIWC_STORAGE_ERROR', 'ChatGPT 凭据记录格式损坏');
  }
}

function readOrCreateHostId(hostFilePath: string | null): string {
  if (hostFilePath && existsSync(hostFilePath)) {
    try {
      const parsed = JSON.parse(readFileSync(hostFilePath, 'utf8')) as {
        extAgentHostId?: unknown;
      };
      if (
        typeof parsed.extAgentHostId === 'string' &&
        parsed.extAgentHostId.startsWith(HOST_ID_PREFIX)
      ) {
        return parsed.extAgentHostId;
      }
    } catch {
      /* Regenerate if corrupted. */
    }
  }
  const generated = `${HOST_ID_PREFIX}${randomUUID().toLowerCase()}`;
  if (hostFilePath) {
    mkdirSync(dirname(hostFilePath), { recursive: true });
    const temp = `${hostFilePath}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify({ extAgentHostId: generated }), { mode: 0o600 });
    renameSync(temp, hostFilePath);
    chmodSync(hostFilePath, 0o600);
  }
  return generated;
}

export interface SiwcCredentialStoreOptions {
  directory?: string;
  backend?: SiwcSecretBackend;
  preferKeyring?: boolean;
  secretToolRunner?: SecretToolRunner;
}

export class SiwcCredentialStore {
  private readonly hostFilePath: string | null;
  private readonly preferKeyring: boolean;
  private readonly customBackend: SiwcSecretBackend | undefined;
  private readonly directory: string | undefined;
  private readonly runner: SecretToolRunner;
  private activeBackend: SiwcSecretBackend;
  private data: SiwcStoreData;
  private writeQueue: Promise<void> = Promise.resolve();
  private initialized = false;

  constructor(options: SiwcCredentialStoreOptions = {}) {
    this.directory = options.directory;
    this.hostFilePath = options.directory ? join(options.directory, 'siwc-host.json') : null;
    this.preferKeyring = options.preferKeyring ?? true;
    this.customBackend = options.backend;
    this.runner = options.secretToolRunner ?? defaultSecretToolRunner;
    this.activeBackend =
      options.backend ??
      (options.directory
        ? new EncryptedFileSecretBackend(options.directory)
        : new MemorySecretBackend());
    this.data = emptyStore(readOrCreateHostId(this.hostFilePath));
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  get backendKind() {
    return this.activeBackend.kind;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    const hostId = readOrCreateHostId(this.hostFilePath);

    if (this.customBackend) {
      this.activeBackend = this.customBackend;
      this.data = parseStoreData(await this.activeBackend.read(), hostId);
      this.initialized = true;
      return;
    }

    const fileBackend = this.directory ? new EncryptedFileSecretBackend(this.directory) : null;
    const canTryKeyring =
      this.preferKeyring &&
      process.platform === 'linux' &&
      (Boolean(process.env.DBUS_SESSION_BUS_ADDRESS) || this.runner !== defaultSecretToolRunner);

    if (canTryKeyring) {
      const accountKey = this.directory
        ? `store-${createHash('sha256').update(this.directory).digest('hex').slice(0, 16)}`
        : 'default';
      const keyringBackend = new LinuxSecretServiceBackend(accountKey, this.runner);
      try {
        const keyringRaw = await keyringBackend.read();
        if (keyringRaw) {
          this.activeBackend = keyringBackend;
          this.data = parseStoreData(keyringRaw, hostId);
          this.initialized = true;
          return;
        }
        if (fileBackend?.hasDataFile()) {
          this.activeBackend = fileBackend;
          this.data = parseStoreData(await fileBackend.read(), hostId);
          this.initialized = true;
          return;
        }
        this.activeBackend = keyringBackend;
        this.data = emptyStore(hostId);
        this.initialized = true;
        return;
      } catch {
        // Fall back seamlessly to AES-256-GCM encrypted file storage when keyring is unavailable.
      }
    }

    if (fileBackend) {
      this.activeBackend = fileBackend;
      this.data = parseStoreData(await fileBackend.read(), hostId);
    } else {
      this.activeBackend = new MemorySecretBackend();
      this.data = emptyStore(hostId);
    }
    this.initialized = true;
  }

  getSnapshot(): SiwcStoreData {
    return structuredClone(this.data);
  }

  async update(mutator: (current: SiwcStoreData) => SiwcStoreData): Promise<SiwcStoreData> {
    if (!this.initialized) await this.init();
    const run = async (): Promise<SiwcStoreData> => {
      const next = mutator(structuredClone(this.data));
      const payload = JSON.stringify(next);
      try {
        await this.activeBackend.write(payload);
      } catch (error) {
        if (
          this.activeBackend.kind === 'secret-service' &&
          this.directory &&
          this.data.profiles.length === 0
        ) {
          const fallback = new EncryptedFileSecretBackend(this.directory);
          await fallback.write(payload);
          this.activeBackend = fallback;
        } else {
          throw error;
        }
      }
      this.data = structuredClone(next);
      return this.getSnapshot();
    };
    const nextPromise = this.writeQueue.then(run, run);
    this.writeQueue = nextPromise.then(
      () => undefined,
      () => undefined,
    );
    return nextPromise;
  }
}
