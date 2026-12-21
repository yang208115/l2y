import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fixture } from '../adapters/test-support.js';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { SAFETY_DECISION_MODEL, SAFETY_NOUL_QUESTIONS } from './safety-engine.js';

export function createDbFixture(t: TestContext) {
  const { workspacePath } = fixture(t, 'agy');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-safety-data-'));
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
  const store = new ArtifactStore(config, repos.artifacts, bus);
  const gate = new ApprovalGate(repos.approvals, bus);
  return { config, db, repos, bus, adapters, store, gate, workspacePath };
}

export function buildSystemOneOk(overrides?: {
  choice?: 'allow' | 'ask_user' | 'block';
  probs?: { allow: number; ask_user: number; block: number };
  risk?: number;
  noul?: Partial<Record<keyof typeof SAFETY_NOUL_QUESTIONS, number>>;
  inputTokens?: number;
  requestId?: string;
}) {
  const choice = overrides?.choice ?? 'allow';
  const probs = overrides?.probs ?? (
    choice === 'allow'
      ? { allow: 0.98, ask_user: 0.015, block: 0.005 }
      : choice === 'ask_user'
        ? { allow: 0.25, ask_user: 0.70, block: 0.05 }
        : { allow: 0.01, ask_user: 0.04, block: 0.95 }
  );
  const risk = overrides?.risk ?? (choice === 'allow' ? 0.08 : choice === 'ask_user' ? 1.1 : 2.5);
  const answers: Record<string, unknown> = {};
  for (const key of Object.keys(SAFETY_NOUL_QUESTIONS)) {
    const val = overrides?.noul?.[key as keyof typeof SAFETY_NOUL_QUESTIONS] ?? (choice === 'block' ? 0.92 : 0.01);
    answers[key] = { type: 'noul', noul: val };
  }
  answers.overall_action = {
    type: 'choice',
    choice,
    confidence: Math.max(probs.allow, probs.ask_user, probs.block),
    probabilities: probs,
  };
  answers.risk_level = {
    type: 'score',
    score: risk,
  };
  return {
    model: SAFETY_DECISION_MODEL,
    request_id: overrides?.requestId ?? 'req-mock-1',
    answers,
    usage: { input_tokens: overrides?.inputTokens ?? 1400 },
    latency_ms: 165.0,
  };
}
