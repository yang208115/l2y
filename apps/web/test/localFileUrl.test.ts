import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import {
  markdownUrlTransform,
  normalizeMarkdownLocalFileLinks,
  parseLocalFileUrl,
  type ParsedLocalFileUrl,
} from '../src/localFileUrl.ts';

function renderMarkdownLinks(markdown: string, workspacePath?: string): {
  html: string;
  links: Array<{ href: string | undefined; text: string; parsed: ParsedLocalFileUrl | null }>;
} {
  const normalized = normalizeMarkdownLocalFileLinks(markdown, workspacePath);
  const links: Array<{ href: string | undefined; text: string; parsed: ParsedLocalFileUrl | null }> = [];

  const html = renderToStaticMarkup(
    React.createElement(
      Markdown,
      {
        remarkPlugins: [remarkGfm, remarkMath],
        urlTransform: (url: string, key: string, node: { tagName?: string }) =>
          markdownUrlTransform(url, key, node, workspacePath),
        components: {
          a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
            links.push({
              href,
              text: typeof children === 'string' ? children : React.Children.toArray(children).join(''),
              parsed: parseLocalFileUrl(href, { workspacePath }),
            });
            return React.createElement('a', { href }, children);
          },
        },
      },
      normalized,
    ),
  );

  return { html, links };
}

