import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { Modal } from './Modal.js';
import {
  DIAGRAM_ZOOM_BUTTON_FACTOR,
  clampPanTransform,
  computeFitTransform,
  computePinchTransform,
  computeWheelZoomFactor,
  getScaleBounds,
  preparePreviewSvg,
  zoomAtPoint,
  type DiagramViewportTransform,
  type PinchSnapshot,
  type Point2D,
  type Size2D,
} from './diagramPreviewUtils.js';

const KEYBOARD_PAN_STEP = 60;
const INITIAL_TRANSFORM: DiagramViewportTransform = { scale: 1, x: 0, y: 0 };

const PreviewSvgLayer = memo(function PreviewSvgLayer({ html }: { html: string }) {
  return <div className="diagram-preview-svg" dangerouslySetInnerHTML={{ __html: html }} />;
});

function capturePinchSnapshot(
  pointers: Map<number, Point2D>,
  viewportRect: DOMRect,
  transform: DiagramViewportTransform,
): PinchSnapshot | null {
  const [p1, p2] = Array.from(pointers.values());
  if (!p1 || !p2) return null;
  return {
    distance: Math.hypot(p2.x - p1.x, p2.y - p1.y),
    midX: (p1.x + p2.x) / 2 - viewportRect.left,
    midY: (p1.y + p2.y) / 2 - viewportRect.top,
    transform,
  };
}

