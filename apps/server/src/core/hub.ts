import type {
  AgentHandoff,
  AgentKind,
  ApprovalRequest,
  AskBtwInput,
  BtwState,
  ChatMessage,
  EditMessageInput,
  PluginAgent,
  QueuedMessage,
  Room,
  SendMessageInput,
  StreamingDraft,
  Task,
  TranslateDraftInput,
  TranslateMessageInput,
  UpdateQueuedMessageInput,
} from '@l2y/shared';
import type { AdapterRegistry } from '../adapters/types.js';
import type { Repositories } from '../db/repos.js';
import type { AgyQuotaGuard } from './agy-quota-guard.js';
import type { ApprovalGate } from './approvals.js';
import type { ArtifactStore } from './artifacts.js';
import { Continuations } from './collab/continuations.js';
import type { RoomEventBus } from './events.js';
import { askBtwOp, getBtwStateOp, listBtwThreadsOp } from './hub/btw.js';
import { cancelBtwOp, dismissBtwOp, promoteBtwOp } from './hub/btw-promote.js';
import { advanceRoomOp, dispatchHandoffTaskOp, resumeHandoffOp } from './hub/handoffs.js';
import {
  cancelTaskOp,
  clearRoomExternalWakesOp,
  dispatchMessageOp,
  editAndResendMessageOp,
  getHookTokenOp,
  handleCodexHookOp,
  ingestExternalMessageOp,
  resolveExternalTargetOp,
  rollbackMessageOp,
  verifyHookTokenOp,
} from './hub/messaging-and-hooks.js';
import {
  deleteQueuedMessageOp,
  enqueueMessageOp,
  listQueuedMessagesOp,
  sendQueuedMessageNowOp,
  updateQueuedMessageOp,
} from './hub/queue-and-steer.js';
import {
  generateRoomTitleOp,
  translateDraftOp,
  translateMessageOp,
} from './hub/translations.js';
import {
  formatTaskError,
  getDraftOp,
  isRoomBusyOp,
  resolvePluginAgentTargetOp,
  resolveTargetAgentOp,
  type HubContext,
  type SendQueuedNowResult,
} from './hub/types.js';
import type { SafetyGuardService } from './safety-engine.js';
import type { UtilityAiService } from './utility-ai.js';

export type { SendQueuedNowResult };
export { formatTaskError };

export class RoomHub {
  private readonly ctx: HubContext;

  constructor(
    repos: Repositories,
    bus: RoomEventBus,
    approvals: ApprovalGate,
    artifacts: ArtifactStore,
    adapters: AdapterRegistry,
    callbackUrl = 'http://127.0.0.1:4321/internal/hooks/codex',
    maxHandoffsOverride?: number,
    utilityAi?: UtilityAiService,
    safetyGuard?: SafetyGuardService,
    dataDir?: string,
    agyQuotaGuard?: AgyQuotaGuard,
  ) {
    const ctx: HubContext = {
      repos,
      bus,
      approvals,
      artifacts,
      adapters,
      callbackUrl,
      maxHandoffsOverride,
      utilityAi,
      safetyGuard,
      dataDir,
      agyQuotaGuard,
      continuations: new Continuations(repos),
      runningTasks: new Map(),
      roomBtwThreads: new Map(),
      activeRoomIds: new Set(),
      dispatchedHandoffs: new Set(),
      suppressAutoDrainRooms: new Set(),
      sendNowInFlightRooms: new Set(),
      autoTitleInFlightRooms: new Set(),
      pendingExternalWakes: new Map(),
      advanceRoom: (roomId, handoff, uncertain, brake) =>
        advanceRoomOp(ctx, roomId, handoff, uncertain, brake),
    };
    this.ctx = ctx;
  }

  resolveTargetAgent(content: string, explicitTarget?: AgentKind): AgentKind {
    return resolveTargetAgentOp(content, explicitTarget);
  }

  resolvePluginAgentTarget(
    content: string,
    explicitTarget?: AgentKind,
    explicitCustomAgentId?: string,
    room?: Room,
  ): PluginAgent | undefined {
    return resolvePluginAgentTargetOp(this.ctx, content, explicitTarget, explicitCustomAgentId, room);
  }

  verifyHookToken(taskId: string, token: string | undefined): boolean {
    return verifyHookTokenOp(this.ctx, taskId, token);
  }

  getHookToken(taskId: string): string | undefined {
    return getHookTokenOp(this.ctx, taskId);
  }

  async handleCodexHook(taskId: string, eventName: string, payload: Record<string, unknown>) {
    return handleCodexHookOp(this.ctx, taskId, eventName, payload);
  }

  getDraft(roomId: string): StreamingDraft | undefined {
    return getDraftOp(this.ctx, roomId);
  }

  listBtwThreads(roomId: string): BtwState[] {
    return listBtwThreadsOp(this.ctx, roomId);
  }

