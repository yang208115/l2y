import { Server } from 'node:http';
import path from 'node:path';
import { serve, type HttpBindings } from '@hono/node-server';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import { AcpSessionPool } from './adapters/acp-session-pool.js';
import { AgyAcpAdapter, applyAgySessionTitleUpdate } from './adapters/agy-acp.js';
import { AgyUsageService } from './adapters/agy-usage.js';
import { CodexAdapter, resolveCodexSandboxMode } from './adapters/codex.js';
import { PersonalAgentAdapter } from './adapters/personal.js';
import { AdapterRegistry } from './adapters/types.js';
import { loadConfig } from './config.js';
import { AgyQuotaGuard } from './core/agy-quota-guard.js';
import { AgyTeamworkMonitor } from './core/agy-teamwork/index.js';
import { ApprovalGate } from './core/approvals.js';
import { ArtifactStore } from './core/artifacts.js';
import { ContextAnalysisService } from './core/context-analysis.js';
import { RoomEventBus } from './core/events.js';
import { RoomHub } from './core/hub.js';
import { createBackgroundApprovalHandler } from './core/hub/background-approval.js';
import { ProfileMemoryService } from './core/profile-memory.js';
import { InstanceLock, recoverInterruptedState } from './core/recovery.js';
import { RESTART_EXIT_CODE, ServerRestart } from './core/restart.js';
import { RemoteAccessServer } from './core/remote-access.js';
import { SafetyGuardService } from './core/safety-engine.js';
import { createShareBoundaryMiddleware, ShareService } from './core/share-service.js';
import { TerminalManager } from './core/terminal.js';
import { setTrustedOriginsProvider } from './core/trusted-origins.js';
import { UtilityAiService } from './core/utility-ai.js';
import { createRepositories } from './db/repos.js';
import { initDatabase } from './db/sqlite.js';
import { createAgentRoutes } from './routes/agents.js';
import { createApprovalRoutes } from './routes/approvals.js';
import { createArtifactRoutes } from './routes/artifacts.js';
import { localCors } from './routes/cors.js';
import { createFsRoutes } from './routes/fs.js';
import { createHookRoutes } from './routes/hooks.js';
import { createMcpRoutes } from './routes/mcp.js';
import { createMemoryRoutes } from './routes/memories.js';
import { createPersonaRoutes } from './routes/personas.js';
import { createSettingsRoutes } from './routes/settings.js';
import { PluginPanelStreamRegistry } from './plugins/event-bridge.js';
import { HeadlessAgentService } from './plugins/headless-agent.js';
import { PluginIngressServer } from './plugins/ingress.js';
import { PluginRuntimeManager } from './plugins/runtime-manager.js';
import { PluginService } from './plugins/service.js';
import { createPluginRoutes } from './routes/plugins.js';
import { createRoomRoutes, createContextRoutes } from './routes/rooms.js';
import { createStatsRoutes } from './routes/stats.js';
import { createTeamworkRoutes } from './routes/teamwork.js';
import { createPublicShareRoutes } from './routes/share-public.js';
import { createRoomShareRoutes } from './routes/shares.js';
import { createSiwcRoutes } from './routes/siwc.js';
import { createSkillRoutes } from './routes/skills.js';
import { createWorkbenchRoutes } from './routes/workbench.js';
import { createWorkspaceRoutes } from './routes/workspaces.js';
import { McpManager } from './mcp/manager.js';
import {
  isLoopbackHost,
  SiwcAuthManager,
  SiwcCredentialStore,
  SiwcModelsService,
  SiwcUsageService,
} from './siwc/index.js';

