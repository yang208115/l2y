import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { AgentEvent, Artifact } from '@l2y/shared';
import type { AdapterRunContext } from './types.js';

export function fixture(t: TestContext, agent: 'agy' | 'codex' | 'personal') {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-test-'));
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    fs.rmSync(workspacePath, { recursive: true, force: true });
  });
  const artifact: Artifact = {
    id: 'diff', roomId: 'room', taskId: 'task', producer: agent, type: 'git_diff',
    title: 'changes', summary: 'one file', filePath: path.join(workspacePath, 'diff'),
    byteSize: 5, createdAt: 1,
  };
  const events: AgentEvent[] = [];
  const ctx: AdapterRunContext = {
    task: {
      id: 'task', roomId: 'room', agent, prompt: 'check this', workspacePath,
      inputArtifactIds: [], outputArtifactIds: [], startedAt: 1, round: 1, status: 'running',
    },
    inputArtifacts: [], history: [], signal: controller.signal,
    hookToken: 'test-token', callbackUrl: 'http://127.0.0.1:4567/internal/hooks/codex',
    emit: (event) => events.push(event),
    requestApproval: async () => false,
    artifacts: { readContent: () => 'patch', captureGitDiff: async () => artifact },
  };
  return { ctx, events, workspacePath, controller, artifact };
}
