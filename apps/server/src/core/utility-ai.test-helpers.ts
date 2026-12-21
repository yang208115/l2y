import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { fixture } from '../adapters/test-support.js';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createRoomRoutes } from '../routes/rooms.js';
import { createSettingsRoutes } from '../routes/settings.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';
import { UtilityAiService, type UtilityAiServiceOptions } from './utility-ai.js';

export function createHarness(
  t: TestContext,
  utilityOptions?: Partial<Omit<UtilityAiServiceOptions, 'settings'>>,
) {
  const { workspacePath } = fixture(t, 'personal');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-utility-ai-'));
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const config = {
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  t.after(() => db.close());

  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const adapters = new AdapterRegistry();
  const artifacts = new ArtifactStore(config, repos.artifacts, bus);
  const utilityAi = new UtilityAiService({
    settings: repos.settings,
    ...utilityOptions,
  });
  const hub = new RoomHub(
    repos,
    bus,
    new ApprovalGate(repos.approvals, bus),
    artifacts,
    adapters,
    undefined,
    undefined,
    utilityAi,
  );
  const app = new Hono()
    .route('/api/settings', createSettingsRoutes(repos.settings, utilityAi))
    .route('/api/rooms', createRoomRoutes(repos, bus, hub, artifacts));

  return { repos, bus, adapters, artifacts, utilityAi, hub, app, workspacePath };
}
