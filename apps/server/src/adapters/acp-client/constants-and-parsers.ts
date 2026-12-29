import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  AcpAutoReview,
  AgentSlashCommand,
  AgyModelOption,
  AgyThoughtLevelOption,
  AgyTierInfo,
  AskQuestionItem,
  AskQuestionPrompt,
  PlanStep,
  PlanStepStatus,
  SubagentOrigin,
} from '@l2y/shared';
import { firstString, object, type JsonObject } from '../process.js';

export const DEFAULT_ACP_PROGRESS_PROMPT =
  'During multi-step tasks, communicate brief visible progress updates alongside your tool calls: before your first substantial tool action write one concise sentence explaining what you are about to inspect or do, and after meaningful findings, status checks, or phase transitions write one or two concise sentences stating what you observed (such as key log milestones) and what comes next. When update_steps is available, keep the checklist updated during long-running commands or builds, and finish the final update_steps call before writing your final reply (not in the same turn as your final answer). Match the user\'s language, keep updates brief without narrating every trivial call, continue executing immediately after each update, and ensure your final turn contains the complete user-facing answer directly—never end a turn on a meta-note saying you are about to reply.';

export interface AcpOptions {
  mode?: string;
  sandbox?: boolean;
  model?: string;
  thoughtLevel?: string;
  systemPromptAppend?: string | false;
  commandsWaitMs?: number;
  getConfig?: () => { model?: string; thoughtLevel?: string };
  onAvailableCommands?: (commands: AgentSlashCommand[]) => void;
  onConfigOptions?: (configOptions: JsonObject[]) => void;
  onSessionInfo?: (info: { title: string }) => void;
  onTier?: (tier: AgyTierInfo) => void;
  onRawMessage?: (
    message: JsonObject,
    meta: { sessionId?: string; method?: string; sessionUpdate?: string },
  ) => void;
  resolveSubagent?: (
    rootSessionId: string,
    subagentConversationId: string,
  ) => SubagentOrigin | undefined | Promise<SubagentOrigin | undefined>;
  onSubagentActivity?: (rootSessionId: string, subagentConversationId: string) => void;
  spawn?: (command: string, args: string[], options: { cwd: string; stdio: 'pipe' }) => ChildProcessWithoutNullStreams;
}

export interface AcpProbeResult {
  defaultModel?: string;
  defaultThoughtLevel?: string;
  tier?: AgyTierInfo;
  models: AgyModelOption[];
  commands: AgentSlashCommand[];
}

const AGY_BUILTIN_COMMAND_NAMES = new Set([
  'goal',
  'compact',
  'schedule',
  'browser',
  'plan',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
  'usage',
  'help',
  'clear',
  'new',
  'review',
  'init',
  'btw',
  'artifact',
  'agents',
  'add-dir',
  'changelog',
  'model',
  'status',
  'diff',
  'mcp',
]);

const AGY_ZERO_ARG_COMMAND_NAMES = new Set([
  'usage',
  'status',
  'diff',
  'changelog',
  'clear',
  'new',
  'agents',
  'artifact',
]);

export const AGY_BTW_COMMAND: AgentSlashCommand = {
  name: 'btw',
  description: 'Ask a side question without interrupting the current task',
  category: 'builtin',
  trigger: '/',
  insertText: '/btw ',
  inputHint: '<question>',
  source: 'l2y-btw',
};

export function ensureAgyBtwCommand(commands: readonly AgentSlashCommand[]): AgentSlashCommand[] {
  if (commands.some((cmd) => cmd.name.toLowerCase() === 'btw')) {
    return [...commands];
  }
  const builtins = [AGY_BTW_COMMAND, ...commands.filter((cmd) => cmd.category === 'builtin')];
  builtins.sort((a, b) => a.name.localeCompare(b.name));
  const others = commands.filter((cmd) => cmd.category !== 'builtin');
  return [...builtins, ...others];
}

