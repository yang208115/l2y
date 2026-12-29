import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import { Check, Copy, Download, ExternalLink, ImageOff, Maximize2 } from 'lucide-react';
import { buildLocalFileUrl, openLocalFile, type ApiRequestError } from '../api/client.js';
import { copyTextToClipboard } from '../lib/clipboard.js';
import { DiagramPreviewModal } from './DiagramPreviewModal.js';
import {
  markdownUrlTransform,
  normalizeMarkdownLocalFileLinks,
  parseLocalFileUrl,
  type ParsedLocalFileUrl,
} from '../localFileUrl.js';

let diagramId = 0;

function Diagram({ source, dark }: { source: string; dark: boolean }) {
  const [svg, setSvg] = useState('');
  const [failed, setFailed] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  useEffect(() => {
    let disposed = false;
    setFailed(false);
    setSvg('');
    // Avoid parsing each incomplete fence while the model is streaming.
    const timer = window.setTimeout(async () => {
      try {
        const { default: mermaid } = await import('mermaid');
        if (disposed) return;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          theme: dark ? 'dark' : 'neutral',
        });
        const result = await mermaid.render('l2y-diagram-' + ++diagramId, source);
        if (!disposed) setSvg(result.svg);
      } catch {
        if (!disposed) setFailed(true);
      }
    }, 240);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [source, dark]);

  const handleDiagramClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    const target = event.target;
    if (target instanceof Element && target.closest('a')) {
      return;
    }
    if (window.getSelection()?.toString().trim()) {
      return;
    }
    setPreviewOpen(true);
  }, []);

  if (failed) return <CodeBlock language="mermaid" source={source} />;
  return svg ? (
    <>
      <div className="diagram">
        <div
          className="diagram-canvas"
          onClick={handleDiagramClick}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
        <button
          type="button"
          className="diagram-zoom-trigger"
          aria-label="放大预览图表"
          title="放大预览"
          onClick={() => setPreviewOpen(true)}
        >
          <Maximize2 size={13} aria-hidden="true" />
          <span>点击放大</span>
        </button>
      </div>
      {previewOpen && (
        <DiagramPreviewModal svg={svg} onClose={() => setPreviewOpen(false)} />
      )}
    </>
  ) : (
    <pre className="preview">{source}</pre>
  );
}

