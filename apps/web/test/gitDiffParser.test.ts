import assert from 'node:assert/strict';
import test from 'node:test';
import {
  firstAddedLineNumber,
  parseGitDiffArtifact,
  parsePatchToSplitRows,
  unquoteGitPath,
} from '../src/components/workbench/gitDiffParser.ts';

test('unquoteGitPath decodes quotes, escapes, and octal UTF-8 sequences', () => {
  assert.equal(unquoteGitPath('src/app.ts'), 'src/app.ts');
  assert.equal(unquoteGitPath('"docs/\\344\\270\\255\\346\\226\\207.md"'), 'docs/中文.md');
  assert.equal(unquoteGitPath('"a/quote\\"and\\\\slash\\tfile.txt"'), 'a/quote"and\\slash\tfile.txt');
});

test('parseGitDiffArtifact parses wrapped ArtifactStore diff with status, renames, untracked, redacted, and truncation', () => {
  const sample = [
    '# Task-window workspace delta (observed between task start and task end; does not prove agent authorship)',
    '# Note: HEAD changed during task (aaa -> bbb)',
    '# Workspace changes',
    'M  README.md',
    'R068  old/name.ts -> new/name.ts',
    '?? notes.txt',
    'M  .env (redacted sensitive file)',
    '',
    '# Unified diff (task start -> task end)',
    'diff --git a/README.md b/README.md',
    'index 1111111..2222222 100644',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,4 +1,5 @@',
    ' # Title',
    '-old line 1',
    '-old line 2',
    '+new line 1',
    '+new line 2',
    '+new line 3',
    ' footer',
    'diff --git a/old/name.ts b/new/name.ts',
    'similarity index 68%',
    'rename from old/name.ts',
    'rename to new/name.ts',
    '--- a/old/name.ts',
    '+++ b/new/name.ts',
    '@@ -1,2 +1,1 @@',
    '-drop me',
    ' keep me',
    '',
    '[diff truncated at 262144 bytes]',
    '',
    '# Untracked: notes.txt',
    'hello world',
    'second line',
    '',
    '# Redacted or oversized paths (content omitted)',
    '- M .env [redacted sensitive file]',
  ].join('\n');

  const parsed = parseGitDiffArtifact(sample);

  assert.deepEqual(parsed.notes, ['HEAD changed during task (aaa -> bbb)']);
  assert.equal(parsed.statusItems.length, 4);
  assert.deepEqual(parsed.statusItems[1], {
    status: 'R068',
    oldPath: 'old/name.ts',
    path: 'new/name.ts',
  });
  assert.deepEqual(parsed.statusItems[3], {
    status: 'M',
    path: '.env',
    note: 'redacted sensitive file',
  });
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.truncatedNotice, '差异内容已按 262,144 字节截断');
  assert.deepEqual(parsed.untrackedFiles, [
    { path: 'notes.txt', content: 'hello world\nsecond line' },
  ]);
  assert.deepEqual(parsed.redactedLines, ['- M .env [redacted sensitive file]']);

  const readme = parsed.files[0];
  assert.equal(readme.path, 'README.md');
  assert.equal(readme.status, 'M');
  assert.equal(readme.additions, 3);
  assert.equal(readme.deletions, 2);
  assert.equal(readme.rows[0].kind, 'hunk');
  assert.equal(readme.rows[1].kind, 'pair');
  assert.deepEqual(
    readme.rows.slice(1).map((r) => (r.kind === 'pair' ? [r.left.kind, r.right.kind] : [r.kind])),
    [
      ['ctx', 'ctx'],
      ['del', 'add'],
      ['del', 'add'],
      ['empty', 'add'],
      ['ctx', 'ctx'],
    ],
  );
  const lastPair = readme.rows[readme.rows.length - 1];
  assert.equal(lastPair.kind, 'pair');
  if (lastPair.kind === 'pair') {
    assert.equal(lastPair.left.lineNumber, 4);
    assert.equal(lastPair.right.lineNumber, 5);
  }

  const renamed = parsed.files[1];
  assert.equal(renamed.status, 'R');
  assert.equal(renamed.oldPath, 'old/name.ts');
  assert.equal(renamed.path, 'new/name.ts');
  assert.equal(renamed.deletions, 1);
  assert.equal(renamed.additions, 0);
});

