import {
  partitionTurnSegments,
  stripCodexDirectives,
  type AgentKind,
  type Artifact,
  type ArtifactType,
  type AskQuestionPrompt,
  type ChatMessage,
  type MessageSegment,
  type Persona,
  type StreamingDraft,
  type StreamingToolCall,
  type TranslateDraftInput,
  type TranslateMessageInput,
} from '@l2y/shared';
import {
  FileCode2,
  FileDiff,
  FileJson,
  FileText,
  Image as ImageIcon,
  TerminalSquare,
} from 'lucide-react';
import type { ParsedLocalFileUrl } from '../../localFileUrl.js';
import type { TranslationStatusEntry } from '../../useSession.js';
import type { LocalFilePreviewOutcome } from '../MarkdownContent.js';
import type { ActivePlanLocator } from '../PlanModal.js';
import { stripFallbackQuestionText } from '../QuestionCard.js';
import type { ActiveToolCallLocator } from '../ToolCallModal.js';

export interface ChatTimelineProps {
  messages: ChatMessage[];
  streaming: StreamingDraft | null;
  artifacts: Artifact[];
  busy?: boolean;
  utilityAiConfigured?: boolean;
  translationStatuses?: Record<string, TranslationStatusEntry>;
  onTranslateMessage?: (messageId: string, input: TranslateMessageInput) => Promise<void>;
  onTranslateDraft?: (input: TranslateDraftInput) => Promise<void>;
  onSelectArtifact: (artifact: Artifact) => void;
  onOpenTeamwork?: (convId?: string) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
  onAnswerQuestions?: (content: string, targetAgent?: AgentKind) => Promise<void>;
  onAnswerLiveQuestions?: (content: string, targetAgent?: AgentKind) => Promise<void>;
  onRollbackMessage?: (message: ChatMessage) => Promise<void>;
  onEditMessage?: (message: ChatMessage, content: string) => Promise<void>;
  jumpToTurnRequest?: { turnId: string; seq: number };
  workspacePath?: string;
  persona?: Persona;
  dark: boolean;
}

export function seconds(ms: number) {
  return `${Math.max(0, ms / 1000).toFixed(1)}s`;
}

const SAFE_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function isInlineImageArtifact(artifact?: Artifact): boolean {
  const mime = artifact?.mimeType?.split(';')[0]?.trim().toLowerCase();
  return Boolean(mime && SAFE_INLINE_IMAGE_MIMES.has(mime));
}

export function artifactIcon(type: ArtifactType, mimeType?: string) {
  switch (type) {
    case 'git_diff':
      return FileDiff;
    case 'command_log':
      return TerminalSquare;
    case 'structured_json':
      return FileJson;
    case 'file_snapshot':
      return FileCode2;
    case 'uploaded_file':
      return mimeType?.startsWith('image/') ? ImageIcon : FileText;
    case 'generated_image':
      return ImageIcon;
    case 'markdown_report':
    default:
      return FileText;
  }
}

export function agentLabel(agent: string): string {
  if (agent === 'codex') return 'Codex';
  if (agent === 'agy') return 'Agy';
  if (agent === 'external') return '外部 AI';
  return '个人助手';
}

export function toolStatusLabel(status: string): string {
  if (status === 'running') return '运行中';
  if (status === 'completed') return '已完成';
  if (status === 'error') return '出错';
  return status;
}

export type TraceViewMode = 'translated' | 'original' | 'bilingual';

export function cleanAgentText(
  content: string,
  agent?: AgentKind,
  questions?: AskQuestionPrompt,
): string {
  const withoutDirectives = agent === 'codex' ? stripCodexDirectives(content) : content;
  return questions ? stripFallbackQuestionText(withoutDirectives, questions) : withoutDirectives;
}

export function resolveCopyableAnswerText(msg: ChatMessage, replyTarget?: AgentKind): string {
  const rawFallback = replyTarget === 'codex' ? stripCodexDirectives(msg.content) : msg.content;
  if (!msg.segments?.length) return rawFallback;
  const partitioned = partitionTurnSegments(msg.segments, {
    collapseProcess: true,
    cleanText: (text) => cleanAgentText(text, replyTarget, msg.questions),
  });
  if (partitioned.processSegments.length > 0 && partitioned.finalText) {
    return partitioned.finalText;
  }
  return rawFallback;
}

