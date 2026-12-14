import { memo, useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import { Check, Copy } from 'lucide-react';

let diagramId = 0;

function Diagram({ source, dark }: { source: string; dark: boolean }) {
  const [svg, setSvg] = useState('');
  const [failed, setFailed] = useState(false);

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

  if (failed) return <CodeBlock language="mermaid" source={source} />;
  return svg ? (
    <div className="diagram" dangerouslySetInnerHTML={{ __html: svg }} />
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
    try {
      await navigator.clipboard.writeText(source);
      setFeedback('已复制');
    } catch {
      setFeedback('复制失败');
    }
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

export const MarkdownContent = memo(function MarkdownContent({
  content,
  dark,
}: {
  content: string;
  dark: boolean;
}) {
  return (
    <div className="markdown">
      <Markdown
        remarkPlugins={plugins}
        rehypePlugins={renderers}
        components={{
          table: ({ children }) => (
            <div className="table-scroll">
              <table>{children}</table>
            </div>
          ),
          a: ({ children, href }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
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
        {content}
      </Markdown>
    </div>
  );
});
