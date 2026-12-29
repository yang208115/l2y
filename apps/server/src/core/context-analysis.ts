import os from 'node:os';
import path from 'node:path';
import type {
  AgentContextAnalysis,
  GlobalTokenStats,
  Persona,
  RoomContextAnalysis,
  RoomSessionStats,
} from '@l2y/shared';
import { analyzeAgyContext } from './context-analysis/agy-analyzer.js';
import { analyzeCodexContext } from './context-analysis/codex-analyzer.js';
import {
  computeGlobalTokenStats,
  type GlobalTokenStatsQuery,
} from './context-analysis/global-stats-aggregator.js';
import {
  analyzePersonalContext,
  previewPersonalDraftContext,
} from './context-analysis/personal-analyzer.js';
import { computeEnrichedRoomStats } from './context-analysis/stats-aggregator.js';
import {
  type AgyEnvironmentEstimate,
  type ContextAnalysisServiceOptions,
  type PersonalRuntimeContextSnapshot,
} from './context-analysis/types.js';

export {
  AGY_AUTO_COMPACT_CONTEXT_WINDOW,
  CONTEXT_CATEGORY_LABELS,
  type ContextAnalysisServiceOptions,
  type PersonalRuntimeContextSnapshot,
} from './context-analysis/types.js';
export {
  buildCacheBreakdown,
  estimateTokens,
  estimateToolSchemaTokens,
  reconcileBreakdownToTotal,
  resolveAgyEffectiveContextWindow,
  resolveModelContextWindow,
} from './context-analysis/token-math.js';

export class ContextAnalysisService {
  private readonly personalSnapshots = new Map<string, PersonalRuntimeContextSnapshot>();
  private readonly codexPathCache = new Map<string, string>();
  private readonly agyEnvCache = new Map<string, { at: number; value: AgyEnvironmentEstimate }>();

  constructor(private readonly options: ContextAnalysisServiceOptions) {}

  recordPersonalSnapshot(roomId: string, snapshot: PersonalRuntimeContextSnapshot): void {
    this.personalSnapshots.set(roomId, snapshot);
  }

  clearRoomSnapshot(roomId: string): void {
    this.personalSnapshots.delete(roomId);
  }

  private resolveHomeDir(): string {
    return this.options.userHomeDir || os.homedir();
  }

  private resolveCodexSessionsDir(): string {
    return this.options.codexSessionsDir || path.join(this.resolveHomeDir(), '.codex', 'sessions');
  }

  private resolveAgyHomeDir(): string {
    return this.options.agyHomeDir || path.join(this.resolveHomeDir(), '.gemini');
  }

  private resolvePersona(personaId?: string): Persona | undefined {
    const { personas, settings } = this.options.repos;
    const defaultId = settings.get('defaultPersonaId') ?? 'default-personal';
    return (
      (personaId ? personas.getById(personaId) : undefined)
      ?? personas.getById(defaultId)
      ?? personas.list()[0]
    );
  }

  previewDraftContext(options: { workspacePath?: string; personaId?: string }): AgentContextAnalysis {
    const workspacePath = options.workspacePath?.trim() ?? '';
    const persona = this.resolvePersona(options.personaId);
    return previewPersonalDraftContext(this.options, workspacePath, persona);
  }

  /**
   * Computes room token & performance statistics, enriching `@agy` from Antigravity's
   * local SQLite DB (`conversations/<sid>.db`) and `@codex` from rollout logs when present,
   * while falling back cleanly to persisted `tasks.telemetry_json`.
   */
  getEnrichedRoomStats(roomId: string): RoomSessionStats {
    return computeEnrichedRoomStats({
      repos: this.options.repos,
      roomId,
      agyHome: this.resolveAgyHomeDir(),
      codexSessionsDir: this.resolveCodexSessionsDir(),
      codexPathCache: this.codexPathCache,
    });
  }

  /**
   * Computes global token & performance statistics across all live and archived rooms,
   * supporting optional `sinceMs`, `workspacePath`, and `tzOffsetMinutes` filters.
   */
  getGlobalTokenStats(query?: GlobalTokenStatsQuery): GlobalTokenStats {
    return computeGlobalTokenStats({
      repos: this.options.repos,
      agyHome: this.resolveAgyHomeDir(),
      codexSessionsDir: this.resolveCodexSessionsDir(),
      codexPathCache: this.codexPathCache,
      query,
    });
  }

  analyzeRoomContext(roomId: string): RoomContextAnalysis {
    const room = this.options.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const persona = this.resolvePersona(room.defaultPersonaId);
    const roomMessages = this.options.repos.messages.listByRoom(roomId, 200);
    const roomTasks = this.options.repos.tasks.listByRoom(roomId, 100);
    const stats = this.options.repos.tasks.getRoomSessionStats(roomId, room.workspacePath);
    const latestPersonalTask = roomTasks.find((t) => t.agent === 'personal');

    return {
      roomId,
      generatedAt: Date.now(),
      agents: {
        personal: analyzePersonalContext(
          this.options,
          this.personalSnapshots.get(roomId),
          room.workspacePath,
          persona,
          roomMessages,
          latestPersonalTask,
        ),
        codex: analyzeCodexContext(
          this.resolveCodexSessionsDir(),
          this.codexPathCache,
          roomTasks,
          roomMessages,
          stats.externalSessions.codex?.sessionId,
        ),
        agy: analyzeAgyContext(
          this.options,
          this.resolveHomeDir(),
          this.resolveAgyHomeDir(),
          this.agyEnvCache,
          roomTasks,
          roomMessages,
          room.workspacePath,
          stats.externalSessions.agy?.sessionId,
        ),
      },
    };
  }
}
