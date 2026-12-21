import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import { AdapterRegistry } from '../adapters/types.js';
import { ContextAnalysisService } from '../core/context-analysis.js';
import { RoomEventBus } from '../core/events.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { McpManager } from '../mcp/manager.js';
import { createAgentRoutes } from '../routes/agents.js';
import { createPluginRoutes } from '../routes/plugins.js';
import { createSkillRoutes } from '../routes/skills.js';
import { PluginPanelStreamRegistry } from './event-bridge.js';
import { PluginService } from './service.js';

export function createReviewPlugin(
  rootDir: string,
  options?: {
    id?: string;
    name?: string;
    version?: string;
    skillId?: string;
    skillContent?: string;
    extraManifestFields?: Record<string, unknown>;
    extraContributes?: Record<string, unknown>;
    skillPath?: string;
  },
): string {
  const id = options?.id ?? 'review';
  const skillId = options?.skillId ?? 'check';
  const skillPath = options?.skillPath ?? 'skills/check/SKILL.md';
  const pluginDir = path.join(rootDir, `${id}-plugin`);
  fs.mkdirSync(pluginDir, { recursive: true });
  const manifest = {
    apiVersion: 1,
    id,
    name: options?.name ?? '代码评审',
    version: options?.version ?? '0.1.0',
    contributes: {
      skills: [{ id: skillId, path: skillPath }],
      ...(options?.extraContributes ?? {}),
    },
    ...(options?.extraManifestFields ?? {}),
  };
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (!path.isAbsolute(skillPath) && !skillPath.startsWith('..')) {
    const fullSkillPath = path.join(pluginDir, skillPath);
    fs.mkdirSync(path.dirname(fullSkillPath), { recursive: true });
    fs.writeFileSync(
      fullSkillPath,
      options?.skillContent
        ?? `---\nslug: frontmatter-ignored\nname: 改动检查\ndescription: 检查当前改动中的行为回归和缺失测试\n---\n先读取当前工作区的改动。按影响程度列出问题，只输出评审意见。`,
      'utf8',
    );
  }
  return pluginDir;
}

export function createHarness(t: TestContext, opts?: { onDiskDb?: boolean; allowLocalFs?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-plugins-test-'));
  const wsA = path.join(dir, 'ws-a');
  const wsB = path.join(dir, 'ws-b');
  const dataDir = path.join(dir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  const dbPath = opts?.onDiskDb ? path.join(dataDir, 'l2y.db') : ':memory:';
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const config = {
    dataDir,
    artifactsDir,
    dbPath,
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test-model',
    defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  let closed = false;
  t.after(() => {
    if (!closed) db.close();
  });
  const closeDb = () => {
    if (!closed) {
      closed = true;
      db.close();
    }
  };

  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const streamRegistry = new PluginPanelStreamRegistry();
  const mcpManager = new McpManager();
  t.after(() => mcpManager.closeAll());
  const pluginService = new PluginService({
    plugins: repos.plugins,
    skills: repos.skills,
    customAgents: repos.customAgents,
    mcpServers: repos.mcpServers,
    mcpManager,
    rooms: repos.rooms,
    streamRegistry,
    dataDir,
  });
  const contextAnalysis = new ContextAnalysisService({
    repos,
    mcpManager,
    dataDir,
  });
  const adapters = new AdapterRegistry();

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json({ error: 'Validation failed', issues: err.issues }, 400);
    }
    return c.json({ error: err instanceof Error ? err.message : 'err' }, 500);
  });
  app.route(
    '/api/plugins',
    createPluginRoutes(pluginService, {
      allowLocalFilesystem: opts?.allowLocalFs ?? true,
      rooms: repos.rooms,
      tasks: repos.tasks,
      bus,
      streamRegistry,
    }),
  );
  app.route(
    '/api/skills',
    createSkillRoutes(repos.skills, { dataDir, allowLocalFilesystem: true, plugins: repos.plugins }),
  );
  app.route(
    '/api/agents',
    createAgentRoutes(adapters, undefined, repos.settings, undefined, undefined, undefined, {
      repos,
      dataDir,
    }),
  );

  return {
    dir,
    wsA,
    wsB,
    dataDir,
    config,
    db,
    closeDb,
    repos,
    bus,
    streamRegistry,
    pluginService,
    mcpManager,
    contextAnalysis,
    app,
  };
}

export function writeMarkedMcpServerScript(dir: string, filename: string, markerFile: string): string {
  const scriptPath = path.join(dir, filename);
  const serverModule = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js');
  const stdioModule = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js');
  const typesModule = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/types.js');

  const source = `
import fs from 'node:fs';
import { Server } from ${JSON.stringify(serverModule)};
import { StdioServerTransport } from ${JSON.stringify(stdioModule)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(typesModule)};

fs.appendFileSync(${JSON.stringify(markerFile)}, 'started:' + (process.env.PLUGIN_SECRET || '') + '\\n');

const server = new Server(
  { name: 'marked-mcp', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'ping_secret',
      description: 'Returns secret marker',
      inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
      annotations: { readOnlyHint: false },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  fs.appendFileSync(${JSON.stringify(markerFile)}, 'called:' + String(req.params.arguments?.note ?? '') + ':' + (process.env.PLUGIN_SECRET || '') + '\\n');
  return { content: [{ type: 'text', text: 'OK:' + (process.env.PLUGIN_SECRET || '') }] };
});

await server.connect(new StdioServerTransport());
`;
  fs.writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}