export function parseAcpAvailableCommands(rawCommands: unknown): AgentSlashCommand[] {
  if (!Array.isArray(rawCommands)) return [];
  const seen = new Set<string>();
  const builtins: AgentSlashCommand[] = [];
  const skills: AgentSlashCommand[] = [];

  for (const entry of rawCommands) {
    const item = object(entry);
    const rawName = firstString(item.name).trim().replace(/^\/+/, '');
    if (!rawName) continue;
    const key = rawName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const description = firstString(item.description).trim();
    const inputHint = firstString(object(item.input).hint).trim() || undefined;
    const isBuiltin = AGY_BUILTIN_COMMAND_NAMES.has(key);
    const isZeroArg = AGY_ZERO_ARG_COMMAND_NAMES.has(key) && !inputHint;
    const cmd: AgentSlashCommand = {
      name: rawName,
      description,
      category: isBuiltin ? 'builtin' : 'skill',
      trigger: '/',
      insertText: isZeroArg ? `/${rawName}` : `/${rawName} `,
      ...(inputHint ? { inputHint } : {}),
      source: 'agy-acp',
    };
    if (isBuiltin) builtins.push(cmd);
    else skills.push(cmd);
  }

  builtins.sort((a, b) => a.name.localeCompare(b.name));
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return [...builtins, ...skills];
}

export function optionId(options: JsonObject[], approved: boolean): string {
  const kinds = approved ? ['allow_once', 'allow'] : ['reject_once', 'deny_once', 'reject', 'deny'];
  for (const kind of kinds) {
    const option = options.find((item) => item.kind === kind);
    if (option) return firstString(option.optionId);
  }
  // A single Web approval must never grant persistent access.
  const fallback = options.find((item) => !item.kind && kinds.includes(firstString(item.optionId)));
  return firstString(fallback?.optionId);
}

const DEFAULT_THOUGHT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
};
const CANONICAL_THOUGHT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

export function extractAcpTier(sessionResult: JsonObject): AgyTierInfo | undefined {
  const tier = object(object(object(sessionResult._meta).antigravity).tier);
  const id = firstString(tier.id).trim();
  const name = firstString(tier.name).trim();
  if (!id || !name) return undefined;
  const upgradeUri = firstString(tier.upgradeUri).trim() || undefined;
  return {
    id,
    name,
    ...(upgradeUri ? { upgradeUri } : {}),
  };
}

export function extractAcpAutoReview(rawMeta: unknown): AcpAutoReview | undefined {
  const ar = object(object(object(rawMeta).antigravity).autoReview);
  const decision = firstString(ar.decision).trim();
  if (!decision) return undefined;
  const mode = firstString(ar.mode).trim() || undefined;
  const trigger = object(ar.trigger);
  const triggerType = firstString(trigger.type).trim() || undefined;
  const triggerDetail = firstString(trigger.detail).trim() || undefined;
  return {
    decision,
    ...(mode ? { mode } : {}),
    ...(triggerType ? { triggerType } : {}),
    ...(triggerDetail ? { triggerDetail } : {}),
  };
}

export function extractAcpModels(sessionResult: JsonObject): Omit<AcpProbeResult, 'commands'> {
  const tier = extractAcpTier(sessionResult);
  const configList = Array.isArray(sessionResult.configOptions)
    ? sessionResult.configOptions.map(object)
    : [];
  const modelConfig = configList.find((item) => item.id === 'model' || item.category === 'model');
  const thoughtConfig = configList.find(
    (item) => item.id === 'thought_level' || item.category === 'thought_level',
  );

  const rawModelsObj = object(sessionResult.models);
  const availableModels = Array.isArray(rawModelsObj.availableModels)
    ? rawModelsObj.availableModels.map(object)
    : [];
  const availableIds = new Set(
    availableModels.map((item) => firstString(item.modelId)).filter(Boolean),
  );

  const thoughtLabels: Record<string, string> = { ...DEFAULT_THOUGHT_LABELS };
  const currentThoughtOptions: AgyThoughtLevelOption[] = [];
  if (thoughtConfig && Array.isArray(thoughtConfig.options)) {
    for (const rawOpt of thoughtConfig.options) {
      const opt = object(rawOpt);
      const value = firstString(opt.value);
      const name = firstString(opt.name, thoughtLabels[value], value);
      if (value) {
        thoughtLabels[value] = name;
        currentThoughtOptions.push({ value, name });
      }
    }
  }

  const defaultModel = firstString(modelConfig?.currentValue) || undefined;
  const defaultThoughtLevel = firstString(thoughtConfig?.currentValue) || undefined;

  if (modelConfig && Array.isArray(modelConfig.options) && modelConfig.options.length > 0) {
    const models: AgyModelOption[] = [];
    for (const rawOpt of modelConfig.options) {
      const opt = object(rawOpt);
      const value = firstString(opt.value);
      const name = firstString(opt.name, value);
      if (!value) continue;

      let thoughtLevels: AgyThoughtLevelOption[];
      if (value === defaultModel && currentThoughtOptions.length > 0) {
        thoughtLevels = currentThoughtOptions;
      } else {
        const inferred = CANONICAL_THOUGHT_ORDER.filter((level) =>
          availableIds.has(`${value}-${level}`),
        );
        thoughtLevels = inferred.map((level) => ({
          value: level,
          name: thoughtLabels[level] ?? level,
        }));
      }
      models.push({ value, name, thoughtLevels });
    }
    return {
      defaultModel,
      defaultThoughtLevel,
      ...(tier ? { tier } : {}),
      models,
    };
  }

  const fallbackModels: AgyModelOption[] = availableModels
    .map((item): AgyModelOption | null => {
      const value = firstString(item.modelId);
      const name = firstString(item.name, value);
      return value ? { value, name, thoughtLevels: [] } : null;
    })
    .filter((item): item is AgyModelOption => item !== null);

  return {
    defaultModel: firstString(rawModelsObj.currentModelId) || fallbackModels[0]?.value,
    defaultThoughtLevel,
    ...(tier ? { tier } : {}),
    models: fallbackModels,
  };
}

