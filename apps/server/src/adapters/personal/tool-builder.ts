import type { Persona, Skill } from '@l2y/shared';
import { jsonSchema, tool, type ToolSet } from 'ai';
import type { ProfileMemoryService } from '../../core/profile-memory.js';
import type { ArtifactRepo, MemoryRepo, PluginRepo } from '../../db/repos.js';
import {
  assertPluginMcpAuthorized,
  type McpManager,
  normalizeMcpInputSchema,
  type ResolvedMcpTool,
} from '../../mcp/manager.js';
import type { SiwcAuthManager } from '../../siwc/index.js';
import { executeToolWithApproval, TOOL_REGISTRY, type ToolExecContext } from '../../tools/registry.js';
import type { AdapterRunContext } from '../types.js';
import {
  CODEX_SUBSCRIPTION_TOOLS,
  MCP_ARTIFACT_THRESHOLD_BYTES,
  SUBAGENT_FORBIDDEN_TOOLS,
} from './model-and-persona.js';

export interface BuildToolsParams {
  ctx: AdapterRunContext;
  effectivePersona: Persona | undefined;
  memories: MemoryRepo | undefined;
  profileMemory?: ProfileMemoryService;
  plugins?: PluginRepo;
  siwc?: SiwcAuthManager;
  artifactsRepo?: ArtifactRepo;
  availableSkills: readonly Skill[];
  mcpTools: readonly ResolvedMcpTool[];
  mcpManager: McpManager | undefined;
  isSubAgent: boolean;
  subagentLabel?: string;
  onMutation: () => void;
  delegateAgent?: ToolExecContext['delegateAgent'];
}