export function DiagramPreviewModal({
  svg,
  onClose,
}: {
  svg: string;
  onClose: () => void;
}) {
  const instanceId = useId();
  const suffix = useMemo(
    () => `-preview-${instanceId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    [instanceId],
  );
  const prepared = useMemo(() => preparePreviewSvg(svg, suffix), [svg, suffix]);

  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const [viewportSize, setViewportSize] = useState<Size2D>({ width: 0, height: 0 });
  const [measuredSize, setMeasuredSize] = useState<Size2D | null>(null);
  const [transform, setTransform] = useState<DiagramViewportTransform>(INITIAL_TRANSFORM);
  const [ready, setReady] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const transformRef = useRef<DiagramViewportTransform>(INITIAL_TRANSFORM);
  const viewportSizeRef = useRef<Size2D>({ width: 0, height: 0 });
  const contentSizeRef = useRef<Size2D | null>(null);
  const userAdjustedRef = useRef(false);
  const pointersRef = useRef<Map<number, Point2D>>(new Map());
  const pinchStartRef = useRef<PinchSnapshot | null>(null);

  const contentSize = useMemo<Size2D | null>(() => {
    if (prepared.naturalWidth !== null && prepared.naturalHeight !== null) {
      return { width: prepared.naturalWidth, height: prepared.naturalHeight };
    }
    return measuredSize;
  }, [prepared.naturalWidth, prepared.naturalHeight, measuredSize]);

  const fitTransform = useMemo(() => {
    if (!contentSize || viewportSize.width <= 0 || viewportSize.height <= 0) {
      return INITIAL_TRANSFORM;
    }
    return computeFitTransform(viewportSize, contentSize);
  }, [viewportSize, contentSize]);

  const bounds = useMemo(() => getScaleBounds(fitTransform.scale), [fitTransform.scale]);
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  contentSizeRef.current = contentSize;

  const commitTransform = useCallback((next: DiagramViewportTransform) => {
    transformRef.current = next;
    setTransform(next);
  }, []);

  // Measure rendered SVG bounds only when neither viewBox nor numeric width/height exists.
  useEffect(() => {
    if (prepared.naturalWidth !== null && prepared.naturalHeight !== null) {
      setMeasuredSize(null);
      return;
    }
    const svgEl = stageRef.current?.querySelector('svg');
    if (!svgEl) return;
    const rect = svgEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setMeasuredSize({ width: rect.width, height: rect.height });
    }
  }, [prepared]);

  // Keep viewportSize synchronized with dialog resizing and mobile orientation changes.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const updateSize = (width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      const prev = viewportSizeRef.current;
      if (Math.abs(prev.width - width) < 0.5 && Math.abs(prev.height - height) < 0.5) {
        return;
      }
      const nextSize = { width, height };
      viewportSizeRef.current = nextSize;
      setViewportSize(nextSize);
    };

    const initialRect = viewport.getBoundingClientRect();
    updateSize(initialRect.width, initialRect.height);

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateSize(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  // Fit diagram initially, refit automatically before user interaction, and clamp after resize.
  useEffect(() => {
    if (!contentSize || viewportSize.width <= 0 || viewportSize.height <= 0) {
      return;
    }
    if (!userAdjustedRef.current) {
      commitTransform(computeFitTransform(viewportSize, contentSize));
      setReady(true);
      return;
    }
    commitTransform(clampPanTransform(transformRef.current, viewportSize, contentSize));
    setReady(true);
  }, [viewportSize, contentSize, commitTransform]);

  // Bind wheel natively with passive: false so preventDefault blocks page scroll & zoom.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const handleWheel = (event: WheelEvent) => {
      const content = contentSizeRef.current;
      if (!content) return;
      event.preventDefault();
      event.stopPropagation();

      const rect = viewport.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const anchorX = event.clientX - rect.left;
      const anchorY = event.clientY - rect.top;
      const factor = computeWheelZoomFactor(event.deltaY, event.deltaMode, event.ctrlKey, rect.height);
      const current = transformRef.current;
      const next = zoomAtPoint(
        current,
        current.scale * factor,
        anchorX,
        anchorY,
        boundsRef.current,
        { width: rect.width, height: rect.height },
        content,
      );
      userAdjustedRef.current = true;
      commitTransform(next);
    };

    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', handleWheel);
  }, [commitTransform]);

  const zoomByCenter = useCallback(
    (factor: number) => {
      const content = contentSizeRef.current;
      const viewport = viewportSizeRef.current;
      if (!content || viewport.width <= 0 || viewport.height <= 0) return;
      const current = transformRef.current;
      const next = zoomAtPoint(
        current,
        current.scale * factor,
        viewport.width / 2,
        viewport.height / 2,
        boundsRef.current,
        viewport,
        content,
      );
      userAdjustedRef.current = true;
      commitTransform(next);
    },
    [commitTransform],
  );

  const resetView = useCallback(() => {
    const content = contentSizeRef.current;
    const viewport = viewportSizeRef.current;
    if (!content || viewport.width <= 0 || viewport.height <= 0) return;
    userAdjustedRef.current = false;
    commitTransform(computeFitTransform(viewport, content));
  }, [commitTransform]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const viewport = viewportRef.current;
    if (!viewport) return;

    const pointers = pointersRef.current;
    if (pointers.size >= 2 && !pointers.has(event.pointerId)) {
      return;
    }

    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    try {
      viewport.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic pointers that cannot be captured.
    }

    if (pointers.size === 2) {
      const rect = viewport.getBoundingClientRect();
      pinchStartRef.current = capturePinchSnapshot(pointers, rect, transformRef.current);
      userAdjustedRef.current = true;
    }
    setIsDragging(true);
  }, []);

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const pointers = pointersRef.current;
      const previous = pointers.get(event.pointerId);
      if (!previous) return;

      const viewport = viewportRef.current;
      const content = contentSizeRef.current;
      if (!viewport || !content) return;

      const nextPoint: Point2D = { x: event.clientX, y: event.clientY };
      pointers.set(event.pointerId, nextPoint);

      const rect = viewport.getBoundingClientRect();
      if (pointers.size === 2) {
        if (!pinchStartRef.current) {
          pinchStartRef.current = capturePinchSnapshot(pointers, rect, transformRef.current);
        }
        const [p1, p2] = Array.from(pointers.values());
        if (pinchStartRef.current && p1 && p2) {
          userAdjustedRef.current = true;
          commitTransform(
            computePinchTransform(pinchStartRef.current, p1, p2, rect, boundsRef.current, content),
          );
        }
        return;
      }

      if (pointers.size === 1) {
        const dx = nextPoint.x - previous.x;
        const dy = nextPoint.y - previous.y;
        if (dx === 0 && dy === 0) return;
        const current = transformRef.current;
        userAdjustedRef.current = true;
        commitTransform(
          clampPanTransform(
            { scale: current.scale, x: current.x + dx, y: current.y + dy },
            { width: rect.width, height: rect.height },
            content,
          ),
        );
      }
    },
    [commitTransform],
  );

  const releasePointer = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    if (!pointers.delete(event.pointerId)) return;

    const viewport = viewportRef.current;
    if (viewport?.hasPointerCapture(event.pointerId)) {
      try {
        viewport.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore if capture was already released.
      }
    }

    if (pointers.size < 2) {
      pinchStartRef.current = null;
    }
    if (pointers.size === 0) {
      setIsDragging(false);
    }
  }, []);

  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const viewport = viewportRef.current;
      const content = contentSizeRef.current;
      if (!viewport || !content) return;

      const current = transformRef.current;
      const isNearFit =
        Math.abs(current.scale - fitTransform.scale) < 0.05
        && Math.abs(current.x - fitTransform.x) < 12
        && Math.abs(current.y - fitTransform.y) < 12;

      if (!isNearFit) {
        resetView();
        return;
      }

      const rect = viewport.getBoundingClientRect();
      const targetScale = Math.min(boundsRef.current.maxScale, Math.max(fitTransform.scale * 2, 1.5));
      userAdjustedRef.current = true;
      commitTransform(
        zoomAtPoint(
          current,
          targetScale,
          event.clientX - rect.left,
          event.clientY - rect.top,
          boundsRef.current,
          { width: rect.width, height: rect.height },
          content,
        ),
      );
    },
    [fitTransform, resetView, commitTransform],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDialogElement>) => {
      const hasAccel = event.ctrlKey || event.metaKey;
      const hasAlt = event.altKey;

      if (!hasAlt && (event.key === '+' || event.key === '=')) {
        event.preventDefault();
        event.stopPropagation();
        zoomByCenter(DIAGRAM_ZOOM_BUTTON_FACTOR);
        return;
      }
      if (!hasAlt && (event.key === '-' || event.key === '_')) {
        event.preventDefault();
        event.stopPropagation();
        zoomByCenter(1 / DIAGRAM_ZOOM_BUTTON_FACTOR);
        return;
      }
      if (!hasAlt && event.key === '0') {
        event.preventDefault();
        event.stopPropagation();
        resetView();
        return;
      }

      if (hasAccel || hasAlt || event.shiftKey) return;

      const content = contentSizeRef.current;
      const viewport = viewportSizeRef.current;
      if (!content || viewport.width <= 0 || viewport.height <= 0) return;

      let dx = 0;
      let dy = 0;
      if (event.key === 'ArrowLeft') dx = KEYBOARD_PAN_STEP;
      else if (event.key === 'ArrowRight') dx = -KEYBOARD_PAN_STEP;
      else if (event.key === 'ArrowUp') dy = KEYBOARD_PAN_STEP;
      else if (event.key === 'ArrowDown') dy = -KEYBOARD_PAN_STEP;
      else return;

      event.preventDefault();
      event.stopPropagation();
      const current = transformRef.current;
      userAdjustedRef.current = true;
      commitTransform(
        clampPanTransform(
          { scale: current.scale, x: current.x + dx, y: current.y + dy },
          viewport,
          content,
        ),
      );
    },
    [zoomByCenter, resetView, commitTransform],
  );

  const atMinScale = transform.scale <= bounds.minScale + 0.001;
  const atMaxScale = transform.scale >= bounds.maxScale - 0.001;
  const percent = Math.round(transform.scale * 100);

  const stageStyle =
    prepared.hasViewBox && contentSize
      ? {
          width: `${contentSize.width * transform.scale}px`,
          height: `${contentSize.height * transform.scale}px`,
          transform: `translate(${transform.x}px, ${transform.y}px)`,
        }
      : {
          transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
          transformOrigin: '0 0',
        };

  const toolbar = (
    <div className="diagram-preview-toolbar" role="toolbar" aria-label="图表缩放控制">
      <button
        type="button"
        className="icon-btn diagram-preview-tool-btn"
        aria-label="缩小"
        title="缩小 (-)"
        disabled={atMinScale}
        onClick={() => zoomByCenter(1 / DIAGRAM_ZOOM_BUTTON_FACTOR)}
      >
        <ZoomOut size={16} aria-hidden="true" />
      </button>
      <span className="diagram-preview-scale" aria-live="polite">
        {percent}%
      </span>
      <button
        type="button"
        className="icon-btn diagram-preview-tool-btn"
        aria-label="放大"
        title="放大 (+)"
        disabled={atMaxScale}
        onClick={() => zoomByCenter(DIAGRAM_ZOOM_BUTTON_FACTOR)}
      >
        <ZoomIn size={16} aria-hidden="true" />
      </button>
      <span className="diagram-preview-toolbar-sep" aria-hidden="true" />
      <button
        type="button"
        className="btn-secondary diagram-preview-reset-btn"
        autoFocus
        aria-label="重置视图"
        title="重置视图 (0)"
        onClick={resetView}
      >
        <RotateCcw size={14} aria-hidden="true" />
        <span className="diagram-preview-reset-label">重置</span>
      </button>
    </div>
  );

  return (
    <Modal
      title="图表预览"
      className="diagram-preview-modal"
      headerExtra={toolbar}
      onClose={onClose}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={viewportRef}
        className="diagram-preview-viewport"
        data-dragging={isDragging ? 'true' : 'false'}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={releasePointer}
        onPointerCancel={releasePointer}
        onLostPointerCapture={releasePointer}
        onDoubleClick={handleDoubleClick}
        onDragStart={(event) => event.preventDefault()}
      >
        <div
          ref={stageRef}
          className="diagram-preview-stage"
          data-ready={ready ? 'true' : 'false'}
          style={stageStyle}
        >
          <PreviewSvgLayer html={prepared.svg} />
        </div>
        <div className="diagram-preview-hint" aria-hidden="true">
          <span className="diagram-preview-hint-desktop">滚轮缩放 · 拖拽平移 · 双击重置</span>
          <span className="diagram-preview-hint-touch">双指缩放 · 拖拽平移</span>
        </div>
      </div>
    </Modal>
  );
}
