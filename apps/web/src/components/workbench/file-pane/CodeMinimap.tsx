import {
  useEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
} from 'react';

interface CodeMinimapProps {
  lines: string[];
  dark: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  onScrub: (ratio: number) => void;
}

export function CodeMinimap({
  lines,
  dark,
  scrollTop,
  scrollHeight,
  clientHeight,
  onScrub,
}: CodeMinimapProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const draggingRef = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const width = 58;
    const height = Math.max(120, clientHeight || 360);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const maxRenderedLines = Math.min(lines.length, Math.floor(height / 2.6));
    const step = lines.length > maxRenderedLines ? lines.length / maxRenderedLines : 1;

    for (let idx = 0; idx < maxRenderedLines; idx++) {
      const line = lines[Math.floor(idx * step)] ?? '';
      if (!line.trim()) continue;
      const y = idx * 2.5 + 3;
      if (y > height - 3) break;

      const indentMatch = /^(\s*)/.exec(line);
      const indent = Math.min(18, (indentMatch?.[1].length ?? 0) * 1.1);
      const trimmed = line.trim();
      const barLen = Math.min(width - 6 - indent, Math.max(4, trimmed.length * 0.62));

      if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('/*')) {
        ctx.fillStyle = dark ? 'rgba(122, 168, 128, 0.52)' : 'rgba(61, 122, 90, 0.55)';
      } else if (trimmed.startsWith('[') || trimmed.startsWith('import ') || trimmed.startsWith('export ') || trimmed.startsWith('<')) {
        ctx.fillStyle = dark ? 'rgba(130, 170, 255, 0.56)' : 'rgba(37, 99, 235, 0.58)';
      } else if (trimmed.includes('=') || trimmed.includes(':')) {
        ctx.fillStyle = dark ? 'rgba(205, 180, 232, 0.50)' : 'rgba(147, 51, 234, 0.45)';
      } else {
        ctx.fillStyle = dark ? 'rgba(182, 192, 206, 0.42)' : 'rgba(72, 62, 50, 0.36)';
      }
      ctx.fillRect(3 + indent, y, barLen, 1.45);
    }
  }, [lines, clientHeight, dark]);

  const canScroll = scrollHeight > clientHeight + 2;
  const maxScroll = Math.max(1, scrollHeight - clientHeight);
  const renderedContentHeight = Math.min(
    Math.max(120, clientHeight),
    Math.max(20, Math.ceil(lines.length * 2.5 + 8)),
  );
  const viewRatio = Math.min(1, clientHeight / Math.max(clientHeight, scrollHeight));
  const thumbHeight = Math.max(20, Math.min(renderedContentHeight - 4, viewRatio * renderedContentHeight));
  const availableTrack = Math.max(0, renderedContentHeight - thumbHeight);
  const thumbTop = canScroll ? (scrollTop / maxScroll) * availableTrack : 0;

  function scrubAt(clientY: number) {
    if (!canScroll) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.height <= 0) return;
    const span = Math.max(1, renderedContentHeight - thumbHeight);
    const ratio = Math.max(0, Math.min(1, (clientY - rect.top - thumbHeight / 2) / span));
    onScrub(ratio);
  }

  return (
    <div
      className="group relative w-[58px] shrink-0 cursor-pointer select-none overflow-clip border-s border-[color-mix(in_srgb,var(--wb-border)_55%,transparent)] bg-transparent @max-[500px]/workbench:hidden"
      aria-hidden="true"
      onPointerDown={(e: ReactPointerEvent<HTMLDivElement>) => {
        if (!canScroll) return;
        draggingRef.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        scrubAt(e.clientY);
      }}
      onPointerMove={(e: ReactPointerEvent<HTMLDivElement>) => {
        if (!draggingRef.current) return;
        scrubAt(e.clientY);
      }}
      onPointerUp={(e: ReactPointerEvent<HTMLDivElement>) => {
        if (draggingRef.current) {
          draggingRef.current = false;
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
    >
      <canvas ref={canvasRef} className="block" />
      {canScroll && (
        <div
          className="pointer-events-none absolute inset-x-0 border-y border-[light-dark(rgba(110,98,82,0.24),rgba(255,255,255,0.16))] bg-[light-dark(rgba(110,98,82,0.14),rgba(255,255,255,0.10))] transition-[background-color] duration-120 ease-in-out group-hover:bg-[light-dark(rgba(110,98,82,0.22),rgba(255,255,255,0.16))]"
          style={{
            top: `${thumbTop}px`,
            height: `${thumbHeight}px`,
          }}
        />
      )}
    </div>
  );
}
