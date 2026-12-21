import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentKind, AgentSlashCommand, Skill } from '@l2y/shared';
import {
  detectActiveSlashInvocation,
  filterAndRankSlashCommands,
  parseBtwSubmission,
  parseComposerAutocomplete,
  PERSONAL_BUILTIN_COMMANDS,
  skillToSlashCommand,
} from '../src/slashCommands.ts';

test('parseComposerAutocomplete detects /, $, and @agent /cmd contexts accurately', () => {
  assert.deepEqual(parseComposerAutocomplete('/', 'agy', true), {
    kind: 'command',
    agent: 'agy',
    trigger: '/',
    query: '',
    prefix: '',
  });
  assert.deepEqual(parseComposerAutocomplete('/pl', 'agy', true), {
    kind: 'command',
    agent: 'agy',
    trigger: '/',
    query: 'pl',
    prefix: '',
  });
  assert.deepEqual(parseComposerAutocomplete('$front', 'codex', true), {
    kind: 'command',
    agent: 'codex',
    trigger: '$',
    query: 'front',
    prefix: '',
  });
  // $ is Codex-only
  assert.equal(parseComposerAutocomplete('$front', 'agy', true), null);
  assert.equal(parseComposerAutocomplete('$front', 'personal', true), null);

  // @agent /cmd inline switching
  assert.deepEqual(parseComposerAutocomplete('@codex /rev', 'personal', true), {
    kind: 'command',
    agent: 'codex',
    trigger: '/',
    query: 'rev',
    prefix: '@codex ',
  });
  assert.deepEqual(parseComposerAutocomplete('@codex $plan:p', 'personal', true), {
    kind: 'command',
    agent: 'codex',
    trigger: '$',
    query: 'plan:p',
    prefix: '@codex ',
  });
  assert.deepEqual(parseComposerAutocomplete('@agy /prompts:test', 'personal', true), {
    kind: 'command',
    agent: 'agy',
    trigger: '/',
    query: 'prompts:test',
    prefix: '@agy ',
  });
  // Unbound workspace rejects @agy/@codex command completion
  assert.equal(parseComposerAutocomplete('@codex /rev', 'personal', false), null);
  assert.deepEqual(parseComposerAutocomplete('@personal /sk', 'personal', false), {
    kind: 'command',
    agent: 'personal',
    trigger: '/',
    query: 'sk',
    prefix: '@personal ',
  });

  // Plain @ mention and space-terminated commands
  assert.deepEqual(parseComposerAutocomplete('@ag', 'personal', true), {
    kind: 'agent',
    query: 'ag',
  });
  assert.equal(parseComposerAutocomplete('/plan hello', 'agy', true), null);
});

test('filterAndRankSlashCommands ranks exact > prefix > segment > substring > description without capping', () => {
  const commands: AgentSlashCommand[] = [
    { name: 'z-plan-helper', description: 'Helper', category: 'skill', trigger: '/' },
    { name: 'plan', description: 'Built-in plan', category: 'builtin', trigger: '/' },
    { name: 'plan-review', description: 'Review plan', category: 'skill', trigger: '/' },
    { name: 'my-plan', description: 'Segment plan', category: 'skill', trigger: '/' },
    { name: 'other', description: 'Helps you plan tasks', category: 'prompt', trigger: '/' },
    ...Array.from({ length: 20 }, (_, i) => ({
      name: `extra-${String(i).padStart(2, '0')}`,
      description: 'Extra item',
      category: 'skill' as const,
      trigger: '/' as const,
    })),
  ];

  assert.deepEqual(
    filterAndRankSlashCommands(commands, '', '/').map((c) => c.name),
    ['plan', 'other'],
  );
  assert.equal(filterAndRankSlashCommands(commands, 'extra', '/').length, 20);

  const ranked = filterAndRankSlashCommands(commands, 'plan', '/');
  assert.deepEqual(
    ranked.map((c) => c.name),
    ['plan', 'plan-review', 'my-plan', 'z-plan-helper', 'other'],
  );

  const mixedTrigger: AgentSlashCommand[] = [
    { name: 'status', description: 'Status', category: 'builtin', trigger: '/' },
    { name: 'frontend-design', description: 'Design', category: 'skill', trigger: '$' },
  ];
  assert.deepEqual(
    filterAndRankSlashCommands(mixedTrigger, '', '$').map((c) => c.name),
    ['frontend-design'],
  );
  assert.deepEqual(
    filterAndRankSlashCommands(mixedTrigger, '', '/').map((c) => c.name),
    ['status'],
  );
  assert.deepEqual(
    filterAndRankSlashCommands(mixedTrigger, 'front', '/').map((c) => c.name),
    ['frontend-design'],
  );
});