  getBtwState(roomId: string, threadId?: string): BtwState | null {
    return getBtwStateOp(this.ctx, roomId, threadId);
  }

  cancelBtw(roomId: string, threadId?: string): BtwState | null {
    return cancelBtwOp(this.ctx, roomId, threadId);
  }

  dismissBtw(roomId: string, threadId?: string): void {
    dismissBtwOp(this.ctx, roomId, threadId);
  }

  promoteBtw(roomId: string, threadId: string): Room {
    return promoteBtwOp(this.ctx, roomId, threadId);
  }

  askBtw(roomId: string, input: AskBtwInput): BtwState {
    return askBtwOp(this.ctx, roomId, input);
  }

  hasActiveTasks(): boolean {
    return (
      this.ctx.activeRoomIds.size > 0
      || this.ctx.runningTasks.size > 0
      || [...this.ctx.roomBtwThreads.values()].some((threads) =>
        [...threads.values()].some(({ state }) => state.status === 'running'),
      )
    );
  }

  isRoomBusy(roomId: string): boolean {
    return isRoomBusyOp(this.ctx, roomId);
  }

  approveAllForRoom(roomId: string): ApprovalRequest[] {
    return this.ctx.approvals.approveAllForRoom(roomId);
  }

  listQueuedMessages(roomId: string): QueuedMessage[] {
    return listQueuedMessagesOp(this.ctx, roomId);
  }

  enqueueMessage(
    roomId: string,
    input: SendMessageInput,
  ):
    | { queued: true; queuedMessage: QueuedMessage }
    | { queued: false; userMessage: ChatMessage; task: Task } {
    return enqueueMessageOp(this.ctx, roomId, input);
  }

  updateQueuedMessage(
    roomId: string,
    queuedId: string,
    input: UpdateQueuedMessageInput,
  ): QueuedMessage {
    return updateQueuedMessageOp(this.ctx, roomId, queuedId, input);
  }

  deleteQueuedMessage(roomId: string, queuedId: string): boolean {
    return deleteQueuedMessageOp(this.ctx, roomId, queuedId);
  }

  async sendQueuedMessageNow(
    roomId: string,
    queuedId: string,
  ): Promise<SendQueuedNowResult> {
    return sendQueuedMessageNowOp(this.ctx, roomId, queuedId);
  }

  clearRoomExternalWakes(roomId: string): void {
    clearRoomExternalWakesOp(this.ctx, roomId);
  }

  resolveExternalTarget(
    room: Room,
    content: string,
  ): { targetAgent: AgentKind; pluginAgent?: PluginAgent } | undefined {
    return resolveExternalTargetOp(this.ctx, room, content);
  }

  ingestExternalMessage(
    roomId: string,
    params: {
      shareId: string;
      guestId: string;
      senderName: string;
      senderMeta?: string;
      content: string;
      artifactIds: string[];
    },
  ): {
    message: ChatMessage;
    wakeStatus: 'none' | 'dispatched' | 'queued' | 'paused_limit' | 'disabled';
    targetAgent?: AgentKind;
    task?: Task;
  } {
    return ingestExternalMessageOp(this.ctx, roomId, params);
  }

  dispatchMessage(
    roomId: string,
    input: SendMessageInput,
  ): { userMessage: ChatMessage; task: Task } {
    return dispatchMessageOp(this.ctx, roomId, input);
  }

  rollbackMessage(roomId: string, messageId: string): { message: ChatMessage; removedIds: string[] } {
    return rollbackMessageOp(this.ctx, roomId, messageId);
  }

  editAndResendMessage(
    roomId: string,
    messageId: string,
    input: EditMessageInput,
  ): { removedIds: string[]; userMessage: ChatMessage; task: Task } {
    return editAndResendMessageOp(this.ctx, roomId, messageId, input);
  }

  async cancelTask(taskId: string): Promise<Task | undefined> {
    return cancelTaskOp(this.ctx, taskId);
  }

  resumeHandoff(roomId: string, sourceTaskId: string): Task | undefined {
    return resumeHandoffOp(this.ctx, roomId, sourceTaskId);
  }

  dispatchHandoffTask(roomId: string, handoff: AgentHandoff, resume = false): Task | undefined {
    return dispatchHandoffTaskOp(this.ctx, roomId, handoff, resume);
  }

  async translateMessage(
    roomId: string,
    messageId: string,
    input: TranslateMessageInput,
  ): Promise<ChatMessage> {
    return translateMessageOp(this.ctx, roomId, messageId, input);
  }

  async translateDraft(
    roomId: string,
    input: TranslateDraftInput,
  ): Promise<{ draft?: StreamingDraft; message?: ChatMessage }> {
    return translateDraftOp(this.ctx, roomId, input);
  }

  async generateRoomTitle(roomId: string): Promise<Room> {
    return generateRoomTitleOp(this.ctx, roomId);
  }
}