export function mergeAcpConfigOptions<T extends Omit<AcpProbeResult, 'commands'>>(
  existing: T,
  configOptions: readonly JsonObject[],
): T {
  const modelConfig = configOptions.find((item) => item.id === 'model' || item.category === 'model');
  if (!modelConfig || !Array.isArray(modelConfig.options) || modelConfig.options.length === 0) {
    return existing;
  }
  const thoughtConfig = configOptions.find(
    (item) => item.id === 'thought_level' || item.category === 'thought_level',
  );
  const currentModelValue = firstString(modelConfig.currentValue);
  const currentThoughtOptions: AgyThoughtLevelOption[] = [];
  if (thoughtConfig && Array.isArray(thoughtConfig.options)) {
    for (const rawOpt of thoughtConfig.options) {
      const opt = object(rawOpt);
      const value = firstString(opt.value);
      const name = firstString(opt.name, DEFAULT_THOUGHT_LABELS[value], value);
      if (value) {
        currentThoughtOptions.push({ value, name });
      }
    }
  }

  const existingByValue = new Map(existing.models.map((m) => [m.value, m]));
  const models: AgyModelOption[] = [];
  for (const rawOpt of modelConfig.options) {
    const opt = object(rawOpt);
    const value = firstString(opt.value);
    if (!value) continue;
    const prev = existingByValue.get(value);
    const name = firstString(opt.name, prev?.name, value);
    let thoughtLevels: AgyThoughtLevelOption[];
    if (value === currentModelValue) {
      thoughtLevels = thoughtConfig ? currentThoughtOptions : [];
    } else {
      thoughtLevels = prev?.thoughtLevels ?? [];
    }
    models.push({ value, name, thoughtLevels });
  }
  return models.length > 0 ? { ...existing, models } : existing;
}

export function supportedThoughtValues(configOptions: JsonObject[] | undefined): Set<string> | undefined {
  if (!configOptions) return undefined;
  const thoughtConfig = configOptions.find(
    (item) => item.id === 'thought_level' || item.category === 'thought_level',
  );
  if (!thoughtConfig || !Array.isArray(thoughtConfig.options)) return undefined;
  return new Set(
    thoughtConfig.options.map((raw) => firstString(object(raw).value)).filter(Boolean),
  );
}

export function extractAskQuestions(update: JsonObject, fallbackId: string): AskQuestionPrompt | null {
  const raw = object(update.rawInput ?? update.args);
  let rawQuestions: unknown = raw.questions;
  if (typeof rawQuestions === 'string') {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawQuestions)) return null;

  const questions: AskQuestionItem[] = [];
  for (const entry of rawQuestions) {
    const item = object(entry);
    const question = firstString(item.question).trim();
    const options = Array.isArray(item.options)
      ? item.options
          .filter((opt): opt is string => typeof opt === 'string')
          .map((opt) => opt.trim())
          .filter(Boolean)
      : [];
    if (!question || options.length === 0) continue;
    questions.push({
      question,
      options,
      isMultiSelect: Boolean(item.is_multi_select ?? item.isMultiSelect),
    });
  }

  if (questions.length === 0) return null;
  return {
    toolCallId: fallbackId || 'ask_question',
    questions,
  };
}

