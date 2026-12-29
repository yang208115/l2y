import { partitionTurnSegments, type ChatMessage } from '@l2y/shared';

export function resolveCopyableText(
  msg: Pick<ChatMessage, 'content' | 'segments' | 'questions'>,
  cleanText: (text: string) => string,
): string {
  const fallback = cleanText(msg.content).trim();
  if (!msg.segments?.length) return fallback;

  const partitioned = partitionTurnSegments(msg.segments, {
    collapseProcess: true,
    cleanText,
  });
  if (partitioned.processSegments.length > 0 && partitioned.finalText?.trim()) {
    return partitioned.finalText.trim();
  }

  const visibleText = partitioned.visibleSegments
    .filter(({ segment }) => segment.type === 'text')
    .map(({ segment }) => (segment.type === 'text' ? cleanText(segment.content).trim() : ''))
    .filter((text) => text.length > 0)
    .join('\n\n');

  return visibleText || fallback;
}
