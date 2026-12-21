import {
  PERSONAL_BUILTIN_COMMAND_SLUGS,
  type AgentKind,
  type AgentSlashCommand,
  type Skill,
  type SlashCommandCategory,
} from '@l2y/shared';

export type ComposerAutocompleteContext =
  | { kind: 'command'; agent: AgentKind; trigger: '/' | '$'; query: string; prefix: string }
  | { kind: 'agent'; query: string }
  | null;

const CATEGORY_PRIORITY: Record<SlashCommandCategory, number> = {
  builtin: 0,
  workflow: 1,
  prompt: 2,
  skill: 3,
};

export const PERSONAL_BUILTIN_COMMANDS: readonly AgentSlashCommand[] = [
  {
    name: PERSONAL_BUILTIN_COMMAND_SLUGS[0],
    description: 'Ask a side question without interrupting the current task',
    category: 'builtin',
    trigger: '/',
    insertText: `/${PERSONAL_BUILTIN_COMMAND_SLUGS[0]} `,
    inputHint: '<question>',
    source: 'l2y-btw',
  },
];

export interface ParsedBtwSubmission {
  isBtw: true;
  agent: AgentKind;
  question: string;
}

export function parseBtwSubmission(
  content: string,
  activeAgent: AgentKind,
  bound: boolean,
): ParsedBtwSubmission | null {
  const trimmed = content.trim();
  if (!trimmed) return null;

  const mentionMatch = /^@(agy|codex|personal)(?:\s+|[：:]\s*|[,，]\s*)\/btw(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (mentionMatch) {
    const mentioned = mentionMatch[1].toLowerCase() as AgentKind;
    if (!bound && mentioned !== 'personal') return null;
    return {
      isBtw: true,
      agent: mentioned,
      question: (mentionMatch[2] ?? '').trim(),
    };
  }

  const directMatch = /^\/btw(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (directMatch) {
    return {
      isBtw: true,
      agent: bound ? activeAgent : 'personal',
      question: (directMatch[1] ?? '').trim(),
    };
  }

  return null;
}

export function parseComposerAutocomplete(
  content: string,
  activeAgent: AgentKind,
  bound: boolean,
): ComposerAutocompleteContext {
  const mentionCommand = /^@(agy|codex|personal)\s+([/$])([a-z0-9_.:-]*)$/i.exec(content);
  if (mentionCommand) {
    const targetAgent = mentionCommand[1].toLowerCase() as AgentKind;
    const trigger = mentionCommand[2] as '/' | '$';
    if (!bound && targetAgent !== 'personal') return null;
    if (trigger === '$' && targetAgent !== 'codex') return null;
    return {
      kind: 'command',
      agent: targetAgent,
      trigger,
      query: mentionCommand[3] ?? '',
      prefix: `@${targetAgent} `,
    };
  }

  const directCommand = /^([/$])([a-z0-9_.:-]*)$/i.exec(content);
  if (directCommand) {
    const trigger = directCommand[1] as '/' | '$';
    if (trigger === '$' && activeAgent !== 'codex') return null;
    return {
      kind: 'command',
      agent: activeAgent,
      trigger,
      query: directCommand[2] ?? '',
      prefix: '',
    };
  }

  const mention = /^@([a-z0-9_-]*)$/i.exec(content);
  if (mention) {
    return {
      kind: 'agent',
      query: mention[1] ?? '',
    };
  }

  return null;
}

export function skillToSlashCommand(skill: Skill): AgentSlashCommand {
  const subtitle = skill.name && skill.name.toLowerCase() !== skill.slug.toLowerCase()
    ? (skill.description ? `${skill.name} · ${skill.description}` : skill.name)
    : (skill.description || skill.name);
  return {
    name: skill.slug,
    description: subtitle,
    category: 'skill',
    trigger: '/',
    insertText: `/${skill.slug} `,
    source: skill.source === 'plugin'
      ? (skill.pluginId ? `plugin:${skill.pluginId}` : 'plugin')
      : skill.source,
  };
}

export function formatCommandDisplay(cmd: AgentSlashCommand): string {
  return `${cmd.trigger}${cmd.name}`;
}

export function formatCommandInsert(cmd: AgentSlashCommand): string {
  return cmd.insertText ?? `${cmd.trigger}${cmd.name} `;
}

function matchRank(cmd: AgentSlashCommand, q: string): number {
  const name = cmd.name.toLowerCase();
  if (name === q) return 0;
  if (name.startsWith(q)) return 1;
  const segments = name.split(/[:_-]+/);
  if (segments.some((seg) => seg.startsWith(q))) return 2;
  if (name.includes(q)) return 3;
  if (cmd.description.toLowerCase().includes(q)) return 4;
  return 99;
}

export function filterAndRankSlashCommands(
  commands: readonly AgentSlashCommand[],
  query: string,
  trigger: '/' | '$',
): AgentSlashCommand[] {
  const q = query.trim().toLowerCase();

  if (!q) {
    const visible = commands.filter((cmd) =>
      trigger === '$' ? cmd.trigger === '$' : cmd.category !== 'skill',
    );
    return visible.sort((a, b) => {
      const catDiff = CATEGORY_PRIORITY[a.category] - CATEGORY_PRIORITY[b.category];
      if (catDiff !== 0) return catDiff;
      return a.name.localeCompare(b.name);
    });
  }

  const ranked: Array<{ cmd: AgentSlashCommand; rank: number }> = [];
  for (const cmd of commands) {
    if (trigger === '$' && cmd.trigger !== '$') continue;
    const rank = matchRank(cmd, q);
    if (rank < 99) {
      ranked.push({ cmd, rank });
    }
  }

  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const catDiff = CATEGORY_PRIORITY[a.cmd.category] - CATEGORY_PRIORITY[b.cmd.category];
    if (catDiff !== 0) return catDiff;
    return a.cmd.name.localeCompare(b.cmd.name);
  });

  return ranked.map((entry) => entry.cmd);
}

export function detectActiveSlashInvocation(
  content: string,
  activeAgent: AgentKind,
  bound: boolean,
  commandsByAgent: Record<AgentKind, readonly AgentSlashCommand[]>,
): { agent: AgentKind; command: AgentSlashCommand } | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;

  let targetAgent = activeAgent;
  let body = trimmed;

  const mentionMatch = /^@(agy|codex|personal)(?:\s+|[：:]\s*|[,，]\s*)([\s\S]+)$/i.exec(trimmed);
  if (mentionMatch) {
    const mentioned = mentionMatch[1].toLowerCase() as AgentKind;
    if (bound || mentioned === 'personal') {
      targetAgent = mentioned;
      body = mentionMatch[2].trim();
    }
  }

  const cmdMatch = /^([/$])([a-z0-9][a-z0-9_.:-]*)(?:\s|$)/i.exec(body);
  if (!cmdMatch) return undefined;

  const trigger = cmdMatch[1] as '/' | '$';
  if (trigger === '$' && targetAgent !== 'codex') return undefined;

  const nameLower = cmdMatch[2].toLowerCase();
  const candidates = commandsByAgent[targetAgent] ?? [];
  const exactTriggerMatch = candidates.find(
    (cmd) => cmd.trigger === trigger && cmd.name.toLowerCase() === nameLower,
  );
  if (exactTriggerMatch) {
    return { agent: targetAgent, command: exactTriggerMatch };
  }
  if (trigger === '/' && targetAgent === 'codex') {
    const skillMatch = candidates.find((cmd) => cmd.name.toLowerCase() === nameLower);
    if (skillMatch) {
      return { agent: targetAgent, command: skillMatch };
    }
  }
  return undefined;
}