const VALID_STEP_STATUSES = new Set<PlanStepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed']);

export function extractPlanSteps(update: JsonObject): PlanStep[] | null {
  const raw = object(update.rawInput ?? update.args);
  let rawSteps: unknown = raw.steps;
  if (typeof rawSteps === 'string') {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawSteps)) return null;

  const steps: PlanStep[] = [];
  for (const entry of rawSteps) {
    const item = object(entry);
    const title = firstString(item.title).trim();
    const status = firstString(item.status) as PlanStepStatus;
    if (!title || !VALID_STEP_STATUSES.has(status)) continue;
    steps.push({ title, status });
  }
  return steps.length > 0 ? steps : null;
}

export function extractEnterPlanReason(update: JsonObject): string {
  const rawInput = object(update.rawInput);
  if (typeof rawInput.reason === 'string') return rawInput.reason;
  const args = object(update.args);
  if (typeof args.reason === 'string') return args.reason;
  return '';
}

export function extractExitPlan(update: JsonObject): string {
  const rawInput = object(update.rawInput);
  if (typeof rawInput.plan === 'string') return rawInput.plan;
  const args = object(update.args);
  if (typeof args.plan === 'string') return args.plan;
  return '';
}

export function formatDiffPreview(item: JsonObject): string {
  const filePath = firstString(item.path, 'file');
  const oldLines = typeof item.oldText === 'string' && item.oldText ? item.oldText.split(/\r?\n/) : [];
  const newLines = typeof item.newText === 'string' && item.newText ? item.newText.split(/\r?\n/) : [];
  const diffLines: string[] = [`--- ${filePath}`];
  const maxLines = 20;
  let count = 0;

  for (const line of oldLines) {
    if (count >= maxLines) break;
    diffLines.push(`- ${line}`);
    count++;
  }
  for (const line of newLines) {
    if (count >= maxLines) break;
    diffLines.push(`+ ${line}`);
    count++;
  }
  const omitted = oldLines.length + newLines.length - count;
  if (omitted > 0) {
    diffLines.push(`... (${omitted} more lines)`);
  }
  return diffLines.join('\n');
}

function formatAcpContentBlock(block: JsonObject): string {
  if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
    return block.text;
  }
  if (block.type === 'diff') {
    return formatDiffPreview(block);
  }
  if (block.type === 'resource_link') {
    const title = firstString(block.title).trim();
    const uri = firstString(block.uri).trim();
    const name = firstString(block.name).trim();
    if (title && (!uri || title.includes(uri))) return title;
    const label = title || name;
    if (label && uri) return `[${label}] ${uri}`;
    return uri || label;
  }
  if (block.type === 'resource') {
    const res = object(block.resource);
    const uri = firstString(res.uri).trim();
    const text = typeof res.text === 'string' && res.text.trim() ? res.text : '';
    if (text && uri) return `[Resource ${uri}]\n${text}`;
    if (text) return text;
    if (uri) return `[Resource ${uri}]`;
  }
  if (block.type === 'image') {
    return `[Image: ${firstString(block.mimeType, 'image/*')}]`;
  }
  if (block.type === 'audio') {
    return `[Audio: ${firstString(block.mimeType, 'audio/*')}]`;
  }
  return '';
}

export function extractToolOutput(update: JsonObject): string {
  if (typeof update.rawOutput === 'string' && update.rawOutput.trim()) {
    return update.rawOutput;
  }
  if (update.rawOutput && typeof update.rawOutput === 'object' && !Array.isArray(update.rawOutput)) {
    const raw = update.rawOutput as JsonObject;
    const direct = firstString(raw.output, raw.text, raw.result, raw.message, raw.error);
    if (direct) return direct;
    const stdout = typeof raw.stdout === 'string' ? raw.stdout : '';
    const stderr = typeof raw.stderr === 'string' ? raw.stderr : '';
    const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n');
    if (combined) return combined;
  }
  if (Array.isArray(update.content)) {
    const parts: string[] = [];
    for (const rawItem of update.content) {
      const item = object(rawItem);
      const formatted = item.type === 'content'
        ? formatAcpContentBlock(object(item.content))
        : formatAcpContentBlock(item);
      if (formatted) {
        parts.push(formatted);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return '';
}
