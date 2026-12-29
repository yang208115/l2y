import assert from 'node:assert/strict';
import test from 'node:test';
import { stripCodexDirectives } from '@l2y/shared';
import { resolveCopyableText } from '../src/components/chat-timeline/copyText.ts';
import { copyTextToClipboard, nextCopyAnnouncement } from '../src/lib/clipboard.ts';

test('resolveCopyableText trims plain markdown content when segments are absent', () => {
  const result = resolveCopyableText(
    { content: '  # 标题\n\n正文内容 **加粗**  ' },
    (text) => text,
  );
  assert.equal(result, '# 标题\n\n正文内容 **加粗**');
});

test('resolveCopyableText strips Codex directives and returns empty string when nothing remains', () => {
  const onlyDirective = resolveCopyableText(
    { content: '  ::browser-complete{"ok":true}  \n' },
    stripCodexDirectives,
  );
  assert.equal(onlyDirective, '');

  const withBody = resolveCopyableText(
    { content: '正文结论\n::browser-complete{"ok":true}\n' },
    stripCodexDirectives,
  );
  assert.equal(withBody, '正文结论');
});

test('resolveCopyableText returns only final answer when execution process is collapsed', () => {
  const result = resolveCopyableText(
    {
      content: '先查一下文件。\n\n已完成修改，测试全部通过。',
      segments: [
        { type: 'text', content: '先查一下文件。' },
        {
          type: 'tools',
          calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }],
        },
        { type: 'text', content: '已完成修改，测试全部通过。' },
      ],
    },
    (text) => text,
  );
  assert.equal(result, '已完成修改，测试全部通过。');
});

test('resolveCopyableText preserves substantial preceding text with a short closing tail', () => {
  const mainReport = `完整分析报告：${'结论与依据。'.repeat(40)}`;
  const tail = '如需我继续实施 PR1，请告诉我。';
  const result = resolveCopyableText(
    {
      content: `${mainReport}\n\n${tail}`,
      segments: [
        {
          type: 'tools',
          calls: [{ toolCallId: 't1', toolName: 'run_command', status: 'completed' }],
        },
        { type: 'text', content: mainReport },
        { type: 'text', content: tail },
      ],
    },
    (text) => text,
  );
  assert.equal(result, `${mainReport}\n\n${tail}`);
});

test('resolveCopyableText extracts visible text for uncollapsed segments and falls back to content', () => {
  const extracted = resolveCopyableText(
    {
      content: '原始汇总内容',
      segments: [
        { type: 'text', content: '  第一段说明  ' },
        { type: 'text', content: '  第二段说明  ' },
        {
          type: 'tools',
          calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }],
        },
      ],
    },
    (text) => text,
  );
  assert.equal(extracted, '第一段说明\n\n第二段说明');

  const fallback = resolveCopyableText(
    {
      content: '回退正文',
      segments: [
        {
          type: 'tools',
          calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }],
        },
        { type: 'text', content: '   ' },
      ],
    },
    (text) => text,
  );
  assert.equal(fallback, '回退正文');
});

test('copyTextToClipboard handles empty text, clipboard success, and failure without DOM', async () => {
  assert.equal(await copyTextToClipboard(''), false);

  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    let written = '';
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            written = text;
          },
        },
      },
    });
    assert.equal(await copyTextToClipboard('hello world'), true);
    assert.equal(written, 'hello world');

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error('denied');
          },
        },
      },
    });
    assert.equal(await copyTextToClipboard('hello world'), false);
  } finally {
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  }
});

test('nextCopyAnnouncement appends non-breaking space for consecutive identical messages', () => {
  const first = nextCopyAnnouncement('已复制');
  const second = nextCopyAnnouncement('已复制');
  const failed = nextCopyAnnouncement('复制失败');
  const reset = nextCopyAnnouncement('已复制');

  assert.equal(first, '已复制');
  assert.equal(second, '已复制\u00A0');
  assert.equal(failed, '复制失败');
  assert.equal(reset, '已复制');
});
