import type {
  AgentEvent,
  AgentHandoff,
  AgentHealth,
  AgentKind,
  ApprovalRequest,
  Artifact,
  ChatMessage,
  PluginAgent,
  Persona,
  Task,
} from '@l2y/shared';
import type { ArtifactStore, WorkspaceBaseline } from '../core/artifacts.js';

export interface RoomCollaborationContext {
  participants: AgentKind[];
  remainingHops: number;
}

export interface HandoffContentReference {
  artifactId: string;
  filePath: string;
  apiPath: string;
  totalChars: number;
  includedChars: number;
}

export interface HandoffCommandEvidence {
  toolName: string;
  status: 'completed' | 'error';
  inputSummary?: string;
  outputSummary?: string;
}

export interface HandoffEvidence {
  workspaceState: 'changed' | 'unchanged' | 'non_git' | 'unavailable';
  treeBefore?: string;
  treeAfter?: string;
  headBefore?: string;
  headAfter?: string;
  treeComplete?: boolean;
  diffArtifacts: Array<{
    id: string;
    type: 'git_diff' | 'file_snapshot';
    title: string;
    summary: string;
  }>;
  commandLogArtifacts: Array<{
    id: string;
    title: string;
    summary: string;
  }>;
  commandCalls: HandoffCommandEvidence[];
}

export interface ResolvedHandoffContext {
  handoff: AgentHandoff;
  sourceMessage?: ChatMessage;
  contextMessages: ChatMessage[];
  overflowRef?: HandoffContentReference;
  evidence?: HandoffEvidence;
}

export interface AdapterTelemetryHooks {
  markRequestStart: (at?: number) => void;
  markModelActivity: (at?: number) => void;
  setModel: (model?: string, provider?: string) => void;
}

export interface AdapterRunContext {
  task: Task;
  persona?: Persona;
  pluginAgent?: PluginAgent;
  history: ChatMessage[];
  historyOverflowRefs?: ReadonlyMap<string, HandoffContentReference>;
  triggerMessageId?: string;
  handoff?: ResolvedHandoffContext;
  collaboration?: RoomCollaborationContext;
  inputArtifacts: Artifact[];
  baseline?: WorkspaceBaseline | null;
  artifacts: Pick<ArtifactStore, 'readContent' | 'captureGitDiff'> & Partial<Pick<ArtifactStore, 'save' | 'saveBuffer' | 'readBuffer' | 'isTextArtifact'>>;
  hookToken: string;
  callbackUrl: string;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  reportRetry?: (detail: string) => void;
  requestApproval: (
    req: Omit<ApprovalRequest, 'id' | 'status' | 'createdAt' | 'resolvedAt'>,
  ) => Promise<boolean>;
  telemetry?: AdapterTelemetryHooks;
}

export interface AdapterSteerInput {
  prompt: string;
  inputArtifacts: Artifact[];
}

export interface AdapterSteerResult {
  steered: boolean;
  reason?: string;
  /** Optional promise resolving when asynchronous step-boundary delivery completes (e.g., Personal SDK steering). */
  delivery?: Promise<'delivered' | 'not_delivered'>;
}

export interface SideQuestionPriorTurn {
  agent: AgentKind;
  question: string;
  answer: string;
}

export interface AdapterSideQuestionContext {
  roomId: string;
  workspacePath: string;
  question: string;
  externalSessionId?: string;
  persona?: Persona;
  history: ChatMessage[];
  priorTurns?: readonly SideQuestionPriorTurn[];
  liveDraftText?: string;
  signal: AbortSignal;
  onDelta: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onToolActivity?: (label?: string) => void;
}

export interface AgentAdapter {
  readonly kind: AgentKind;
  healthCheck(): Promise<AgentHealth>;
  run(ctx: AdapterRunContext): Promise<void>;
  cancel(taskId: string): Promise<void>;
  steer?(taskId: string, input: AdapterSteerInput): Promise<AdapterSteerResult>;
  askSideQuestion?(ctx: AdapterSideQuestionContext): Promise<string>;
  resolveActiveModel?(workspacePath: string): { model?: string; provider?: string } | undefined;
}

export class AdapterRegistry {
  private readonly adapters = new Map<AgentKind, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: AgentKind): AgentAdapter {
    const adapter = this.adapters.get(kind);
    if (!adapter) {
      throw new Error(`No adapter registered for agent kind: ${kind}`);
    }
    return adapter;
  }

  has(kind: AgentKind): boolean {
    return this.adapters.has(kind);
  }

  list(): AgentAdapter[] {
    return Array.from(this.adapters.values());
  }
}
