import type {
  AgentEvent,
  AgentHandoff,
  AgentHealth,
  AgentKind,
  ApprovalRequest,
  Artifact,
  ChatMessage,
  CustomAgent,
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

export interface ResolvedHandoffContext {
  handoff: AgentHandoff;
  sourceMessage?: ChatMessage;
  contextMessages: ChatMessage[];
  overflowRef?: HandoffContentReference;
}

export interface AdapterRunContext {
  task: Task;
  persona?: Persona;
  customAgent?: CustomAgent;
  history: ChatMessage[];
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
  requestApproval: (
    req: Omit<ApprovalRequest, 'id' | 'status' | 'createdAt' | 'resolvedAt'>,
  ) => Promise<boolean>;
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

export interface AgentAdapter {
  readonly kind: AgentKind;
  healthCheck(): Promise<AgentHealth>;
  run(ctx: AdapterRunContext): Promise<void>;
  cancel(taskId: string): Promise<void>;
  steer?(taskId: string, input: AdapterSteerInput): Promise<AdapterSteerResult>;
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