const config = loadConfig();
const db = initDatabase(config);
const repos = createRepositories(db);
const bus = new RoomEventBus();
const instanceLock = new InstanceLock(`${config.dbPath}.instance.lock`);
const lockAcquire = instanceLock.acquire();
if (lockAcquire.acquired) {
  const recovery = recoverInterruptedState({ db, repos, bus, instanceLock });
  if (recovery.recoveredTasks.length > 0 || recovery.resolvedApprovals.length > 0) {
    console.log(
      `[l2y-server] recovered ${recovery.recoveredTasks.length} interrupted task(s) and ${recovery.resolvedApprovals.length} pending approval(s)`,
    );
  }
} else {
  console.warn(
    `[l2y-server] skipped startup recovery: database lock is held by active PID ${lockAcquire.activePid ?? 'unknown'}`,
  );
}
const approvals = new ApprovalGate(repos.approvals, bus);
const artifacts = new ArtifactStore(config, repos.artifacts, bus);
const siwc = new SiwcAuthManager({
  store: new SiwcCredentialStore({ directory: config.dataDir }),
  available: isLoopbackHost(config.host),
  agentNameHint: 'l2y',
});
await siwc.init();
const siwcUsage = new SiwcUsageService(siwc);
const siwcModels = new SiwcModelsService(siwc, {
  cacheFilePath: path.join(config.dataDir, 'siwc-models-cache.json'),
});

const mcpManager = new McpManager();
const profileMemory = new ProfileMemoryService({
  dataDir: config.dataDir,
  settings: repos.settings,
});

const utilityAi = new UtilityAiService({
  settings: repos.settings,
  siwc,
  siwcModels,
});
const safetyGuard = new SafetyGuardService({
  settings: repos.settings,
  siwc,
});
const acpSessionPool: AcpSessionPool = new AcpSessionPool({
  hasAliveSubagents: (sessionId) => teamworkMonitor.hasAliveSubagents(sessionId),
  onStatusChange: (roomId, sessionId) => teamworkMonitor.notifyActivity(roomId, sessionId),
});
const teamworkMonitor = new AgyTeamworkMonitor({
  repos,
  bus,
  getKeepAliveStatus: (roomId) => acpSessionPool.resolveRoomStatus(roomId),
});
const onBackgroundApproval = createBackgroundApprovalHandler({
  repos,
  approvals,
  bus,
  safetyGuard,
  utilityAi,
});
const agyUsageService = new AgyUsageService();
const agyQuotaGuard = new AgyQuotaGuard({
  usageService: agyUsageService,
  settings: repos.settings,
});
const agyAdapter = new AgyAcpAdapter({
  mode: process.env.L2Y_AGY_MODE,
  sandbox: process.env.L2Y_AGY_SANDBOX === '1',
  settings: repos.settings,
  acpMessages: repos.acpMessages,
  usageService: agyUsageService,
  sessionPool: acpSessionPool,
  onBackgroundApproval,
  onSessionBound: (roomId, sessionId) => teamworkMonitor.notifyActivity(roomId, sessionId),
  onSessionTitleUpdated: (roomId, title, context) => {
    applyAgySessionTitleUpdate({
      rooms: repos.rooms,
      roomId,
      rawTitle: title,
      taskPrompt: context?.taskPrompt,
      onRoomUpdated: (updatedRoom) => {
        bus.emit(roomId, { type: 'room_updated', room: updatedRoom });
      },
    });
  },
  resolveSubagent: (rootSessionId, subagentConversationId) =>
    teamworkMonitor.resolveSubagent(rootSessionId, subagentConversationId),
  onSubagentActivity: (rootSessionId) => {
    const rooms = repos.rooms.list();
    for (const room of rooms) {
      if (teamworkMonitor.resolveRootSessionId(room.id) === rootSessionId) {
        teamworkMonitor.notifyActivity(room.id, rootSessionId);
        break;
      }
    }
  },
});
const contextAnalysis = new ContextAnalysisService({
  repos,
  mcpManager,
  dataDir: config.dataDir,
  profileMemory,
  siwc,
  agyAdapter,
});
const codexAdapter = new CodexAdapter({
  settings: repos.settings,
  sandboxMode: resolveCodexSandboxMode(process.env.L2Y_CODEX_SANDBOX),
});
const adapters = new AdapterRegistry();
adapters.register(
  new PersonalAgentAdapter({
    settings: repos.settings,
    memories: repos.memories,
    profileMemory,
    skills: repos.skills,
    plugins: repos.plugins,
    mcpServers: repos.mcpServers,
    mcpManager,
    artifactsRepo: repos.artifacts,
    dataDir: config.dataDir,
    siwc,
    onContextSnapshot: (roomId, snapshot) => contextAnalysis.recordPersonalSnapshot(roomId, snapshot),
  }),
);
adapters.register(codexAdapter);
adapters.register(agyAdapter);

