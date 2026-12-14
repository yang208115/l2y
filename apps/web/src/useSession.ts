import { useEffect, useRef, useState } from 'react';
import { advanceDraft, startDraft } from '@l2y/shared';
import type { ApprovalRequest, Artifact, ChatMessage, Room, RoomStreamEvent, StreamingDraft } from '@l2y/shared';
import { listArtifacts, listMessages, listPendingApprovals, subscribeRoomEvents } from './api/client.js';
import { playNotificationSound } from './sound.js';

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
  const [streaming, setStreaming] = useState<StreamingDraft | null>(null);
  const [loaded, setLoaded] = useState(!id);
  const [connected, setConnected] = useState(!id);
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  useEffect(() => {
    if (!id) return;
    let generation = 0;
    let pending: RoomStreamEvent[] | undefined;
    const notifiedApprovals = new Set<string>();
    const notifiedQuestions = new Set<string>();
    const notifiedTasks = new Set<string>();

    function apply(evt: RoomStreamEvent) {
      if (evt.type === 'message_created') {
        setMessages((prev) => prev.some((m) => m.id === evt.message.id) ? prev : [...prev, evt.message]);
        setStreaming((prev) => prev?.taskId === evt.message.taskId ? null : prev);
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
      }
    }

    const unsubscribe = subscribeRoomEvents(id, (evt) => {
      if (evt.type === 'connected') {
        setConnected(true);
        setStreaming(evt.draft ?? null);
        // Subscribe first. Replay changes that raced the history fetch on connect or reconnect.
        const request = ++generation;
        pending = [];
        void Promise.all([listMessages(id), listArtifacts(id), listPendingApprovals(id)])
          .then(([history, files, approvals]) => {
            if (request !== generation) return;
            setMessages(history);
            setArtifacts(files);
            setApprovals(approvals);
          })
          .catch((err: Error) => { if (request === generation) onError(err); })
          .finally(() => {
            if (request !== generation) return;
            pending?.forEach(apply);
            pending = undefined;
            setLoaded(true);
          });
      } else if (evt.type === 'room_updated') {
        onRoom(evt.room);
      } else if (evt.type === 'agent_event' || evt.type === 'task_updated') {
        if (evt.type === 'agent_event' && soundEnabledRef.current) {
          if (evt.event.type === 'questions_asked') {
            const key = `${evt.taskId}:${evt.event.prompt.toolCallId}`;
            if (!notifiedQuestions.has(key)) {
              notifiedQuestions.add(key);
              playNotificationSound('question');
            }
          } else if (
            (evt.event.type === 'completed' || evt.event.type === 'failed') &&
            document.hidden &&
            !notifiedTasks.has(evt.taskId)
          ) {
            notifiedTasks.add(evt.taskId);
            playNotificationSound(evt.event.type === 'failed' ? 'error' : 'done');
          }
        }
        const now = Date.now();
        setStreaming((prev) => updateDraft(prev, evt, now));
      } else if (pending) pending.push(evt);
      else apply(evt);
    }, () => setConnected(false));
    return () => { generation++; unsubscribe(); };
  }, [id, onRoom, onError]);
  return { messages, artifacts, approvals, streaming, connected, loaded };
}
