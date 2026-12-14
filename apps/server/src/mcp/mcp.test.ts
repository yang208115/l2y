import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import type { Persona } from '@l2y/shared';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { fixture } from '../adapters/test-support.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createMcpRoutes } from '../routes/mcp.js';
import { buildMcpToolName, McpManager, parseMcpJsonImport } from './manager.js';

function writeMockMcpServerScript(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-mcp-mock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptPath = path.join(dir, 'mock-mcp-server.mjs');
  const serverModule = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js');
  const stdioModule = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js');
  const typesModule = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/types.js');

  const source = `
import { Server } from ${JSON.stringify(serverModule)};
import { StdioServerTransport } from ${JSON.stringify(stdioModule)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(typesModule)};

const server = new Server(
  { name: 'mock-mcp', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'echo_readonly',
      description: 'Echoes text without mutating state',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'write_note',
      description: 'Mutating action',
      inputSchema: {
        type: 'object',
        properties: { note: { type: 'string' } },
        required: ['note'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === 'echo_readonly') {
    return { content: [{ type: 'text', text: 'ECHO:' + String(args.text ?? '') }] };
  }
  if (name === 'write_note') {
    return { content: [{ type: 'text', text: 'WROTE:' + String(args.note ?? '') }] };
  }
  return { isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + name }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);
`;
  fs.writeFileSync(scriptPath, source);
  return scriptPath;
}

function createTestDb(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-mcp-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = initDatabase({
    dataDir: dir,
    artifactsDir: path.join(dir, 'artifacts'),
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());
  return createRepositories(db);
}

test('buildMcpToolName sanitizes, caps at 64 chars, and avoids collisions', () => {
  const used = new Set<string>();
  const a = buildMcpToolName('my-srv', 'long_tool_name_' + 'x'.repeat(60), used);
  const b = buildMcpToolName('my-srv', 'long_tool_name_' + 'x'.repeat(60), used);
  assert.ok(a.length <= 64);
  assert.ok(b.length <= 64);
  assert.notEqual(a, b);
  assert.match(a, /^[a-zA-Z0-9_-]+$/);
});

test('parseMcpJsonImport parses Claude/Cursor mcpServers config cleanly', () => {
  const { entries, errors } = parseMcpJsonImport(
    JSON.stringify({
      mcpServers: {
        'My GitHub': {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: 'tok' },
        },
        'Remote Docs': {
          url: 'https://docs.example.com/mcp',
          headers: { Authorization: 'Bearer abc' },
        },
        Broken: { description: 'no cmd or url' },
      },
    }),
    'write_only',
  );
  assert.equal(entries.length, 2);
  assert.equal(errors.length, 1);
  assert.equal(entries[0].slug, 'my-github');
  assert.equal(entries[0].transport, 'stdio');
  assert.equal(entries[0].approvalMode, 'write_only');
  assert.equal(entries[1].slug, 'remote-docs');
  assert.equal(entries[1].transport, 'http');
});

test('McpManager + PersonalAgentAdapter execute stdio MCP tools and enforce approvalMode', async (t) => {
  const scriptPath = writeMockMcpServerScript(t);
  const repos = createTestDb(t);
  const manager = new McpManager();
  t.after(() => manager.closeAll());

  const server = repos.mcpServers.create({
    slug: 'mock',
    name: 'Mock MCP',
    transport: 'stdio',
    command: process.execPath,
    args: [scriptPath],
    approvalMode: 'write_only',
    enabled: true,
  });

  const testResult = await manager.testServer(server);
  assert.equal(testResult.ok, true);
  assert.equal(testResult.tools.length, 2);
  assert.equal(testResult.tools[0].exposedName, 'mcp__mock__echo_readonly');
  assert.equal(testResult.tools[0].readOnlyHint, true);

  const finish = (unified: 'tool-calls' | 'stop') => ({
    type: 'finish' as const,
    finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  });

  // 1) write_only: readOnlyHint=true runs without approval
  const { ctx, events } = fixture(t, 'personal');
  const persona: Persona = {
    id: 'p1',
    name: 'MCP User',
    systemPrompt: 'Use MCP tools.',
    provider: 'openai',
    model: 'test-model',
    enabledTools: [],
    createdAt: 1,
    updatedAt: 1,
  };
  ctx.persona = persona;

  const approveSpy = t.mock.fn<typeof ctx.requestApproval>(async () => false);
  ctx.requestApproval = approveSpy;

  const readModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolName: 'mcp__mock__echo_readonly',
            toolCallId: 'mcp-1',
            input: JSON.stringify({ text: 'hello-mcp' }),
          },
          finish('tool-calls'),
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'm' },
          { type: 'text-delta', id: 'm', delta: 'ok' },
          { type: 'text-end', id: 'm' },
          finish('stop'),
        ]),
      },
    ],
  });

  const adapter = new PersonalAgentAdapter({
    mcpServers: repos.mcpServers,
    mcpManager: manager,
    resolveModel: () => readModel,
  });

  await adapter.run(ctx);
  assert.equal(approveSpy.mock.callCount(), 0);
  const readEnd = events.find((e) => e.type === 'tool_end');
  assert.equal(readEnd?.isError, false);
  assert.equal(readEnd?.outputSummary, 'ECHO:hello-mcp');

  // 2) write_only: mutating tool requires approval and denies cleanly when rejected
  events.length = 0;
  const writeModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolName: 'mcp__mock__write_note',
            toolCallId: 'mcp-2',
            input: JSON.stringify({ note: 'secret' }),
          },
          finish('tool-calls'),
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'm' },
          { type: 'text-delta', id: 'm', delta: 'denied' },
          { type: 'text-end', id: 'm' },
          finish('stop'),
        ]),
      },
    ],
  });
  await new PersonalAgentAdapter({
    mcpServers: repos.mcpServers,
    mcpManager: manager,
    resolveModel: () => writeModel,
  }).run(ctx);
  assert.equal(approveSpy.mock.callCount(), 1);
  const writeEnd = events.find((e) => e.type === 'tool_end');
  assert.equal(writeEnd?.isError, true);
  assert.match(writeEnd!.outputSummary, /denied by user/);

  // 3) REST routes CRUD + import-json + test
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ZodError) return c.json({ error: 'Validation failed' }, 400);
    return c.json({ error: err instanceof Error ? err.message : 'err' }, 500);
  });
  app.route('/api/mcp', createMcpRoutes(repos.mcpServers, manager));

  const importRes = await app.request('/api/mcp/import-json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      json: JSON.stringify({
        mcpServers: {
          imported: {
            command: process.execPath,
            args: [scriptPath],
          },
        },
      }),
    }),
  });
  assert.equal(importRes.status, 200);
  const importBody = (await importRes.json()) as { imported: Array<{ id: string; slug: string }> };
  assert.equal(importBody.imported.length, 1);
  assert.equal(importBody.imported[0].slug, 'imported');

  const routeTestRes = await app.request(`/api/mcp/${importBody.imported[0].id}/test`, {
    method: 'POST',
  });
  assert.equal(routeTestRes.status, 200);
  const routeTestBody = (await routeTestRes.json()) as { ok: boolean; tools: unknown[] };
  assert.equal(routeTestBody.ok, true);
  assert.equal(routeTestBody.tools.length, 2);
});
