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
import { createSkillRoutes } from '../routes/skills.js';
import {
  extractSlashSkillInvocation,
  parseSkillMarkdown,
  resolveAvailableSkills,
  scanSkillDirectory,
} from './loader.js';

function createTestDb(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-skills-test-'));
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
  return { dir, repos: createRepositories(db) };
}

test('parseSkillMarkdown extracts frontmatter, tags, description and body cleanly', () => {
  const md = `---
name: Code Review Pro
slug: code-review
description: Strict review checklist
tags: [review, security]
---

# Code Review

1. Check edge cases.
2. Check tests.
`;
  const parsed = parseSkillMarkdown(md);
  assert.equal(parsed.slug, 'code-review');
  assert.equal(parsed.name, 'Code Review Pro');
  assert.equal(parsed.description, 'Strict review checklist');
  assert.deepEqual(parsed.tags, ['review', 'security']);
  assert.match(parsed.content, /^# Code Review/);
});

test('discover & precedence: workspace DB > workspace FS > global DB > global FS with symlink boundary check', (t) => {
  const { dir, repos } = createTestDb(t);
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-skills-ws-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-skills-outside-'));
  t.after(() => {
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  // Global FS skill
  const globalFsDir = path.join(dir, 'skills', 'shared-skill');
  fs.mkdirSync(globalFsDir, { recursive: true });
  fs.writeFileSync(
    path.join(globalFsDir, 'SKILL.md'),
    '---\nslug: shared-skill\nname: Global FS\ndescription: from global fs\n---\nGlobal FS body',
  );

  // Workspace FS skill overriding global FS
  const wsFsDir = path.join(wsDir, '.agents', 'skills', 'shared-skill');
  fs.mkdirSync(wsFsDir, { recursive: true });
  fs.writeFileSync(
    path.join(wsFsDir, 'SKILL.md'),
    '---\nslug: shared-skill\nname: Workspace FS\ndescription: from ws fs\n---\nWS FS body',
  );

  // Symlink escaping workspace boundary must be ignored
  const outsideSkill = path.join(outsideDir, 'evil', 'SKILL.md');
  fs.mkdirSync(path.dirname(outsideSkill), { recursive: true });
  fs.writeFileSync(outsideSkill, '# Evil\nSecret');
  fs.symlinkSync(path.dirname(outsideSkill), path.join(wsDir, '.agents', 'skills', 'evil-link'), 'dir');

  let resolved = resolveAvailableSkills({ repo: repos.skills, dataDir: dir, workspacePath: wsDir });
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].name, 'Workspace FS');
  assert.equal(resolved[0].source, 'filesystem');

  // Workspace DB overrides workspace FS
  repos.skills.create({
    slug: 'shared-skill',
    name: 'Workspace DB',
    description: 'from ws db',
    content: 'WS DB body',
    scope: 'workspace',
    workspacePath: wsDir,
  });

  resolved = resolveAvailableSkills({ repo: repos.skills, dataDir: dir, workspacePath: wsDir });
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].name, 'Workspace DB');
  assert.equal(resolved[0].source, 'db');

  // Allowlist filters properly
  const filtered = resolveAvailableSkills({
    repo: repos.skills,
    dataDir: dir,
    workspacePath: wsDir,
    allowlist: ['non-existent'],
  });
  assert.equal(filtered.length, 0);
});

