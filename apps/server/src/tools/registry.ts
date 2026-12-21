import type {
  Artifact,
  ArtifactType,
  AskQuestionPrompt,
  Skill,
  ToolCategory,
  ToolMetadata,
  ToolScope,
} from '@l2y/shared';
import type { z } from 'zod';
import type { ProfileMemoryService } from '../core/profile-memory.js';
import type { MemoryRepo } from '../db/repos.js';
import type { SiwcAuthManager } from '../siwc/index.js';
import {
  editFileTool,
  findFilesTool,
  listDirTool,
  readFileTool,
  searchTextTool,
  writeFileTool,
} from './fs.js';
import { gitStatusDiffTool } from './git.js';
import { generateImageTool } from './image.js';
import { askQuestionTool } from './interaction.js';
import {
  forgetMemoryTool,
  proposeProfileMemoryTool,
  recallMemoryTool,
  rememberTool,
  searchPersonalArchiveTool,
} from './memory.js';
import { runCommandTool } from './shell.js';
import { useSkillTool } from './skill.js';
import { delegateAgentTool } from './subagent.js';
import { webFetchTool, webSearchTool } from './web.js';

export interface ToolExecContext {
  signal?: AbortSignal;
  workspacePath: string;
  roomId?: string;
  taskId?: string;
  toolCallId?: string;
  memories?: MemoryRepo;
  profileMemory?: ProfileMemoryService;
  siwc?: SiwcAuthManager;
  availableSkills?: readonly Skill[];
  delegateAgent?: (
    input: { agent: string; task: string; context?: string },
    ctx: ToolExecContext,
  ) => Promise<string>;
  saveArtifact?: (params: {
    type: ArtifactType;
    title: string;
    summary: string;
    content: string;
  }) => Artifact;
  saveBinaryArtifact?: (params: {
    type: ArtifactType;
    title: string;
    summary: string;
    mimeType: string;
    originalFilename?: string;
    data: Buffer;
  }) => Artifact;
  resolveRoomImageArtifact?: (
    artifactId: string,
  ) => { artifact: Artifact; data: Buffer; mimeType: string } | undefined;
  emitQuestion?: (prompt: AskQuestionPrompt) => void;
  onOutput?: (chunk: string) => void;
  requestApproval: (
    toolName: string,
    description: string,
    payload: Record<string, unknown>,
  ) => Promise<boolean>;
}

export interface ApprovalPreview {
  description: string;
  payload: Record<string, unknown>;
  // Keep prepared state local to this invocation, outside the approval payload.
  executeApproved?: () => Promise<string>;
}

export interface LocalToolDef<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  label: string;
  description: string;
  userDescription: string;
  scope: ToolScope;
  category: ToolCategory;
  requiresApproval: boolean;
  inputSchema: TSchema;
  describeApproval?: (input: z.infer<TSchema>, ctx: ToolExecContext) => Promise<ApprovalPreview> | ApprovalPreview;
  execute: (input: z.infer<TSchema>, ctx: ToolExecContext) => Promise<string>;
}

const ALL_TOOLS: LocalToolDef<any>[] = [
  readFileTool,
  listDirTool,
  findFilesTool,
  searchTextTool,
  gitStatusDiffTool,
  editFileTool,
  writeFileTool,
  runCommandTool,
  askQuestionTool,
  rememberTool,
  recallMemoryTool,
  forgetMemoryTool,
  searchPersonalArchiveTool,
  proposeProfileMemoryTool,
  useSkillTool,
  delegateAgentTool,
  webSearchTool,
  webFetchTool,
  generateImageTool,
];

export const TOOL_REGISTRY = new Map<string, LocalToolDef<any>>(
  ALL_TOOLS.map((tool) => [tool.name, tool]),
);

export function listRegisteredToolNames(): string[] {
  return Array.from(TOOL_REGISTRY.keys());
}

export function listToolMetadata(): ToolMetadata[] {
  return ALL_TOOLS.map((tool) => ({
    name: tool.name,
    label: tool.label,
    description: tool.userDescription,
    scope: tool.scope,
    category: tool.category,
    requiresApproval: tool.requiresApproval,
  }));
}

export async function executeToolWithApproval(
  tool: LocalToolDef<any>,
  rawInput: unknown,
  ctx: ToolExecContext,
): Promise<string> {
  const parsed = tool.inputSchema.parse(rawInput);

  if (tool.requiresApproval) {
    const preview: ApprovalPreview = tool.describeApproval
      ? await tool.describeApproval(parsed, ctx)
      : {
          description: `Personal agent requests permission to run ${tool.name}`,
          payload:
            typeof parsed === 'object' && parsed !== null
              ? (parsed as Record<string, unknown>)
              : { input: parsed },
        };

    const approved = await ctx.requestApproval(
      tool.name,
      preview.description,
      preview.payload,
    );
    if (!approved) {
      throw new Error(`Tool "${tool.name}" was denied by user.`);
    }
    if (preview.executeApproved) return preview.executeApproved();
  }

  return tool.execute(parsed, ctx);
}
