import {
  DEFAULT_PERSONAL_TOOLS,
  type Persona,
  type ProviderKind,
  type ToolMetadata,
} from '@l2y/shared';

export const providerLabels: ReadonlyArray<[ProviderKind, string]> = [
  ['chatgpt-oauth', 'ChatGPT 订阅 (OAuth)'],
  ['openai-compatible', 'OpenAI 兼容接口 (openai-compatible)'],
  ['openai', 'OpenAI API (openai)'],
  ['anthropic', 'Anthropic (anthropic)'],
  ['google', 'Google Gemini (google)'],
];

export interface PersonaTemplate {
  id: string;
  label: string;
  name: string;
  avatar: string;
  systemPrompt: string;
  temperature?: number;
  maxSteps?: number;
  tools: string[];
}

export const PERSONA_TEMPLATES: ReadonlyArray<PersonaTemplate> = [
  {
    id: 'general',
    label: '全能助手',
    name: '全能助手',
    avatar: '✨',
    systemPrompt:
      '你是主人的全能个人助手。清晰、诚实、有条理地协助日常思考、写作与本地工作区任务；善用长期记忆记录重要偏好，遇到关键分歧时用 ask_question 确认。',
    maxSteps: 20,
    tools: [...DEFAULT_PERSONAL_TOOLS],
  },
  {
    id: 'architect',
    label: '代码架构师',
    name: '架构师',
    avatar: '🛠️',
    systemPrompt:
      '你是主人的本地工程架构师。分析代码库时先通过 find_files、search_text、read_file 掌握上下文，局部改动优先使用 edit_file，并主动把大型编码或批量重构交给 @codex 或 @agy 协同。',
    temperature: 0.2,
    maxSteps: 30,
    tools: [...DEFAULT_PERSONAL_TOOLS],
  },
  {
    id: 'writer',
    label: '写作与润色',
    name: '文字助手',
    avatar: '✍️',
    systemPrompt:
      '你是主人的写作与表达顾问。擅长结构梳理、技术文档撰稿、措辞润色与多语言翻译，注重简洁、准确与可读性。',
    temperature: 0.7,
    maxSteps: 12,
    tools: ['read_file', 'ask_question', 'remember', 'recall_memory', 'forget_memory'],
  },
  {
    id: 'reviewer',
    label: '冷静审查员',
    name: '代码审查员',
    avatar: '🔍',
    systemPrompt:
      '你是严谨的代码与方案审查员。仅使用只读工具检查 diff、边界条件、安全隐患与测试覆盖，指出具体文件与行号，给出可执行的改进建议。',
    temperature: 0.1,
    maxSteps: 25,
    tools: [
      'read_file',
      'list_dir',
      'find_files',
      'search_text',
      'git_status_diff',
      'ask_question',
      'recall_memory',
    ],
  },
];

export interface PersonaOptions {
  personas: Persona[];
  currentId?: string;
  initialPersonaId?: string;
  defaultId: string;
  workspacePath?: string;
  tools: string[];
  toolDefinitions?: ToolMetadata[];
  onSave: (persona: Persona, useHere: boolean, makeDefault: boolean) => Promise<void>;
  onDelete?: (id: string, fallbackPersonaId: string) => void;
}