const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host === '::' ? '::1' : config.host;
const callbackUrl = `http://${host.includes(':') ? '[' + host + ']' : host}:${config.port}/internal/hooks/codex`;
const terminalManager = new TerminalManager({
  available: isLoopbackHost(config.host),
});
const pluginPanelStreams = new PluginPanelStreamRegistry();
const headlessAgent = new HeadlessAgentService({
  personas: repos.personas,
  settings: repos.settings,
  memories: repos.memories,
  profileMemory,
  skills: repos.skills,
  plugins: repos.plugins,
  mcpServers: repos.mcpServers,
  mcpManager,
  siwc,
  dataDir: config.dataDir,
});
const pluginRuntimeManager = new PluginRuntimeManager({
  plugins: repos.plugins,
  headlessAgent,
});
const pluginIngress = new PluginIngressServer({
  settings: repos.settings,
  runtimeManager: pluginRuntimeManager,
  mainHost: config.host,
  mainPort: config.port,
  envHost: config.pluginIngressHost,
  envPort: config.pluginIngressPort,
});
const pluginService = new PluginService({
  plugins: repos.plugins,
  skills: repos.skills,
  mcpServers: repos.mcpServers,
  mcpManager,
  rooms: repos.rooms,
  streamRegistry: pluginPanelStreams,
  runtimeManager: pluginRuntimeManager,
  dataDir: config.dataDir,
});
const hub = new RoomHub(
  repos,
  bus,
  approvals,
  artifacts,
  adapters,
  callbackUrl,
  undefined,
  utilityAi,
  safetyGuard,
  config.dataDir,
  agyQuotaGuard,
);
const shareService = new ShareService(repos, bus, hub, artifacts);

const app = new Hono<{ Bindings: HttpBindings }>();
const handleUpgrade = (
  req: import('node:http').IncomingMessage,
  socket: import('node:stream').Duplex,
  head: Buffer,
) =>
  terminalManager.handleUpgrade(req, socket, head)
  || pluginRuntimeManager.handleUpgrade(req, socket, head);
const remoteAccess = new RemoteAccessServer({
  settings: repos.settings,
  mainHost: config.host,
  mainPort: config.port,
  webPort: config.webPort ?? 5173,
  available: isLoopbackHost(config.host),
  fetch: app.fetch,
  onUpgrade: handleUpgrade,
});
setTrustedOriginsProvider(() => remoteAccess.getEffectiveTrustedOrigins());
const supervised = process.connected && process.argv.includes('--supervised');
let activeWrites = 0;
const restart = new ServerRestart(config.host, supervised, () =>
  activeWrites > 0 || hub.hasActiveTasks() || repos.tasks.listNonTerminal().length > 0
  || repos.approvals.listPending().length > 0,
);

app.use('*', createShareBoundaryMiddleware(repos.settings));

app.use('*', localCors);

app.onError((err, c) => {
  if (err instanceof ZodError) {
    return c.json(
      {
        error: 'Validation failed',
        issues: err.issues,
      },
      400,
    );
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  return c.json({ error: message }, 500);
});

app.get('/api/health', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({
    ok: true,
    name: 'l2y-server',
    instanceId: restart.instanceId,
    dataDir: config.dataDir,
    timestamp: Date.now(),
  });
});

app.post('/api/server/restart', (c) => {
  const rejection = restart.request(c.req.raw.headers);
  if (rejection) return c.json({ error: rejection.error }, rejection.status);

  const { outgoing } = c.env;
  outgoing.once('finish', () => shutdown('web restart', RESTART_EXIT_CODE));
  outgoing.once('close', () => {
    if (!outgoing.writableFinished) restart.pending = false;
  });
  return c.json({ restarting: true }, 202);
});

app.use('/api/*', async (c, next) => {
  if (restart.pending) return c.json({ error: '后端正在重启，请稍后重试。' }, 503);
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return next();
  activeWrites++;
  try {
    await next();
  } finally {
    activeWrites--;
  }
});

