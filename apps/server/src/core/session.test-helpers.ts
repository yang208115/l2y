import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { fixture } from '../adapters/test-support.js';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createArtifactRoutes } from '../routes/artifacts.js';
import { createMemoryRoutes } from '../routes/memories.js';
import { createPersonaRoutes } from '../routes/personas.js';
import { createRoomRoutes } from '../routes/rooms.js';
import { createSettingsRoutes } from '../routes/settings.js';
import { createWorkspaceRoutes } from '../routes/workspaces.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';

export function setup(t: TestContext, _persistent = false) {
  const { workspacePath, ctx } = fixture(t, 'personal');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-session-data-'));
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = {
    dataDir, artifactsDir, dbPath: ':memory:',
    host: '127.0.0.1', port: 4321, defaultModel: 'test', defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  t.after(() => db.close());
  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const adapters = new AdapterRegistry();
  const store = new ArtifactStore(config, repos.artifacts, bus);
  const hub = new RoomHub(repos, bus, new ApprovalGate(repos.approvals, bus), store, adapters);
  const app = new Hono()
    .route('/api/workspaces', createWorkspaceRoutes(repos))
    .route('/api/personas', createPersonaRoutes(repos.personas, repos.settings))
    .route('/api/memories', createMemoryRoutes(repos.memories))
    .route('/api/artifacts', createArtifactRoutes(repos.artifacts, store))
    .route('/api/rooms', createRoomRoutes(repos, bus, hub, store))
    .route('/api/settings', createSettingsRoutes(repos.settings));
  const request = (url: string, body: object, method = 'POST') => app.request('/api/' + url, {
    method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  });
  return { db, repos, bus, hub, adapters, store, app, request, workspacePath, config, ctx };
}