test('parseGitDiffArtifact keeps deletion/addition pairing intact across no-newline markers', () => {
  const raw = [
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1 @@',
    '-old',
    '\\ No newline at end of file',
    '+new',
    '\\ No newline at end of file',
  ].join('\n');

  const parsed = parseGitDiffArtifact(raw);
  assert.equal(parsed.files.length, 1);
  const pairRows = parsed.files[0].rows.filter((r) => r.kind === 'pair');
  assert.equal(pairRows.length, 1);
  const pair = pairRows[0];
  assert.equal(pair.kind, 'pair');
  if (pair.kind === 'pair') {
    assert.equal(pair.left.kind, 'del');
    assert.equal(pair.left.text, 'old');
    assert.equal(pair.left.noNewline, true);
    assert.equal(pair.right.kind, 'add');
    assert.equal(pair.right.text, 'new');
    assert.equal(pair.right.noNewline, true);
  }
});

test('parseGitDiffArtifact detects binary files and quoted UTF-8 paths in raw diffs', () => {
  const raw = [
    'diff --git "a/\\344\\270\\255.png" "b/\\344\\270\\255.png"',
    'new file mode 100644',
    'Binary files /dev/null and "b/\\344\\270\\255.png" differ',
  ].join('\n');

  const parsed = parseGitDiffArtifact(raw);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].path, '中.png');
  assert.equal(parsed.files[0].status, 'A');
  assert.equal(parsed.files[0].isBinary, true);
  assert.equal(parsed.files[0].rows.length, 0);
});

test('parseGitDiffArtifact handles unavailable diff notice and deletion-heavy blocks', () => {
  const wrappedUnavailable = [
    '# Task-window workspace delta',
    '# Workspace changes',
    'M  huge.bin',
    '',
    '# Unified diff (task start -> task end)',
    '(diff unavailable or too large)',
  ].join('\n');

  const unavailable = parseGitDiffArtifact(wrappedUnavailable);
  assert.equal(unavailable.files.length, 0);
  assert.equal(unavailable.diffNotice, '差异内容不可用或过大');

  const delHeavy = parseGitDiffArtifact([
    'diff --git a/x.ts b/x.ts',
    '--- a/x.ts',
    '+++ b/x.ts',
    '@@ -1,3 +1,1 @@',
    '-a',
    '-b',
    '-c',
    '+z',
  ].join('\n'));
  const pairs = delHeavy.files[0].rows.filter((r) => r.kind === 'pair');
  assert.deepEqual(
    pairs.map((p) => (p.kind === 'pair' ? [p.left.kind, p.right.kind] : [])),
    [
      ['del', 'add'],
      ['del', 'empty'],
      ['del', 'empty'],
    ],
  );
});

test('parsePatchToSplitRows handles hunk-only patches, multiple hunks, untracked truncation, and firstAddedLineNumber', () => {
  assert.deepEqual(parsePatchToSplitRows('   \n  '), []);

  const multiHunk = [
    '@@ -1,3 +1,4 @@',
    ' keep1',
    '-old2',
    '+new2a',
    '+new2b',
    ' keep3',
    '@@ -10,1 +11,1 @@',
    '-eofOld',
    '\\ No newline at end of file',
    '+eofNew',
    '\\ No newline at end of file',
  ].join('\n');

  const rows = parsePatchToSplitRows(multiHunk);
  assert.deepEqual(
    rows.map((r) => (r.kind === 'pair' ? [r.left.kind, r.right.kind] : [r.kind])),
    [
      ['hunk'],
      ['ctx', 'ctx'],
      ['del', 'add'],
      ['empty', 'add'],
      ['ctx', 'ctx'],
      ['hunk'],
      ['del', 'add'],
    ],
  );
  assert.equal(firstAddedLineNumber(rows), 2);
  const last = rows[rows.length - 1];
  assert.equal(last.kind, 'pair');
  if (last.kind === 'pair') {
    assert.equal(last.left.lineNumber, 10);
    assert.equal(last.left.noNewline, true);
    assert.equal(last.right.lineNumber, 11);
    assert.equal(last.right.noNewline, true);
  }

  const untracked = [
    '@@ -0,0 +1,2 @@',
    '+line 1',
    '+line 2',
    '... (truncated)',
  ].join('\n');
  const untrackedRows = parsePatchToSplitRows(untracked);
  assert.deepEqual(
    untrackedRows.map((r) => (r.kind === 'pair' ? [r.left.kind, r.right.kind] : [r.kind])),
    [
      ['hunk'],
      ['empty', 'add'],
      ['empty', 'add'],
      ['meta'],
    ],
  );
  assert.equal(firstAddedLineNumber(untrackedRows), 1);
});
