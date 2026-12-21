import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { AgentKind, Artifact, BtwState, ChatMessage, Room } from '@l2y/shared';
import {
  askBtw,
  cancelBtw,
  cancelTask,
  deleteQueuedMessage,
  discardPausedHandoff,
  dismissBtw,
  editAndResendMessage,
  enqueueMessage,
  getWorkbenchLocalFile,
  isWorkbenchFilePreviewable,
  promoteBtw,
  resumePausedHandoff,
  rollbackMessage,
  sendQueuedMessageNow,
  stopRoomTeamworkSession,
  updateQueuedMessage,
  uploadRoomFiles,
  type ApiRequestError,
} from '../api/client.js';
import type { LocalFilePreviewOutcome } from '../components/MarkdownContent.js';
import { resolveBtwThreadTitle } from '../components/workbench/SideQuestionPane.js';
import type { WorkbenchOpenRequest } from '../components/workbench/WorkbenchSidebar.js';
import type { ParsedLocalFileUrl } from '../localFileUrl.js';

interface UseSessionHandlersParams {
  room?: Room;
  workspacePath: string;
  btwThreads: BtwState[];
  workbenchMaximized: boolean;
  onEnsureRoom: (preferredAgent?: AgentKind) => Promise<Room>;
  onPromoteRoom: (promoted: Room, preferredAgent?: AgentKind) => void;
  onOpenWorkbench: () => void;
  onExitWorkbenchMaximize: () => void;
  onSelectAgent: (agent: AgentKind) => void;
  onError: (error: Error) => void;
  refreshPausedHandoffs: () => Promise<void>;
  setWorkbenchOpenRequest: Dispatch<SetStateAction<WorkbenchOpenRequest | null>>;
  setJumpToTurnRequest: Dispatch<SetStateAction<{ turnId: string; seq: number } | undefined>>;
  setRestoreDraft: Dispatch<
    SetStateAction<{ id: number; content: string; artifactIds: string[] } | undefined>
  >;
}