function CodeBlock({ language, source }: { language: string; source: string }) {
  const [feedback, setFeedback] = useState<'复制' | '已复制' | '复制失败'>('复制');

  useEffect(() => {
    if (feedback === '复制') return;
    const timer = window.setTimeout(() => setFeedback('复制'), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    const ok = await copyTextToClipboard(source);
    setFeedback(ok ? '已复制' : '复制失败');
  }

  return (
    <div className="code-block">
      <div className="code-block-head">
        <span>{language || 'text'}</span>
        <button type="button" className="code-block-copy" onClick={() => void copy()}>
          {feedback === '已复制' ? <Check size={13} /> : <Copy size={13} />}
          <span>{feedback}</span>
        </button>
      </div>
      <pre>
        <code>{source}</code>
      </pre>
    </div>
  );
}

const plugins = [remarkGfm, remarkMath];
const renderers = [rehypeKatex];

let lastLocalFileStatusAnnouncement = '';

export type LocalFilePreviewOutcome =
  | { status: 'previewed' }
  | { status: 'fallback'; reason: 'not_previewable' | 'directory' }
  | { status: 'error'; code?: string; statusCode?: number; message?: string };

interface LocalFileStatus {
  text: string;
  tone: 'ok' | 'error';
  kind: 'open' | 'copy';
}

function useLocalFileController(
  file: ParsedLocalFileUrl,
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>,
) {
  const [status, setStatus] = useState<LocalFileStatus | null>(null);
  const openingRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const viewUrl = buildLocalFileUrl(file.filePath);
  const downloadUrl = buildLocalFileUrl(file.filePath, { download: true });

  function showStatus(
    text: string,
    tone: 'ok' | 'error',
    kind: 'open' | 'copy',
    durationMs = tone === 'error' ? 3200 : 2000,
  ): void {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    let announcement = text;
    if (announcement === lastLocalFileStatusAnnouncement) {
      announcement += '\u00A0';
    }
    lastLocalFileStatusAnnouncement = announcement;
    setStatus({ text: announcement, tone, kind });
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setStatus(null);
    }, durationMs);
  }

  function triggerDownload(): void {
    const anchor = document.createElement('a');
    anchor.href = downloadUrl;
    anchor.download = file.fileName;
    anchor.style.display = 'none';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }

  async function openWithNativeFallback(successNotice = '已打开'): Promise<void> {
    try {
      await openLocalFile(file.filePath);
      showStatus(successNotice, 'ok', 'open');
    } catch (err) {
      const apiErr = err as ApiRequestError;
      if (apiErr.code === 'NO_NATIVE_OPENER' || apiErr.status === 501) {
        triggerDownload();
        showStatus('已改为下载', 'ok', 'open');
      } else if (apiErr.code === 'LOOPBACK_ONLY' || apiErr.status === 403) {
        const copied = await copyTextToClipboard(file.filePath);
        if (copied) {
          showStatus('非本机模式，已复制路径', 'ok', 'open');
        } else {
          showStatus('仅本机模式可打开', 'error', 'open');
        }
      } else if (apiErr.code === 'NOT_FOUND' || apiErr.status === 404) {
        showStatus('文件不存在', 'error', 'open');
      } else {
        showStatus(apiErr.message || '打开失败', 'error', 'open');
      }
    }
  }

  async function openPreviewOrNative(): Promise<void> {
    if (openingRef.current) return;
    openingRef.current = true;

    try {
      if (!onPreviewLocalFile) {
        await openWithNativeFallback('已打开');
        return;
      }

      const outcome = await onPreviewLocalFile(file);
      if (outcome.status === 'previewed') {
        showStatus('已在侧边栏预览', 'ok', 'open');
      } else if (outcome.status === 'fallback') {
        await openWithNativeFallback(
          outcome.reason === 'not_previewable' ? '已用系统程序打开' : '已打开',
        );
      } else if (outcome.code === 'ACCESS_DENIED') {
        showStatus('无权读取文件', 'error', 'open');
      } else if (
        outcome.code === 'LOOPBACK_ONLY' ||
        (outcome.statusCode === 403 && outcome.code !== 'FORBIDDEN_ORIGIN')
      ) {
        const copied = await copyTextToClipboard(file.filePath);
        if (copied) {
          showStatus('非本机模式，已复制路径', 'ok', 'open');
        } else {
          showStatus('仅本机模式可打开', 'error', 'open');
        }
      } else if (outcome.code === 'NOT_FOUND' || outcome.statusCode === 404) {
        showStatus('文件不存在', 'error', 'open');
      } else {
        showStatus(outcome.message || '预览失败', 'error', 'open');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      showStatus(msg || '预览失败', 'error', 'open');
    } finally {
      openingRef.current = false;
    }
  }

  async function handleNativeOpen(): Promise<void> {
    if (openingRef.current) return;
    openingRef.current = true;
    try {
      await openWithNativeFallback('已用系统程序打开');
    } finally {
      openingRef.current = false;
    }
  }

  async function handleCopyPath(): Promise<void> {
    const copied = await copyTextToClipboard(file.filePath);
    if (copied) {
      showStatus('已复制路径', 'ok', 'copy');
    } else {
      showStatus('复制失败', 'error', 'copy');
    }
  }

  return {
    status,
    viewUrl,
    downloadUrl,
    openPreviewOrNative,
    handleNativeOpen,
    handleCopyPath,
  };
}

function LocalFileLink({
  file,
  onPreviewLocalFile,
  children,
}: {
  file: ParsedLocalFileUrl;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
  children: ReactNode;
}) {
  const { status, viewUrl, downloadUrl, openPreviewOrNative, handleNativeOpen, handleCopyPath } =
    useLocalFileController(file, onPreviewLocalFile);

  function handleOpen(event: MouseEvent<HTMLAnchorElement>): void {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    void openPreviewOrNative();
  }

  return (
    <span className="local-file-link">
      <a
        className="local-file-open"
        href={viewUrl}
        title={
          onPreviewLocalFile
            ? `点击在侧边栏预览：${file.displayPath}`
            : `点击用系统默认程序打开：${file.displayPath}`
        }
        onClick={handleOpen}
      >
        {children}
      </a>
      <span className="local-file-actions">
        {onPreviewLocalFile && (
          <button
            type="button"
            className="local-file-action"
            aria-label={`用系统默认程序打开 ${file.fileName}`}
            title={`用系统默认程序打开：${file.displayPath}`}
            onClick={() => void handleNativeOpen()}
          >
            <ExternalLink size={12} aria-hidden="true" />
          </button>
        )}
        <a
          className="local-file-action"
          href={downloadUrl}
          download={file.fileName}
          aria-label={`下载文件 ${file.fileName}`}
          title={`下载文件：${file.fileName}`}
        >
          <Download size={12} aria-hidden="true" />
        </a>
        <button
          type="button"
          className="local-file-action"
          aria-label={`复制路径 ${file.filePath}`}
          title={`复制路径：${file.filePath}`}
          data-copied={status?.kind === 'copy' && status.tone === 'ok' ? '' : undefined}
          data-failed={status?.kind === 'copy' && status.tone === 'error' ? '' : undefined}
          onClick={() => void handleCopyPath()}
        >
          {status?.kind === 'copy' && status.tone === 'ok' ? (
            <Check size={12} aria-hidden="true" />
          ) : (
            <Copy size={12} aria-hidden="true" />
          )}
        </button>
        <span
          className="local-file-tip"
          role="status"
          data-visible={status ? '' : undefined}
          data-tone={status?.tone}
        >
          {status?.text ?? ''}
        </span>
      </span>
    </span>
  );
}

function LocalFileImage({
  file,
  alt,
  title,
  onPreviewLocalFile,
}: {
  file: ParsedLocalFileUrl;
  alt?: string;
  title?: string;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}) {
  const { status, viewUrl, openPreviewOrNative } = useLocalFileController(
    file,
    onPreviewLocalFile,
  );
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    setLoadFailed(false);
  }, [viewUrl]);

  function handleClick(event: MouseEvent<HTMLElement>): void {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    if (event.currentTarget.closest('a')) {
      return;
    }
    event.preventDefault();
    void openPreviewOrNative();
  }

  const hoverTitle =
    title
    || (onPreviewLocalFile
      ? `点击在侧边栏预览：${file.displayPath}`
      : `点击打开：${file.displayPath}`);

  return (
    <span className="local-file-image-wrap">
      {loadFailed ? (
        <span
          className="local-file-image-fallback"
          title={hoverTitle}
          onClick={handleClick}
        >
          <ImageOff size={14} aria-hidden="true" />
          <span>{alt || file.fileName}</span>
          <span className="local-file-image-path">{file.displayPath}</span>
        </span>
      ) : (
        <img
          className="local-file-image"
          src={viewUrl}
          alt={alt ?? ''}
          title={hoverTitle}
          loading="lazy"
          decoding="async"
          onClick={handleClick}
          onError={() => setLoadFailed(true)}
        />
      )}
      <span
        className="local-file-tip"
        role="status"
        data-visible={status ? '' : undefined}
        data-tone={status?.tone}
      >
        {status?.text ?? ''}
      </span>
    </span>
  );
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  dark,
  workspacePath,
  onPreviewLocalFile,
}: {
  content: string;
  dark: boolean;
  workspacePath?: string;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}) {
  const normalizedContent = useMemo(
    () => normalizeMarkdownLocalFileLinks(content, workspacePath),
    [content, workspacePath],
  );
  const urlTransform = useCallback(
    (url: string, key: string, node: { tagName?: string }) =>
      markdownUrlTransform(url, key, node, workspacePath),
    [workspacePath],
  );

  return (
    <div className="markdown">
      <Markdown
        remarkPlugins={plugins}
        rehypePlugins={renderers}
        urlTransform={urlTransform}
        components={{
          table: ({ children }) => (
            <div className="table-scroll">
              <table>{children}</table>
            </div>
          ),
          a: ({ children, href }) => {
            if (!href) {
              return <span>{children}</span>;
            }
            const localFile = parseLocalFileUrl(href, { workspacePath });
            if (localFile) {
              return (
                <LocalFileLink file={localFile} onPreviewLocalFile={onPreviewLocalFile}>
                  {children}
                </LocalFileLink>
              );
            }
            return (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
          img: ({ src, alt, title }) => {
            if (!src) {
              return alt ? <span>{alt}</span> : null;
            }
            const localFile = parseLocalFileUrl(src, { workspacePath });
            if (localFile) {
              return (
                <LocalFileImage
                  file={localFile}
                  alt={alt}
                  title={title}
                  onPreviewLocalFile={onPreviewLocalFile}
                />
              );
            }
            return <img src={src} alt={alt ?? ''} title={title} loading="lazy" decoding="async" />;
          },
          pre: ({ node, children }) => {
            const code = node?.children[0];
            if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>;
            const language = /language-(\S+)/.exec(String(code.properties.className))?.[1] ?? '';
            const source = code.children
              .map((part) => (part.type === 'text' ? part.value : ''))
              .join('')
              .replace(/\n$/, '');
            return language === 'mermaid' ? (
              <Diagram source={source} dark={dark} />
            ) : (
              <CodeBlock language={language} source={source} />
            );
          },
        }}
      >
        {normalizedContent}
      </Markdown>
    </div>
  );
});