test('PersonalAgentAdapter mounts use_skill only when skills exist, executes use_skill, and activates /slug prompts', async (t) => {
  const { dir, repos } = createTestDb(t);
  const { ctx, events } = fixture(t, 'personal');
  const persona: Persona = {
    id: 'p1',
    name: 'Tester',
    systemPrompt: 'Base system prompt.',
    provider: 'openai',
    model: 'test-model',
    enabledTools: ['use_skill'],
    createdAt: 1,
    updatedAt: 1,
  };
  ctx.persona = persona;

  // No skills yet -> use_skill must NOT be mounted
  let mountedTools: string[] = [];
  const adapter = new PersonalAgentAdapter({
    skills: repos.skills,
    dataDir: dir,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      mountedTools = Object.keys(opts.tools ?? {});
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'm', text: 'ok' };
        })(),
      };
    },
  });
  await adapter.run(ctx);
  assert.deepEqual(mountedTools, []);

  // Create a skill -> mounted and callable via use_skill
  repos.skills.create({
    slug: 'commit-msg',
    name: 'Commit Guide',
    description: 'Generate conventional commits',
    content: 'Use feat:/fix: prefixes strictly.',
    scope: 'global',
  });

  const finish = (unified: 'tool-calls' | 'stop') => ({
    type: 'finish' as const,
    finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  });
  const model = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolName: 'use_skill',
            toolCallId: 'sk-1',
            input: JSON.stringify({ name: 'commit-msg' }),
          },
          finish('tool-calls'),
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'm' },
          { type: 'text-delta', id: 'm', delta: 'done' },
          { type: 'text-end', id: 'm' },
          finish('stop'),
        ]),
      },
    ],
  });

  events.length = 0;
  await new PersonalAgentAdapter({
    skills: repos.skills,
    dataDir: dir,
    resolveModel: () => model,
  }).run(ctx);

  const skillEnd = events.find((e) => e.type === 'tool_end');
  assert.equal(skillEnd?.isError, false);
  assert.match(skillEnd!.outputSummary, /Use feat:\/fix: prefixes strictly/);
  assert.match(String(model.doStreamCalls[0].prompt[0]?.content ?? ''), /Available Skills/);

  // Leading /slug auto-activates skill instructions
  const slashMatch = extractSlashSkillInvocation('/commit-msg check staged changes', repos.skills.list());
  assert.equal(slashMatch?.skill.slug, 'commit-msg');
  assert.equal(slashMatch?.remainingPrompt, 'check staged changes');

  ctx.task.prompt = '/commit-msg check staged changes';
  let capturedInstructions = '';
  let capturedUserPrompt = '';
  await new PersonalAgentAdapter({
    skills: repos.skills,
    dataDir: dir,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      capturedInstructions = String(opts.instructions);
      capturedUserPrompt = String(opts.messages?.[0]?.content ?? '');
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'm', text: 'activated' };
        })(),
      };
    },
  }).run(ctx);
  assert.match(capturedInstructions, /Activated Skill Instructions/);
  assert.match(capturedInstructions, /Use feat:\/fix: prefixes strictly/);
  assert.match(capturedUserPrompt, /check staged changes/);
});

test('Skill REST routes handle CRUD, markdown import, and local scan', async (t) => {
  const { dir, repos } = createTestDb(t);
  const scanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-scan-'));
  t.after(() => fs.rmSync(scanRoot, { recursive: true, force: true }));
  const sampleDir = path.join(scanRoot, 'alpha');
  fs.mkdirSync(sampleDir, { recursive: true });
  fs.writeFileSync(
    path.join(sampleDir, 'SKILL.md'),
    '---\nname: Alpha Skill\ndescription: Scanned desc\n---\nAlpha body',
  );

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ZodError) return c.json({ error: 'Validation failed' }, 400);
    return c.json({ error: err instanceof Error ? err.message : 'err' }, 500);
  });
  app.route('/api/skills', createSkillRoutes(repos.skills, { dataDir: dir, allowLocalFilesystem: true }));

  const scanRes = await app.request(`/api/skills/scan?dir=${encodeURIComponent(scanRoot)}`);
  assert.equal(scanRes.status, 200);
  const scanJson = (await scanRes.json()) as { skills: ReturnType<typeof scanSkillDirectory> };
  assert.equal(scanJson.skills.length, 1);
  assert.equal(scanJson.skills[0].slug, 'alpha-skill');

  const importRes = await app.request('/api/skills/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filePath: sampleDir, scope: 'global' }),
  });
  assert.equal(importRes.status, 201);
  const imported = (await importRes.json()) as { skill: { id: string; slug: string } };
  assert.equal(imported.skill.slug, 'alpha-skill');

  const listRes = await app.request('/api/skills');
  const listJson = (await listRes.json()) as { skills: Array<{ id: string }> };
  assert.equal(listJson.skills.length, 1);

  const delRes = await app.request(`/api/skills/${imported.skill.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
});