export function buildPersonalTools(params: BuildToolsParams): ToolSet | undefined {
  const {
    ctx,
    effectivePersona,
    memories,
    profileMemory,
    plugins,
    siwc,
    artifactsRepo,
    availableSkills,
    mcpTools,
    mcpManager,
    isSubAgent,
    subagentLabel,
    onMutation,
    delegateAgent,
  } = params;
  const approvalPrefix = subagentLabel ? `[子智能体: ${subagentLabel}] ` : '';
  const tools: ToolSet = {};
  const { task, signal } = ctx;
  const hasWorkspace = Boolean(task.workspacePath?.trim());
  const codexReady = Boolean(siwc?.isCodexReadySync('siwc:active'));
  const archiveAvailable = Boolean(!isSubAgent && profileMemory?.isArchiveAvailable());
  const profileEnabled = Boolean(!isSubAgent && profileMemory?.isEnabled());

  for (const definition of TOOL_REGISTRY.values()) {
    if (effectivePersona && !effectivePersona.enabledTools.includes(definition.name)) continue;
    if (CODEX_SUBSCRIPTION_TOOLS.has(definition.name) && !codexReady) continue;
    if (definition.scope === 'workspace' && !hasWorkspace) continue;
    if (definition.name === 'search_personal_archive') {
      if (!archiveAvailable) continue;
    } else if (definition.name === 'propose_profile_memory') {
      if (!profileEnabled) continue;
    } else if (definition.category === 'memory' && !memories) {
      continue;
    }
    if (definition.name === 'use_skill' && availableSkills.length === 0) continue;
    if (isSubAgent && SUBAGENT_FORBIDDEN_TOOLS.has(definition.name)) continue;
    if (definition.name === 'delegate_agent' && (isSubAgent || !delegateAgent)) {
      continue;
    }

    tools[definition.name] = tool({
      description: definition.description,
      inputSchema: definition.inputSchema,
      execute: async (input: unknown, execOptions?: { toolCallId?: string }) => {
        signal.throwIfAborted();
        return executeToolWithApproval(definition, input, {
          workspacePath: task.workspacePath,
          roomId: task.roomId,
          taskId: task.id,
          toolCallId: execOptions?.toolCallId,
          signal,
          memories,
          profileMemory: isSubAgent ? undefined : profileMemory,
          siwc,
          availableSkills,
          delegateAgent,
          saveArtifact: ctx.artifacts.save
            ? (artParams) => {
                const artifact = ctx.artifacts.save!({
                  roomId: task.roomId,
                  taskId: task.id,
                  producer: task.agent,
                  ...artParams,
                });
                ctx.emit({ type: 'artifact_created', artifact });
                return artifact;
              }
            : undefined,
          saveBinaryArtifact: ctx.artifacts.saveBuffer
            ? (binParams) => {
                const artifact = ctx.artifacts.saveBuffer!({
                  roomId: task.roomId,
                  taskId: task.id,
                  producer: task.agent,
                  ...binParams,
                });
                ctx.emit({ type: 'artifact_created', artifact });
                return artifact;
              }
            : undefined,
          resolveRoomImageArtifact: (artifactId) => {
            const fromInputs = ctx.inputArtifacts.find((item) => item.id === artifactId);
            const candidate = fromInputs ?? artifactsRepo?.getById(artifactId);
            if (!candidate || candidate.roomId !== task.roomId) return undefined;
            const data = ctx.artifacts.readBuffer?.(candidate);
            if (!data) return undefined;
            return {
              artifact: candidate,
              data,
              mimeType: candidate.mimeType || 'image/png',
            };
          },
          emitQuestion: (prompt) => {
            ctx.emit({ type: 'questions_asked', prompt });
          },
          onOutput: execOptions?.toolCallId
            ? (chunk) => {
                ctx.emit({
                  type: 'tool_output',
                  toolCallId: execOptions.toolCallId!,
                  toolName: definition.name,
                  output: chunk,
                  mode: 'append',
                });
              }
            : undefined,
          requestApproval: async (toolName, description, payload) => {
            const approved = await ctx.requestApproval({
              roomId: task.roomId,
              taskId: task.id,
              agent: task.agent,
              toolName,
              description: `${approvalPrefix}${description}`,
              payload,
            });
            signal.throwIfAborted();
            if (approved) onMutation();
            return approved;
          },
        });
      },
    });
  }

  if (mcpManager && mcpTools.length > 0) {
    for (const resolved of mcpTools) {
      const schemaObj = normalizeMcpInputSchema(resolved.tool.inputSchema);
      const description = resolved.tool.description?.trim()
        ? `[MCP:${resolved.server.slug}] ${resolved.tool.description.trim()}`
        : `MCP tool "${resolved.tool.name}" from server "${resolved.server.name}"`;

      tools[resolved.exposedName] = tool({
        description,
        inputSchema: jsonSchema<Record<string, unknown>>(schemaObj),
        execute: async (input: Record<string, unknown>) => {
          signal.throwIfAborted();
          const args = input && typeof input === 'object' && !Array.isArray(input) ? input : {};

          if (mcpManager.shouldRequireApproval(resolved.server, resolved.tool)) {
            assertPluginMcpAuthorized(resolved.server, plugins, task.workspacePath);
            const approved = await ctx.requestApproval({
              roomId: task.roomId,
              taskId: task.id,
              agent: task.agent,
              toolName: resolved.exposedName,
              description: `${approvalPrefix}MCP(${resolved.server.name}) · ${resolved.tool.name}`,
              payload: {
                server: resolved.server.slug,
                tool: resolved.tool.name,
                arguments: args,
              },
            });
            signal.throwIfAborted();
            if (!approved) {
              throw new Error(`Tool "${resolved.exposedName}" was denied by user.`);
            }
          }

          const res = await mcpManager.callTool(resolved, args, {
            workspacePath: task.workspacePath,
            signal,
            plugins,
          });
          if (res.isError) {
            throw new Error(res.text);
          }

          if (ctx.artifacts.save && Buffer.byteLength(res.text, 'utf8') > MCP_ARTIFACT_THRESHOLD_BYTES) {
            const artifact = ctx.artifacts.save({
              roomId: task.roomId,
              taskId: task.id,
              producer: task.agent,
              type: 'command_log',
              title: `${resolved.exposedName} output`,
              summary: `${resolved.server.name}/${resolved.tool.name} (${res.text.length} chars)`,
              content: res.text,
            });
            ctx.emit({ type: 'artifact_created', artifact });
            return `${res.text.slice(0, 8000)}\n... [full output saved to artifact ${artifact.id}: ${artifact.filePath}]`;
          }

          return res.text;
        },
      });
    }
  }

  return Object.keys(tools).length > 0 ? tools : undefined;
}
