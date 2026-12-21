import { useCallback, useEffect, useRef, useState } from 'react';
import {
  advanceDraft,
  advanceLiveStreamSpeedState,
  computeLiveSpeedReading,
  createLiveStreamSpeedState,
  startDraft,
  type LiveSpeedReading,
  type LiveStreamSpeedState,
} from '@l2y/shared';
import type {
  AgentKind,
  ApprovalRequest,
  Artifact,
  BtwState,
  ChatMessage,
  PausedHandoff,
  QueuedMessage,
  Room,
  RoomStreamEvent,
  StreamingDraft,
  TeamworkSnapshot,
} from '@l2y/shared';
import {
  getRoomTeamwork,
  listArtifacts,
  listMessages,
  listPausedHandoffs,
  listPendingApprovals,
  listQueuedMessages,
  subscribeRoomEvents,
} from './api/client.js';
import { playNotificationSound } from './sound.js';

export interface SessionOutcome {
  kind: 'completed' | 'failed';
  at: number;
  agent?: AgentKind;
}

export interface TranslationStatusEntry {
  status: 'running' | 'done' | 'error';
  error?: string;
}

function updateDraft(prev: StreamingDraft | null, evt: RoomStreamEvent, now: number): StreamingDraft | null {
  if (evt.type === 'task_updated') {
    const { id, status } = evt.task;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      return prev?.taskId === id ? null : prev;
    }
    if (prev?.taskId !== id) return startDraft(evt.task);
    return {
      ...prev,
      status,
      ...(status === 'running' && prev.status === 'waiting_approval' ? { statusDetail: undefined } : {}),
    };
  }
  if (evt.type !== 'agent_event' || !prev || prev.taskId !== evt.taskId) return prev;
  return advanceDraft(prev, evt.event, now);
}