test('normalizes and renders repro snippet from room d5d5c822-b53f-49c2-bb2b-b2b5e031b815', () => {
  const snippet = [
    '**已修改（2 个文件，均未暂存）**',
    '1. [CharacterCatalog.gd](file:///home/yang/project/Capital Heavy Industries/game/characters/CharacterCatalog.gd#L16-L23)：在 `AVATAR_ENTRIES` 中新增 `&"yunyang"`。',
    '2. [test_main_menu.gd](file:///home/yang/project/Capital Heavy Industries/tests/test_main_menu.gd#L234-L235)：把系统菜单角色列表数量断言改为动态读取。',
    '',
    '- **角色装配层（`game/characters/yunyang/`）**：',
    '  - [YunyangNprAdapter.gd](file:///home/yang/project/Capital Heavy Industries/game/characters/yunyang/YunyangNprAdapter.gd)、[YunyangFacialController.gd](file:///home/yang/project/Capital Heavy Industries/game/characters/yunyang/YunyangFacialController.gd)：隔离资产包依赖。',
  ].join('\n');

  const { html, links } = renderMarkdownLinks(snippet);

  assert.equal(links.length, 4);
  assert.doesNotMatch(html, /\]\(file:\/\//);

  assert.equal(
    links[0]?.parsed?.filePath,
    '/home/yang/project/Capital Heavy Industries/game/characters/CharacterCatalog.gd',
  );
  assert.equal(links[0]?.parsed?.line, 16);
  assert.equal(links[0]?.parsed?.endLine, 23);

  assert.equal(
    links[1]?.parsed?.filePath,
    '/home/yang/project/Capital Heavy Industries/tests/test_main_menu.gd',
  );
  assert.equal(links[1]?.parsed?.line, 234);
  assert.equal(links[1]?.parsed?.endLine, 235);

  assert.equal(
    links[2]?.parsed?.filePath,
    '/home/yang/project/Capital Heavy Industries/game/characters/yunyang/YunyangNprAdapter.gd',
  );
  assert.equal(
    links[3]?.parsed?.filePath,
    '/home/yang/project/Capital Heavy Industries/game/characters/yunyang/YunyangFacialController.gd',
  );
});

test('rewrites valid file:// links with spaces across edge cases', () => {
  const cases: Array<{ name: string; input: string; expectedFilePath: string; expectedLine?: number; expectedEndLine?: number }> = [
    {
      name: 'balanced parens in filename',
      input: '[model](file:///home/yang/My Dir/file (1).gd#L5)',
      expectedFilePath: '/home/yang/My Dir/file (1).gd',
      expectedLine: 5,
    },
    {
      name: 'apostrophe in path',
      input: "[notes](file:///home/yang/Yang's Project/a b.gd)",
      expectedFilePath: "/home/yang/Yang's Project/a b.gd",
    },
    {
      name: 'CJK and spaces',
      input: '[文档](file:///home/yang/我的 项目/测试 文件.gd#L1-L5)',
      expectedFilePath: '/home/yang/我的 项目/测试 文件.gd',
      expectedLine: 1,
      expectedEndLine: 5,
    },
    {
      name: 'Windows drive path',
      input: '[win](file:///C:/Users/My Name/notes.md#L10-L20)',
      expectedFilePath: 'C:/Users/My Name/notes.md',
      expectedLine: 10,
      expectedEndLine: 20,
    },
    {
      name: 'localhost host',
      input: '[local](file://localhost/tmp/My Folder/a.txt)',
      expectedFilePath: '/tmp/My Folder/a.txt',
    },
    {
      name: 'uppercase scheme',
      input: '[upper](FILE:///tmp/My Folder/a.txt)',
      expectedFilePath: '/tmp/My Folder/a.txt',
    },
    {
      name: 'double-quoted title',
      input: '[titled](file:///tmp/My Folder/a.txt "My Title")',
      expectedFilePath: '/tmp/My Folder/a.txt',
    },
    {
      name: 'single-quoted title',
      input: "[titled](file:///tmp/My Folder/a.txt 'My Title')",
      expectedFilePath: '/tmp/My Folder/a.txt',
    },
    {
      name: 'inline code inside link label',
      input: '[`CharacterCatalog.gd`](file:///a b/c.gd)',
      expectedFilePath: '/a b/c.gd',
    },
    {
      name: 'nested brackets in label',
      input: '[foo [bar]](file:///a b/c.gd)',
      expectedFilePath: '/a b/c.gd',
    },
    {
      name: 'GFM table cell',
      input: '| File |\n| --- |\n| [a](file:///a b/c.gd) |',
      expectedFilePath: '/a b/c.gd',
    },
    {
      name: 'reference-style link definition',
      input: '[a][ref]\n\n[ref]: file:///a b/c.gd',
      expectedFilePath: '/a b/c.gd',
    },
    {
      name: 'CRLF line endings',
      input: 'Line 1\r\n[a](file:///a b/c.gd#L2-L4)\r\nLine 3\r\n',
      expectedFilePath: '/a b/c.gd',
      expectedLine: 2,
      expectedEndLine: 4,
    },
  ];

  for (const c of cases) {
    const { html, links } = renderMarkdownLinks(c.input);
    assert.equal(links.length, 1, `${c.name}: expected 1 rendered link, got ${links.length} (${html})`);
    assert.equal(links[0]?.parsed?.filePath, c.expectedFilePath, `${c.name}: filePath mismatch`);
    assert.equal(links[0]?.parsed?.line, c.expectedLine, `${c.name}: line mismatch`);
    assert.equal(links[0]?.parsed?.endLine, c.expectedEndLine, `${c.name}: endLine mismatch`);
    assert.doesNotMatch(html, /\]\(file:\/\//i, `${c.name}: raw link syntax remained in HTML`);
  }
});

test('does not mutate code blocks, inline code, already-valid links, escapes, or invalid destinations', () => {
  const unchangedInputs: Array<{ name: string; input: string }> = [
    {
      name: 'top-level backtick fenced code block',
      input: '```markdown\n[a](file:///a b/c.gd)\n```',
    },
    {
      name: 'tilde fenced code block',
      input: '~~~\n[a](file:///a b/c.gd)\n~~~',
    },
    {
      name: 'indented and blockquoted fenced code block',
      input: '>   ```md\n>   [a](file:///a b/c.gd)\n>   ```',
    },
    {
      name: 'single-backtick inline code span',
      input: 'Use `[a](file:///a b/c.gd)` as syntax.',
    },
    {
      name: 'multi-backtick inline code span',
      input: 'Use ``[a](file:///a `b`/c.gd)`` as syntax.',
    },
    {
      name: 'multiline inline code span',
      input: 'Inline `start [a](file:///a b/c.gd)\nand end` here.',
    },
    {
      name: 'already %20 encoded link',
      input: '[a](file:///a%20b/c.gd)',
    },
    {
      name: 'already angle-bracketed link',
      input: '[a](<file:///a b/c.gd>)',
    },
    {
      name: 'link without spaces',
      input: '[a](file:///a_b/c.gd#L1)',
    },
    {
      name: 'non-file URL',
      input: '[a](https://example.com/a b)',
    },
    {
      name: 'escaped opening bracket',
      input: '\\[a](file:///a b/c.gd)',
    },
    {
      name: 'escaped closing bracket',
      input: '[a\\](file:///a b/c.gd)',
    },
    {
      name: 'invalid remote host in file:// URL',
      input: '[a](file://not a host/a.gd)',
    },
    {
      name: 'incomplete streaming link without closing paren',
      input: '[a](file:///a b/c.gd',
    },
  ];

  for (const c of unchangedInputs) {
    assert.equal(normalizeMarkdownLocalFileLinks(c.input), c.input, `${c.name}: input should remain unchanged`);
  }
});

test('single-line triple-backtick inline code does not swallow trailing link on same line', () => {
  const input = '```foo``` [a](file:///a b/c.gd)';
  const normalized = normalizeMarkdownLocalFileLinks(input);
  assert.equal(normalized, '```foo``` [a](file:///a%20b/c.gd)');
});

test('unrelated parenthesized prose after ]( does not skip nested link', () => {
  const input = '[note](see [a](file:///a b/c.gd))';
  const normalized = normalizeMarkdownLocalFileLinks(input);
  assert.equal(normalized, '[note](see [a](file:///a%20b/c.gd))');
});

test('handles repeated unmatched backticks in linear time', () => {
  const input = '` '.repeat(5000) + '[a](file:///a b/c.gd)';
  const start = performance.now();
  const normalized = normalizeMarkdownLocalFileLinks(input);
  const elapsedMs = performance.now() - start;

  assert.ok(normalized.endsWith('[a](file:///a%20b/c.gd)'));
  assert.ok(elapsedMs < 200, `expected <200ms, took ${elapsedMs.toFixed(1)}ms`);
});

test('resolves workspace-relative and bare local file links from Codex/Personal turns', () => {
  const workspacePath = '/home/yang/project/l2y';
  const cases: Array<{
    name: string;
    input: string;
    expectedFilePath: string;
    expectedLine?: number;
    expectedEndLine?: number;
  }> = [
    {
      name: 'session 83d1cf91 repro ./docs/plugins.md',
      input: '我已经整理了 [插件架构设计草案](./docs/plugins.md)。',
      expectedFilePath: '/home/yang/project/l2y/docs/plugins.md',
    },
    {
      name: 'relative path with :line',
      input: '[风控密钥混用](apps/server/src/core/safety-engine.ts:135)',
      expectedFilePath: '/home/yang/project/l2y/apps/server/src/core/safety-engine.ts',
      expectedLine: 135,
    },
    {
      name: 'relative path with #L line anchor',
      input: '[personal.ts:894](apps/server/src/adapters/personal.ts#L894)',
      expectedFilePath: '/home/yang/project/l2y/apps/server/src/adapters/personal.ts',
      expectedLine: 894,
    },
    {
      name: 'relative path with :start-end range',
      input: '[范围](apps/server/src/core/hub.ts:10-25)',
      expectedFilePath: '/home/yang/project/l2y/apps/server/src/core/hub.ts',
      expectedLine: 10,
      expectedEndLine: 25,
    },
    {
      name: 'top-level file with :line survives markdownUrlTransform',
      input: '[top](README.md:10)',
      expectedFilePath: '/home/yang/project/l2y/README.md',
      expectedLine: 10,
    },
    {
      name: 'parent traversal ../ resolves relative to workspace',
      input: '[parent](../other/notes.md)',
      expectedFilePath: '/home/yang/project/other/notes.md',
    },
    {
      name: 'relative CJK path with spaces',
      input: '[cjk](运阳/Live2D/v1/my file.png)',
      expectedFilePath: '/home/yang/project/l2y/运阳/Live2D/v1/my file.png',
    },
    {
      name: 'bare POSIX absolute path with #L',
      input: '[abs](/home/yang/project/l2y/docs/plugins.md#L12)',
      expectedFilePath: '/home/yang/project/l2y/docs/plugins.md',
      expectedLine: 12,
    },
    {
      name: 'bare Windows absolute path with spaces and :line',
      input: '[win](C:/Users/My Name/a.ts:5)',
      expectedFilePath: 'C:/Users/My Name/a.ts',
      expectedLine: 5,
    },
  ];

  for (const c of cases) {
    const { html, links } = renderMarkdownLinks(c.input, workspacePath);
    assert.equal(links.length, 1, `${c.name}: expected 1 rendered link, got ${links.length} (${html})`);
    assert.equal(links[0]?.parsed?.filePath, c.expectedFilePath, `${c.name}: filePath mismatch`);
    assert.equal(links[0]?.parsed?.line, c.expectedLine, `${c.name}: line mismatch`);
    assert.equal(links[0]?.parsed?.endLine, c.expectedEndLine, `${c.name}: endLine mismatch`);
  }
});

test('does not mistake external URLs, anchors, API paths, or unanchored domains for local files', () => {
  const workspacePath = '/home/yang/project/l2y';
  const nonLocalCases = [
    '[web](https://example.com/a/b.md)',
    '[mail](mailto:test@example.com)',
    '[sec](#section-1)',
    '[proto-rel](//cdn.example.com/a.js)',
    '[api](/api/rooms)',
    '[root](/)',
    '[site](example.com)',
  ];

  for (const md of nonLocalCases) {
    const { links } = renderMarkdownLinks(md, workspacePath);
    assert.equal(links[0]?.parsed, null, `expected null for ${md}`);
  }

  // Relative links without a bound workspacePath must NOT resolve as local files.
  assert.equal(parseLocalFileUrl('./docs/plugins.md'), null);
  assert.equal(parseLocalFileUrl('apps/server/src/core/hub.ts:10'), null);

  // Nested file:// link inside parenthesized prose must still normalize even when workspacePath is given.
  assert.equal(
    normalizeMarkdownLocalFileLinks('[note](see [a](file:///a b/c.gd))', workspacePath),
    '[note](see [a](file:///a%20b/c.gd))',
  );
});