test('detectActiveSlashInvocation and skillToSlashCommand resolve target agent and command badge', () => {
  const personalSkill: Skill = {
    id: 's1',
    slug: 'commit-msg',
    name: 'Commit Message',
    description: 'Draft git commit message',
    content: 'Write a message',
    scope: 'global',
    workspacePath: '',
    tags: [],
    enabled: true,
    source: 'db',
    createdAt: 1,
    updatedAt: 1,
  };
  const byAgent: Record<AgentKind, AgentSlashCommand[]> = {
    personal: [skillToSlashCommand(personalSkill)],
    agy: [{ name: 'usage', description: 'Quota', category: 'builtin', trigger: '/', insertText: '/usage' }],
    codex: [
      { name: 'review', description: 'Code review', category: 'builtin', trigger: '/' },
      { name: 'frontend-design', description: 'UI', category: 'skill', trigger: '$' },
    ],
  };

  assert.deepEqual(filterAndRankSlashCommands(byAgent.personal, '', '/'), []);
  assert.deepEqual(filterAndRankSlashCommands(byAgent.personal, 'commit', '/'), byAgent.personal);
  assert.equal(
    detectActiveSlashInvocation('/commit-msg staged', 'personal', true, byAgent)?.command.name,
    'commit-msg',
  );
  const agyUsage = detectActiveSlashInvocation('@agy /usage', 'personal', true, byAgent);
  assert.equal(agyUsage?.agent, 'agy');
  assert.equal(agyUsage?.command.name, 'usage');

  const codexSkillDollar = detectActiveSlashInvocation('$frontend-design card', 'codex', true, byAgent);
  assert.equal(codexSkillDollar?.agent, 'codex');
  assert.equal(codexSkillDollar?.command.trigger, '$');

  // Typing /frontend-design for codex still resolves the skill badge
  const codexSkillSlash = detectActiveSlashInvocation('@codex /frontend-design card', 'personal', true, byAgent);
  assert.equal(codexSkillSlash?.agent, 'codex');
  assert.equal(codexSkillSlash?.command.name, 'frontend-design');
});

test('parseBtwSubmission and PERSONAL_BUILTIN_COMMANDS handle /btw across agents and empty-skill defaults', () => {
  assert.equal(PERSONAL_BUILTIN_COMMANDS[0]?.name, 'btw');
  assert.equal(
    filterAndRankSlashCommands([...PERSONAL_BUILTIN_COMMANDS], '', '/')[0]?.name,
    'btw',
  );

  assert.deepEqual(parseBtwSubmission('/btw what is this?', 'agy', true), {
    isBtw: true,
    agent: 'agy',
    question: 'what is this?',
  });
  assert.deepEqual(parseBtwSubmission('@codex /btw check port', 'agy', true), {
    isBtw: true,
    agent: 'codex',
    question: 'check port',
  });
  assert.deepEqual(parseBtwSubmission('@personal /btw quick note', 'codex', true), {
    isBtw: true,
    agent: 'personal',
    question: 'quick note',
  });
  assert.deepEqual(parseBtwSubmission('/btw   ', 'codex', true), {
    isBtw: true,
    agent: 'codex',
    question: '',
  });
  // Unbound workspace restricts @agy/@codex /btw and falls back direct /btw to personal
  assert.equal(parseBtwSubmission('@codex /btw test', 'personal', false), null);
  assert.deepEqual(parseBtwSubmission('/btw hi', 'agy', false), {
    isBtw: true,
    agent: 'personal',
    question: 'hi',
  });
  assert.equal(parseBtwSubmission('/plan fix bug', 'agy', true), null);
});

test('skillToSlashCommand formats plugin skills and matches /<plugin>-<skill> invocations', () => {
  const pluginSkill: Skill = {
    id: 'plugin:review:skill:check',
    slug: 'review-check',
    name: '改动检查',
    description: '检查当前改动中的行为回归和缺失测试',
    content: '只输出评审意见。',
    scope: 'workspace',
    workspacePath: '/tmp/ws-a',
    tags: ['review'],
    enabled: true,
    source: 'plugin',
    pluginId: 'review',
    pluginName: '代码评审',
    pluginVersion: '0.1.0',
    createdAt: 1,
    updatedAt: 1,
  };

  const cmd = skillToSlashCommand(pluginSkill);
  assert.equal(cmd.name, 'review-check');
  assert.equal(cmd.category, 'skill');
  assert.equal(cmd.source, 'plugin:review');
  assert.equal(cmd.insertText, '/review-check ');

  const ranked = filterAndRankSlashCommands([cmd], 'review-', '/');
  assert.deepEqual(ranked.map((c) => c.name), ['review-check']);

  const detected = detectActiveSlashInvocation('/review-check 请评审', 'personal', true, {
    personal: [...PERSONAL_BUILTIN_COMMANDS, cmd],
    agy: [],
    codex: [],
  });
  assert.equal(detected?.agent, 'personal');
  assert.equal(detected?.command.name, 'review-check');
  assert.equal(detected?.command.source, 'plugin:review');
});