export function scrollContainerToAsync(
  scroller: HTMLElement,
  options: ScrollToOptions,
): Promise<void> {
  const result = scroller.scrollTo(options) as unknown;
  if (result instanceof Promise) {
    return result as Promise<void>;
  }
  if (options.behavior !== 'smooth') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timeoutId: number | undefined;
    const finish = () => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      scroller.removeEventListener('scrollend', finish);
      scroller.removeEventListener('scroll', onScroll);
      resolve();
    };
    const onScroll = () => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      timeoutId = window.setTimeout(finish, 100);
    };
    scroller.addEventListener('scrollend', finish, { once: true });
    scroller.addEventListener('scroll', onScroll, { passive: true });
    timeoutId = window.setTimeout(finish, 100);
  });
}

export function checkScrollTargetGroupSupport(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('scroll-target-group: auto')
  );
}

export function resolveActivePlanData(
  activePlan: ActivePlanLocator,
  messages: ChatMessage[],
  streaming: StreamingDraft | null,
) {
  let resolvedMsgId = activePlan.messageId;
  let resolvedPlan = activePlan.fallbackPlan;
  let resolvedTranslated = activePlan.fallbackTranslatedPlan;

  if (resolvedMsgId) {
    const msg = messages.find((m) => m.id === resolvedMsgId);
    const seg = msg?.segments?.find(
      (s): s is Extract<MessageSegment, { type: 'plan_exit' }> =>
        s.type === 'plan_exit' && s.toolCallId === activePlan.toolCallId,
    );
    if (seg) {
      resolvedPlan = seg.plan;
      resolvedTranslated = seg.translatedPlan;
    }
  } else {
    const draftSeg =
      !activePlan.taskId || streaming?.taskId === activePlan.taskId
        ? streaming?.segments?.find(
            (s): s is Extract<MessageSegment, { type: 'plan_exit' }> =>
              s.type === 'plan_exit' && s.toolCallId === activePlan.toolCallId,
          )
        : undefined;
    if (draftSeg) {
      resolvedPlan = draftSeg.plan;
      resolvedTranslated = draftSeg.translatedPlan;
    } else {
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (activePlan.taskId && msg.taskId && msg.taskId !== activePlan.taskId) continue;
        const seg = msg.segments?.find(
          (s): s is Extract<MessageSegment, { type: 'plan_exit' }> =>
            s.type === 'plan_exit' && s.toolCallId === activePlan.toolCallId,
        );
        if (seg) {
          resolvedMsgId = msg.id;
          resolvedPlan = seg.plan;
          resolvedTranslated = seg.translatedPlan;
          break;
        }
      }
    }
  }

  return { resolvedMsgId, resolvedPlan, resolvedTranslated };
}

export function resolveActiveToolCallData(
  activeToolCall: ActiveToolCallLocator,
  messages: ChatMessage[],
  streaming: StreamingDraft | null,
): StreamingToolCall {
  const findToolCallInMsg = (msg: ChatMessage): StreamingToolCall | undefined => {
    for (const seg of msg.segments ?? []) {
      if (seg.type !== 'tools') continue;
      const found = seg.calls.find((c) => c.toolCallId === activeToolCall.toolCallId);
      if (found) return found;
    }
    return msg.toolCalls?.find((c) => c.toolCallId === activeToolCall.toolCallId);
  };

  if (activeToolCall.messageId) {
    const msg = messages.find((m) => m.id === activeToolCall.messageId);
    const found = msg ? findToolCallInMsg(msg) : undefined;
    if (found) return found;
    return activeToolCall.fallback;
  }

  let foundInDraft: StreamingToolCall | undefined;
  if (!activeToolCall.taskId || streaming?.taskId === activeToolCall.taskId) {
    for (const seg of streaming?.segments ?? []) {
      if (seg.type !== 'tools') continue;
      const match = seg.calls.find((c) => c.toolCallId === activeToolCall.toolCallId);
      if (match) {
        foundInDraft = match;
        break;
      }
    }
    if (!foundInDraft) {
      foundInDraft = streaming?.toolCalls.find(
        (c) => c.toolCallId === activeToolCall.toolCallId,
      );
    }
  }
  if (foundInDraft) return foundInDraft;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (activeToolCall.taskId && msg.taskId && msg.taskId !== activeToolCall.taskId) continue;
    const found = findToolCallInMsg(msg);
    if (found) return found;
  }

  return activeToolCall.fallback;
}