export function useSession(
  id: string | undefined,
  onRoom: (room: Room) => void,
  onError: (err: Error) => void,
  soundEnabled = true,
) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const [pausedHandoffs, setPausedHandoffs] = useState<PausedHandoff[]>([]);
  const [btw, setBtw] = useState<BtwState | null>(null);
  const [btwThreads, setBtwThreads] = useState<BtwState[]>([]);
  const [teamwork, setTeamwork] = useState<TeamworkSnapshot | null>(null);
  const [streaming, setStreaming] = useState<StreamingDraft | null>(null);
  const [translationStatuses, setTranslationStatuses] = useState<Record<string, TranslationStatusEntry>>({});
  const [lastOutcome, setLastOutcome] = useState<SessionOutcome | null>(null);
  const [taskUpdateSeq, setTaskUpdateSeq] = useState(0);
  const [usageUpdateSeq, setUsageUpdateSeq] = useState(0);
  const [shareUpdateSeq, setShareUpdateSeq] = useState(0);
  const [liveSpeed, setLiveSpeed] = useState<LiveSpeedReading | null>(null);
  const [loaded, setLoaded] = useState(!id);
  const [connected, setConnected] = useState(!id);
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const queuedCountRef = useRef(0);
  queuedCountRef.current = queuedMessages.length;
  const generationRef = useRef(0);
  const activeIdRef = useRef(id);
  activeIdRef.current = id;
  const liveSpeedRef = useRef<LiveStreamSpeedState | null>(null);

  const syncLiveSpeed = useCallback((nextState: LiveStreamSpeedState | null, now: number) => {
    liveSpeedRef.current = nextState;
    const nextReading = computeLiveSpeedReading(nextState, now);
    setLiveSpeed((prev) => {
      if (!prev && !nextReading) return prev;
      if (
        prev
        && nextReading
        && prev.taskId === nextReading.taskId
        && prev.agent === nextReading.agent
        && prev.speedTokPerSec === nextReading.speedTokPerSec
        && prev.isEstimate === nextReading.isEstimate
      ) {
        return prev;
      }
      return nextReading;
    });
  }, []);

  const refreshPausedHandoffs = useCallback(async () => {
    const roomId = activeIdRef.current;
    if (!roomId) return;
    const reqGen = generationRef.current;
    const paused = await listPausedHandoffs(roomId);
    if (reqGen !== generationRef.current || activeIdRef.current !== roomId) return;
    setPausedHandoffs(paused);
  }, []);

  const refreshTeamwork = useCallback(async () => {
    const roomId = activeIdRef.current;
    if (!roomId) return;
    const reqGen = generationRef.current;
    try {
      const snapshot = await getRoomTeamwork(roomId);
      if (reqGen !== generationRef.current || activeIdRef.current !== roomId) return;
      setTeamwork(snapshot);
    } catch {
      // Teamwork endpoint may be disabled (403) or unavailable.
    }
  }, []);

  useEffect(() => {
    setLastOutcome(null);
    setTaskUpdateSeq(0);
    setUsageUpdateSeq(0);
    syncLiveSpeed(null, Date.now());
    setTranslationStatuses({});
    setPausedHandoffs([]);
    setBtw(null);
    setBtwThreads([]);
    setTeamwork(null);
    generationRef.current += 1;
    if (!id) {
      setQueuedMessages([]);
      return;
    }
    let pending: RoomStreamEvent[] | undefined;
    const notifiedApprovals = new Set<string>();
    const notifiedQuestions = new Set<string>();
    const notifiedTasks = new Set<string>();
    const outcomeTasks = new Set<string>();

    function apply(evt: RoomStreamEvent) {
      if (evt.type === 'message_created') {
        setMessages((prev) => prev.some((m) => m.id === evt.message.id) ? prev : [...prev, evt.message]);
        if (!evt.keepStreaming) {
          setStreaming((prev) => prev?.taskId === evt.message.taskId ? null : prev);
          if (evt.message.taskId && liveSpeedRef.current?.taskId === evt.message.taskId) {
            syncLiveSpeed(null, Date.now());
          }
        }
      } else if (evt.type === 'message_updated') {
        setMessages((prev) => prev.map((m) => (m.id === evt.message.id ? evt.message : m)));
      } else if (evt.type === 'messages_truncated') {
        const removed = new Set(evt.removedIds);
        setMessages((prev) => prev.filter((m) => !removed.has(m.id)));
      } else if (evt.type === 'artifact_created') {
        setArtifacts((prev) => prev.some((a) => a.id === evt.artifact.id) ? prev : [evt.artifact, ...prev]);
      } else if (evt.type === 'approval_requested') {
        setApprovals((prev) => prev.some((a) => a.id === evt.approval.id) ? prev : [...prev, evt.approval]);
        if (soundEnabledRef.current && !notifiedApprovals.has(evt.approval.id)) {
          notifiedApprovals.add(evt.approval.id);
          playNotificationSound('approval');
        }
      } else if (evt.type === 'approval_resolved') {
        notifiedApprovals.delete(evt.approval.id);
        setApprovals((prev) => prev.filter((a) => a.id !== evt.approval.id));
      } else if (evt.type === 'queue_updated') {
        setQueuedMessages(evt.queuedMessages);
      } else if (evt.type === 'handoffs_updated') {
        setPausedHandoffs(evt.paused);
      } else if (evt.type === 'share_updated') {
        setShareUpdateSeq((s) => s + 1);
      }
    }

    const unsubscribe = subscribeRoomEvents(id, (evt) => {
      if (evt.type === 'connected') {
        setConnected(true);
        setStreaming(evt.draft ?? null);
        if (evt.draft) {
          const now = Date.now();
          const runningToolIds = evt.draft.toolCalls
            .filter((call) => call.status === 'running')
            .map((call) => call.toolCallId);
          syncLiveSpeed(
            createLiveStreamSpeedState(evt.draft.taskId, evt.draft.agent, now, evt.draft.telemetry, {
              pendingApproval: evt.draft.status === 'waiting_approval',
              runningToolIds,
            }),
            now,
          );
        } else {
          syncLiveSpeed(null, Date.now());
        }
        setBtw(evt.btw ?? null);
        setBtwThreads(evt.btwThreads ?? (evt.btw ? [evt.btw] : []));
        if (evt.teamwork) {
          setTeamwork(evt.teamwork);
        }
        if (evt.queuedMessages) {
          setQueuedMessages(evt.queuedMessages);
        }
        // Subscribe first. Replay changes that raced the history fetch on connect or reconnect.
        const request = ++generationRef.current;
        pending = [];
        void Promise.all([
          listMessages(id),
          listArtifacts(id),
          listPendingApprovals(id),
          listQueuedMessages(id),
          listPausedHandoffs(id),
          getRoomTeamwork(id).catch(() => null),
        ])
          .then(([history, files, approvals, queued, paused, tw]) => {
            if (request !== generationRef.current) return;
            setMessages(history);
            setArtifacts(files);
            setApprovals(approvals);
            setQueuedMessages(queued);
            setPausedHandoffs(paused);
            if (tw) setTeamwork(tw);
          })
          .catch((err: Error) => { if (request === generationRef.current) onError(err); })
          .finally(() => {
            if (request !== generationRef.current) return;
            pending?.forEach(apply);
            pending = undefined;
            setLoaded(true);
          });
      } else if (evt.type === 'room_updated') {
        onRoom(evt.room);
      } else if (evt.type === 'translation_status') {
        setTranslationStatuses((prev) => {
          if (evt.status === 'done') {
            if (!(evt.key in prev)) return prev;
            const next = { ...prev };
            delete next[evt.key];
            return next;
          }
          return {
            ...prev,
            [evt.key]: { status: evt.status, error: evt.error },
          };
        });
      } else if (evt.type === 'draft_updated') {
        setStreaming(evt.draft);
      } else if (evt.type === 'btw_updated') {
        setBtw(evt.btw);
        setBtwThreads(evt.btwThreads ?? (evt.btw ? [evt.btw] : []));
      } else if (evt.type === 'teamwork_updated') {
        setTeamwork(evt.snapshot);
      } else if (evt.type === 'agent_event' || evt.type === 'task_updated') {
        const now = Date.now();
        if (evt.type === 'agent_event') {
          if (evt.event.type === 'usage_updated' || evt.event.type === 'telemetry_updated') {
            setUsageUpdateSeq((n) => n + 1);
          }
          if (evt.event.type === 'completed' || evt.event.type === 'failed') {
            if (!outcomeTasks.has(evt.taskId)) {
              outcomeTasks.add(evt.taskId);
              setLastOutcome({
                kind: evt.event.type,
                at: now,
                agent: evt.agent,
              });
            }
          }
          if (
            evt.event.type === 'completed'
            || evt.event.type === 'failed'
          ) {
            if (liveSpeedRef.current?.taskId === evt.taskId) {
              syncLiveSpeed(null, now);
            }
          } else {
            const baseState =
              liveSpeedRef.current && liveSpeedRef.current.taskId === evt.taskId
                ? liveSpeedRef.current
                : createLiveStreamSpeedState(evt.taskId, evt.agent, now);
            const nextState = advanceLiveStreamSpeedState(baseState, evt.event, now);
            if (
              evt.event.type === 'usage_updated'
              || evt.event.type === 'telemetry_updated'
              || evt.event.type === 'tool_start'
              || evt.event.type === 'tool_end'
              || evt.event.type === 'status'
            ) {
              syncLiveSpeed(nextState, now);
            } else {
              liveSpeedRef.current = nextState;
            }
          }
          if (soundEnabledRef.current) {
            if (evt.event.type === 'questions_asked') {
              const key = `${evt.taskId}:${evt.event.prompt.toolCallId}`;
              if (!notifiedQuestions.has(key)) {
                notifiedQuestions.add(key);
                playNotificationSound('question');
              }
            } else if (
              (evt.event.type === 'failed' || (evt.event.type === 'completed' && queuedCountRef.current === 0)) &&
              document.hidden &&
              !notifiedTasks.has(evt.taskId)
            ) {
              notifiedTasks.add(evt.taskId);
              playNotificationSound(evt.event.type === 'failed' ? 'error' : 'done');
            }
          }
        } else {
          if (
            (evt.task.status === 'completed' || evt.task.status === 'failed') &&
            !outcomeTasks.has(evt.task.id)
          ) {
            outcomeTasks.add(evt.task.id);
            setLastOutcome({
              kind: evt.task.status,
              at: now,
              agent: evt.task.agent,
            });
          }
          if (
            evt.task.status === 'completed'
            || evt.task.status === 'failed'
            || evt.task.status === 'cancelled'
          ) {
            if (liveSpeedRef.current?.taskId === evt.task.id) {
              syncLiveSpeed(null, now);
            }
          } else if (!liveSpeedRef.current || liveSpeedRef.current.taskId !== evt.task.id) {
            syncLiveSpeed(
              createLiveStreamSpeedState(evt.task.id, evt.task.agent, now, evt.task.telemetry, {
                pendingApproval: evt.task.status === 'waiting_approval',
              }),
              now,
            );
          } else {
            syncLiveSpeed(
              advanceLiveStreamSpeedState(
                liveSpeedRef.current,
                { type: 'status', status: evt.task.status },
                now,
              ),
              now,
            );
          }
          setTaskUpdateSeq((n) => n + 1);
          setUsageUpdateSeq((n) => n + 1);
        }
        setStreaming((prev) => updateDraft(prev, evt, now));
      } else if (pending) pending.push(evt);
      else apply(evt);
    }, () => setConnected(false));
    return () => {
      generationRef.current += 1;
      unsubscribe();
    };
  }, [id, onRoom, onError, syncLiveSpeed]);

  const activeStreamingTaskId = streaming?.taskId;
  useEffect(() => {
    if (!activeStreamingTaskId) return;
    const timer = window.setInterval(() => {
      if (liveSpeedRef.current?.taskId === activeStreamingTaskId) {
        syncLiveSpeed(liveSpeedRef.current, Date.now());
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [activeStreamingTaskId, syncLiveSpeed]);

  return {
    messages,
    artifacts,
    approvals,
    queuedMessages,
    pausedHandoffs,
    btw,
    btwThreads,
    teamwork,
    refreshTeamwork,
    refreshPausedHandoffs,
    streaming,
    translationStatuses,
    connected,
    loaded,
    lastOutcome,
    taskUpdateSeq,
    usageUpdateSeq,
    shareUpdateSeq,
    liveSpeed,
  };
}
