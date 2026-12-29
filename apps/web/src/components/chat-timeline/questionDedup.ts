import type { AskQuestionPrompt, ChatMessage, StreamingDraft } from '@l2y/shared';

export function isUniqueQuestionToolCallId(toolCallId?: string): toolCallId is string {
  return Boolean(
    toolCallId && toolCallId !== 'ask_question' && toolCallId !== 'codex_ask_question',
  );
}

export interface QuestionOwnerLookup {
  readonly ownerByToolCallId: ReadonlyMap<string, string>;
  forMessage: (msg: Pick<ChatMessage, 'id' | 'questions'>) => AskQuestionPrompt | undefined;
  forDraft: (draft: StreamingDraft) => StreamingDraft;
}

/**
 * Ensures a unique `ask_question` toolCallId is only rendered on the original
 * assistant message that asked it, suppressing stale replays across pooled turns.
 */
export function buildPrimaryQuestionOwnerMap(
  messages: ReadonlyArray<Pick<ChatMessage, 'id' | 'questions'>>,
): QuestionOwnerLookup {
  const ownerByToolCallId = new Map<string, string>();
  for (const msg of messages) {
    const id = msg.questions?.toolCallId;
    if (isUniqueQuestionToolCallId(id) && !ownerByToolCallId.has(id)) {
      ownerByToolCallId.set(id, msg.id);
    }
  }

  return {
    ownerByToolCallId,
    forMessage(msg) {
      const prompt = msg.questions;
      if (!prompt) return undefined;
      if (!isUniqueQuestionToolCallId(prompt.toolCallId)) return prompt;
      return ownerByToolCallId.get(prompt.toolCallId) === msg.id ? prompt : undefined;
    },
    forDraft(draft) {
      const prompt = draft.questions;
      if (!prompt || !isUniqueQuestionToolCallId(prompt.toolCallId)) return draft;
      if (!ownerByToolCallId.has(prompt.toolCallId)) return draft;
      return { ...draft, questions: undefined };
    },
  };
}