export function useSessionHandlers({
  room,
  workspacePath,
  btwThreads,
  workbenchMaximized,
  onEnsureRoom,
  onPromoteRoom,
  onOpenWorkbench,
  onExitWorkbenchMaximize,
  onSelectAgent,
  onError,
  refreshPausedHandoffs,
  setWorkbenchOpenRequest,
  setJumpToTurnRequest,
  setRestoreDraft,
}: UseSessionHandlersParams) {
  const [handoffActing, setHandoffActing] = useState(false);
  const workbenchRequestSeqRef = useRef(0);

  const handleAskBtw = useCallback(
    async (question: string, targetAgent: AgentKind, threadId?: string): Promise<BtwState> => {
      try {
        const targetRoom = room ?? (await onEnsureRoom(targetAgent));
        const created = await askBtw(targetRoom.id, {
          question,
          targetAgent,
          ...(threadId ? { threadId } : {}),
        });
        onOpenWorkbench();
        if (room && room.id === targetRoom.id) {
          const seq = ++workbenchRequestSeqRef.current;
          setWorkbenchOpenRequest({
            seq,
            kind: 'btw',
            btwThreadId: created.id,
            title: resolveBtwThreadTitle(created),
          });
        }
        return created;
      } catch (err) {
        onError(err as Error);
        throw err;
      }
    },
    [room, onEnsureRoom, onOpenWorkbench, onError, setWorkbenchOpenRequest],
  );

  const handleOpenArtifact = useCallback(
    (artifact: Artifact) => {
      onOpenWorkbench();
      const seq = ++workbenchRequestSeqRef.current;
      setWorkbenchOpenRequest({
        seq,
        kind: 'artifacts',
        artifactId: artifact.id,
      });
    },
    [onOpenWorkbench, setWorkbenchOpenRequest],
  );

  const handleOpenTeamwork = useCallback(
    (agentId?: string) => {
      onOpenWorkbench();
      const seq = ++workbenchRequestSeqRef.current;
      setWorkbenchOpenRequest({
        seq,
        kind: 'teamwork',
        ...(agentId ? { teamworkAgentId: agentId } : {}),
      });
    },
    [onOpenWorkbench, setWorkbenchOpenRequest],
  );

  const handleStopTeamworkSession = room
    ? async () => {
        try {
          await stopRoomTeamworkSession(room.id);
        } catch (err) {
          onError(err as Error);
        }
      }
    : undefined;

  const handlePreviewLocalFile = useCallback(
    async (file: ParsedLocalFileUrl): Promise<LocalFilePreviewOutcome> => {
      try {
        const payload = await getWorkbenchLocalFile(
          file.filePath,
          workspacePath.trim() || undefined,
        );
        if (!isWorkbenchFilePreviewable(payload)) {
          return { status: 'fallback', reason: 'not_previewable' };
        }
        onOpenWorkbench();
        const seq = ++workbenchRequestSeqRef.current;
        setWorkbenchOpenRequest({
          seq,
          kind: 'file',
          filePath: payload.path,
          line: file.line,
          endLine: file.endLine,
          payload,
        });
        return { status: 'previewed' };
      } catch (err) {
        const apiErr = err as ApiRequestError;
        if (apiErr.code === 'IS_DIRECTORY') {
          return { status: 'fallback', reason: 'directory' };
        }
        return {
          status: 'error',
          code: apiErr.code,
          statusCode: apiErr.status,
          message: apiErr.message,
        };
      }
    },
    [workspacePath, onOpenWorkbench, setWorkbenchOpenRequest],
  );

  async function runHandoffAction<T>(fn: () => Promise<T>): Promise<T | undefined> {
    if (handoffActing) return undefined;
    setHandoffActing(true);
    try {
      return await fn();
    } catch (err) {
      onError(err as Error);
      return undefined;
    } finally {
      setHandoffActing(false);
    }
  }

  const handleResumeHandoff = (sourceTaskId: string) => {
    if (!room) return;
    void runHandoffAction(async () => {
      await resumePausedHandoff(room.id, sourceTaskId);
      await refreshPausedHandoffs();
    });
  };

  const handleDiscardHandoff = (sourceTaskId: string) => {
    if (!room) return;
    void runHandoffAction(async () => {
      await discardPausedHandoff(room.id, sourceTaskId);
      await refreshPausedHandoffs();
    });
  };

  const handleAnswerLiveQuestions = room
    ? async (content: string, targetAgent?: AgentKind) => {
        try {
          const res = await enqueueMessage(room.id, {
            content,
            targetAgent,
            inputArtifactIds: [],
          });
          if (res.queued) {
            await sendQueuedMessageNow(room.id, res.queuedMessage.id);
          }
          if (targetAgent) {
            onSelectAgent(targetAgent);
          }
        } catch (err) {
          onError(err as Error);
          throw err;
        }
      }
    : undefined;

  const handleRollbackMessage = room
    ? async (msg: ChatMessage) => {
        try {
          const res = await rollbackMessage(room.id, msg.id);
          setRestoreDraft({
            id: Date.now(),
            content: res.message.content,
            artifactIds: res.message.artifactIds,
          });
          if (res.message.targetAgent) {
            onSelectAgent(res.message.targetAgent);
          }
        } catch (err) {
          onError(err as Error);
        }
      }
    : undefined;

  const handleEditMessage = room
    ? async (msg: ChatMessage, nextContent: string) => {
        try {
          await editAndResendMessage(room.id, msg.id, {
            content: nextContent,
            targetAgent: msg.targetAgent,
          });
        } catch (err) {
          onError(err as Error);
          throw err;
        }
      }
    : undefined;

  const handleEnqueue = room
    ? async (
        content: string,
        targetAgent: AgentKind | undefined,
        inputArtifactIds: string[],
        files: File[],
      ) => {
        try {
          let uploadedIds: string[] = [];
          if (files.length > 0) {
            const uploaded = await uploadRoomFiles(room.id, files);
            uploadedIds = uploaded.map((a) => a.id);
          }
          await enqueueMessage(room.id, {
            content,
            targetAgent,
            inputArtifactIds: [...inputArtifactIds, ...uploadedIds],
          });
          if (targetAgent) {
            onSelectAgent(targetAgent);
          }
        } catch (err) {
          onError(err as Error);
          throw err;
        }
      }
    : undefined;

  const handleSendQueuedNow = room
    ? async (queuedId: string) => {
        try {
          await sendQueuedMessageNow(room.id, queuedId);
        } catch (err) {
          onError(err as Error);
          throw err;
        }
      }
    : undefined;

  const handleEditQueued = room
    ? async (queuedId: string, content: string) => {
        try {
          await updateQueuedMessage(room.id, queuedId, { content });
        } catch (err) {
          onError(err as Error);
          throw err;
        }
      }
    : undefined;

  const handleDeleteQueued = room
    ? async (queuedId: string) => {
        try {
          await deleteQueuedMessage(room.id, queuedId);
        } catch (err) {
          onError(err as Error);
          throw err;
        }
      }
    : undefined;

  const handleCancelBtw = room
    ? async (threadId?: string) => {
        try {
          await cancelBtw(room.id, threadId);
        } catch (err) {
          onError(err as Error);
        }
      }
    : undefined;

  const handleDismissBtw = room
    ? async (threadId?: string) => {
        try {
          await dismissBtw(room.id, threadId);
        } catch (err) {
          onError(err as Error);
        }
      }
    : undefined;

  const handlePromoteBtw = room
    ? async (threadId: string) => {
        try {
          const targetThread = btwThreads.find((item) => item.id === threadId);
          const promoted = await promoteBtw(room.id, threadId);
          onPromoteRoom(promoted, targetThread?.agent);
        } catch (err) {
          onError(err as Error);
        }
      }
    : undefined;

  const handleCancelTask = (taskId: string) => {
    if (!room) return undefined;
    return async () => {
      await cancelTask(room.id, taskId).catch(onError);
    };
  };

  const handleSendArtifactToAgent = (artifact: Artifact, targetAgent?: AgentKind) => {
    if (workbenchMaximized) {
      onExitWorkbenchMaximize();
    }
    if (targetAgent) onSelectAgent(targetAgent);
    setRestoreDraft({
      id: Date.now(),
      content: `请查看并处理附件「${artifact.title}」：`,
      artifactIds: [artifact.id],
    });
  };

  const handleShowAnchor = (messageId: string) => {
    if (workbenchMaximized) {
      onExitWorkbenchMaximize();
    }
    setJumpToTurnRequest((prev) => ({
      turnId: messageId,
      seq: (prev?.seq ?? 0) + 1,
    }));
  };

  const handleInsertToMainChat = (text: string, agent: AgentKind) => {
    if (workbenchMaximized) {
      onExitWorkbenchMaximize();
    }
    onSelectAgent(agent);
    setRestoreDraft({
      id: Date.now(),
      content: text,
      artifactIds: [],
    });
  };

  return {
    handoffActing,
    setHandoffActing,
    handleAskBtw,
    handleOpenArtifact,
    handleOpenTeamwork,
    handleStopTeamworkSession,
    handlePreviewLocalFile,
    handleResumeHandoff,
    handleDiscardHandoff,
    handleAnswerLiveQuestions,
    handleRollbackMessage,
    handleEditMessage,
    handleEnqueue,
    handleSendQueuedNow,
    handleEditQueued,
    handleDeleteQueued,
    handleCancelBtw,
    handleDismissBtw,
    handlePromoteBtw,
    handleCancelTask,
    handleSendArtifactToAgent,
    handleShowAnchor,
    handleInsertToMainChat,
  };
}