app.route('/api/settings', createSettingsRoutes(repos.settings, utilityAi, remoteAccess));
app.route('/api/personas', createPersonaRoutes(repos.personas, repos.settings));
app.route(
  '/api/memories',
  createMemoryRoutes(repos.memories, {
    profileMemory,
    allowLocalFilesystem: isLoopbackHost(config.host),
  }),
);
app.route(
  '/api/skills',
  createSkillRoutes(repos.skills, {
    dataDir: config.dataDir,
    allowLocalFilesystem: isLoopbackHost(config.host),
    plugins: repos.plugins,
  }),
);
app.route(
  '/api/plugins',
  createPluginRoutes(pluginService, {
    allowLocalFilesystem: isLoopbackHost(config.host),
    rooms: repos.rooms,
    tasks: repos.tasks,
    bus,
    streamRegistry: pluginPanelStreams,
    runtimeManager: pluginRuntimeManager,
    pluginIngress,
  }),
);
app.route(
  '/api/mcp',
  createMcpRoutes(repos.mcpServers, mcpManager, {
    plugins: repos.plugins,
    skills: repos.skills,
    dataDir: config.dataDir,
  }),
);
app.route('/api/workspaces', createWorkspaceRoutes(repos, bus));
app.route('/api/context', createContextRoutes(contextAnalysis));
app.route('/api/stats', createStatsRoutes(contextAnalysis));
app.route('/s', createPublicShareRoutes(shareService));
app.route('/api/rooms', createRoomShareRoutes(repos, bus, shareService));
app.route(
  '/api/rooms',
  createTeamworkRoutes({
    repos,
    monitor: teamworkMonitor,
    agyAdapter,
    allowLocalFilesystem: isLoopbackHost(config.host),
  }),
);
app.route(
  '/api/rooms',
  createRoomRoutes(repos, bus, hub, artifacts, contextAnalysis, {
    teamworkMonitor,
    onRoomSessionReset: (roomId) => agyAdapter.closeRoomSession(roomId),
  }),
);
app.route('/api/approvals', createApprovalRoutes(repos.approvals, approvals));
app.route(
  '/api/artifacts',
  createArtifactRoutes(repos.artifacts, artifacts, {
    rooms: repos.rooms,
    allowLocalFilesystem: isLoopbackHost(config.host),
  }),
);
app.route(
  '/api/agents',
  createAgentRoutes(
    adapters,
    agyAdapter,
    repos.settings,
    siwc,
    siwcModels,
    codexAdapter,
    { repos, dataDir: config.dataDir },
  ),
);
app.route('/api/siwc', createSiwcRoutes(siwc, siwcUsage, siwcModels));
app.route('/api/fs', createFsRoutes({ available: isLoopbackHost(config.host) }));
app.route(
  '/api/workbench',
  createWorkbenchRoutes({
    available: isLoopbackHost(config.host),
    terminals: terminalManager,
  }),
);
app.route('/internal/hooks', createHookRoutes(hub));

const server = serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    console.log(`[l2y-server] listening on http://${info.address}:${info.port}`);
    void pluginRuntimeManager.startEnabledOnBoot();
    void pluginIngress.startIfEnabled();
    void remoteAccess.startIfEnabled();
  },
);

server.on('upgrade', (req, socket, head) => {
  if (!handleUpgrade(req, socket, head)) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  }
});

let shuttingDown = false;
function shutdown(signal: string, exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[l2y-server] received ${signal}, shutting down...`);
  const finish = () => {
    db.close();
    process.exit(exitCode);
  };
  setTimeout(finish, 3000).unref();
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // Open room event streams would otherwise keep server.close() waiting indefinitely.
  if (server instanceof Server) setTimeout(() => server.closeAllConnections(), 250).unref();
  terminalManager.closeAll();
  teamworkMonitor.closeAll();
  void Promise.allSettled([
    closed,
    agyAdapter.closeAll(),
    remoteAccess.stop(),
    pluginIngress.stop(),
    pluginRuntimeManager.stopAll(),
    mcpManager.closeAll(),
    siwc.close(),
  ]).then(finish);
}

process.once('exit', () => instanceLock.release());
if (supervised) process.once('disconnect', () => shutdown('launcher disconnected'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
