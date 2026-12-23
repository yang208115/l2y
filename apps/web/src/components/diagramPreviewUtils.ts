export interface Size2D {
  width: number;
  height: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface DiagramViewportTransform {
  scale: number;
  x: number;
  y: number;
}

export interface ScaleBounds {
  minScale: number;
  maxScale: number;
}

export interface PinchSnapshot {
  distance: number;
  midX: number;
  midY: number;
  transform: DiagramViewportTransform;
}

export interface PreparedPreviewSvg {
  svg: string;
  naturalWidth: number | null;
  naturalHeight: number | null;
  hasViewBox: boolean;
}

export interface ParsedViewBox {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

export const DIAGRAM_MIN_SCALE_FLOOR = 0.1;
export const DIAGRAM_DEFAULT_MIN_SCALE = 0.25;
export const DIAGRAM_MAX_SCALE = 5;
export const DIAGRAM_FIT_MAX_SCALE = 1.5;
export const DIAGRAM_FIT_PADDING = 32;
export const DIAGRAM_ZOOM_BUTTON_FACTOR = 1.25;

const IDREF_LIST_ATTRS = new Set([
  'aria-labelledby',
  'aria-describedby',
  'aria-controls',
  'aria-owns',
  'aria-flowto',
  'headers',
  'for',
]);

const URL_FRAGMENT_RE = /url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/g;
const CSS_ID_TOKEN_RE = /#((?:\\.|[A-Za-z0-9_\-\u00A0-\uFFFF])+)/g;
const LENGTH_RE = /^\s*(\d+(?:\.\d+)?)(?:px)?\s*$/i;

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function parseSvgLength(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = LENGTH_RE.exec(value);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function parseSvgViewBox(value: string | null | undefined): ParsedViewBox | null {
  if (!value) return null;
  const parts = value
    .trim()
    .split(/[\s,]+/)
    .map((part) => Number(part));
  if (parts.length !== 4 || parts.some((num) => !Number.isFinite(num))) {
    return null;
  }
  const [minX, minY, width, height] = parts;
  if (width <= 0 || height <= 0) return null;
  return { minX, minY, width, height };
}

export function buildScopedIdMap(ids: Iterable<string>, suffix: string): Map<string, string> {
  const existing = new Set<string>();
  const used = new Set<string>();
  for (const id of ids) {
    if (!id) continue;
    existing.add(id);
    used.add(id);
  }

  const idMap = new Map<string, string>();
  for (const id of existing) {
    let candidate = `${id}${suffix}`;
    let counter = 2;
    while (used.has(candidate)) {
      candidate = `${id}${suffix}-${counter++}`;
    }
    used.add(candidate);
    idMap.set(id, candidate);
  }
  return idMap;
}

export function rewriteSvgUrlRefs(value: string, idMap: ReadonlyMap<string, string>): string {
  if (!value.includes('url(') || idMap.size === 0) return value;
  return value.replace(URL_FRAGMENT_RE, (fullMatch, quote: string, rawId: string) => {
    const mapped = idMap.get(rawId);
    return mapped ? `url(${quote}#${mapped}${quote})` : fullMatch;
  });
}

export function rewriteIdRefList(value: string, idMap: ReadonlyMap<string, string>): string {
  if (!value.trim() || idMap.size === 0) return value;
  return value
    .split(/(\s+)/)
    .map((token) => idMap.get(token) ?? token)
    .join('');
}

function unescapeCssToken(token: string): string {
  return token.replace(/\\(.)/g, '$1');
}

export function rewriteSvgCssIds(css: string, idMap: ReadonlyMap<string, string>): string {
  if (!css || idMap.size === 0) return css;
  const withUrls = rewriteSvgUrlRefs(css, idMap);
  return withUrls.replace(CSS_ID_TOKEN_RE, (fullMatch, rawToken: string) => {
    const unescaped = unescapeCssToken(rawToken);
    const mapped = idMap.get(unescaped);
    if (!mapped) return fullMatch;
    if (mapped.startsWith(unescaped)) {
      return `#${rawToken}${mapped.slice(unescaped.length)}`;
    }
    return `#${mapped}`;
  });
}

export function preparePreviewSvg(rawSvg: string, suffix: string): PreparedPreviewSvg {
  if (typeof document === 'undefined' || !rawSvg.trim()) {
    return {
      svg: rawSvg,
      naturalWidth: null,
      naturalHeight: null,
      hasViewBox: false,
    };
  }

  // Use HTML5 <template> parsing rather than DOMParser('image/svg+xml') so
  // Mermaid <foreignObject> content containing HTML tags like <br> parses cleanly.
  const template = document.createElement('template');
  template.innerHTML = rawSvg;
  const svgEl = template.content.querySelector('svg');
  if (!svgEl) {
    return {
      svg: rawSvg,
      naturalWidth: null,
      naturalHeight: null,
      hasViewBox: false,
    };
  }

  const allEls = [svgEl, ...Array.from(svgEl.querySelectorAll('*'))];
  const ids: string[] = [];
  for (const el of allEls) {
    const id = el.getAttribute('id');
    if (id) ids.push(id);
  }
  const idMap = buildScopedIdMap(ids, suffix);

  if (idMap.size > 0) {
    for (const el of allEls) {
      const id = el.getAttribute('id');
      if (id) {
        const mapped = idMap.get(id);
        if (mapped) el.setAttribute('id', mapped);
      }

      for (const attr of Array.from(el.attributes)) {
        if (attr.name === 'id') continue;
        if (attr.name === 'href' || attr.name === 'xlink:href') {
          if (attr.value.startsWith('#')) {
            const rawId = attr.value.slice(1);
            const mapped = idMap.get(rawId);
            if (mapped) attr.value = `#${mapped}`;
          }
          continue;
        }
        if (IDREF_LIST_ATTRS.has(attr.name)) {
          attr.value = rewriteIdRefList(attr.value, idMap);
          continue;
        }
        if (attr.value.includes('url(')) {
          attr.value = rewriteSvgUrlRefs(attr.value, idMap);
        }
      }
    }

    for (const styleEl of Array.from(svgEl.querySelectorAll('style'))) {
      styleEl.textContent = rewriteSvgCssIds(styleEl.textContent ?? '', idMap);
    }
  }

  const viewBox = parseSvgViewBox(svgEl.getAttribute('viewBox'));
  let naturalWidth: number | null = null;
  let naturalHeight: number | null = null;
  let hasViewBox = false;

  if (viewBox) {
    naturalWidth = viewBox.width;
    naturalHeight = viewBox.height;
    hasViewBox = true;
  } else {
    const attrW = parseSvgLength(svgEl.getAttribute('width'));
    const attrH = parseSvgLength(svgEl.getAttribute('height'));
    if (attrW !== null && attrH !== null) {
      svgEl.setAttribute('viewBox', `0 0 ${attrW} ${attrH}`);
      naturalWidth = attrW;
      naturalHeight = attrH;
      hasViewBox = true;
    }
  }

  svgEl.style.removeProperty('max-width');
  svgEl.style.removeProperty('max-height');
  svgEl.style.display = 'block';
  if (hasViewBox) {
    svgEl.setAttribute('width', '100%');
    svgEl.setAttribute('height', '100%');
    svgEl.style.width = '100%';
    svgEl.style.height = '100%';
    if (!svgEl.getAttribute('preserveAspectRatio')) {
      svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    }
  }

  return {
    svg: svgEl.outerHTML,
    naturalWidth,
    naturalHeight,
    hasViewBox,
  };
}

export function computeFitTransform(
  viewport: Size2D,
  content: Size2D,
  padding = DIAGRAM_FIT_PADDING,
): DiagramViewportTransform {
  if (
    !Number.isFinite(viewport.width)
    || !Number.isFinite(viewport.height)
    || !Number.isFinite(content.width)
    || !Number.isFinite(content.height)
    || viewport.width <= 0
    || viewport.height <= 0
    || content.width <= 0
    || content.height <= 0
  ) {
    return { scale: 1, x: 0, y: 0 };
  }

  const safePadding = Math.max(0, Math.min(padding, Math.floor(Math.min(viewport.width, viewport.height) * 0.1)));
  const availW = Math.max(1, viewport.width - safePadding * 2);
  const availH = Math.max(1, viewport.height - safePadding * 2);
  const rawScale = Math.min(availW / content.width, availH / content.height);
  const scale = clamp(rawScale, DIAGRAM_MIN_SCALE_FLOOR, DIAGRAM_FIT_MAX_SCALE);

  return {
    scale,
    x: (viewport.width - content.width * scale) / 2,
    y: (viewport.height - content.height * scale) / 2,
  };
}

export function getScaleBounds(fitScale: number): ScaleBounds {
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  return {
    minScale: Math.max(DIAGRAM_MIN_SCALE_FLOOR, Math.min(DIAGRAM_DEFAULT_MIN_SCALE, safeFit * 0.5)),
    maxScale: Math.max(DIAGRAM_MAX_SCALE, safeFit * 4),
  };
}

export function clampPanTransform(
  transform: DiagramViewportTransform,
  viewport: Size2D,
  content: Size2D,
): DiagramViewportTransform {
  if (
    viewport.width <= 0
    || viewport.height <= 0
    || content.width <= 0
    || content.height <= 0
  ) {
    return transform;
  }

  const scaledW = content.width * transform.scale;
  const scaledH = content.height * transform.scale;
  const marginX = Math.min(64, Math.max(16, scaledW * 0.25), viewport.width * 0.4);
  const marginY = Math.min(64, Math.max(16, scaledH * 0.25), viewport.height * 0.4);

  const minX = marginX - scaledW;
  const maxX = viewport.width - marginX;
  const minY = marginY - scaledH;
  const maxY = viewport.height - marginY;

  return {
    scale: transform.scale,
    x: clamp(transform.x, minX, maxX),
    y: clamp(transform.y, minY, maxY),
  };
}

export function zoomAtPoint(
  current: DiagramViewportTransform,
  targetScale: number,
  anchorX: number,
  anchorY: number,
  bounds: ScaleBounds,
  viewport?: Size2D,
  content?: Size2D,
): DiagramViewportTransform {
  const safeCurrentScale = current.scale > 0 && Number.isFinite(current.scale) ? current.scale : 1;
  const nextScale = clamp(targetScale, bounds.minScale, bounds.maxScale);
  const ratio = nextScale / safeCurrentScale;
  const nextTransform: DiagramViewportTransform = {
    scale: nextScale,
    x: anchorX - (anchorX - current.x) * ratio,
    y: anchorY - (anchorY - current.y) * ratio,
  };
  return viewport && content ? clampPanTransform(nextTransform, viewport, content) : nextTransform;
}

export function computeWheelZoomFactor(
  deltaY: number,
  deltaMode: number,
  ctrlKey: boolean,
  viewportHeight: number,
): number {
  const safeViewportH = viewportHeight > 0 && Number.isFinite(viewportHeight) ? viewportHeight : 800;
  let pixels = deltaY;
  if (deltaMode === 1) {
    pixels *= 16;
  } else if (deltaMode === 2) {
    pixels *= safeViewportH;
  }
  const clamped = clamp(pixels, -240, 240);
  const sensitivity = ctrlKey ? 0.008 : 0.0018;
  return Math.exp(-clamped * sensitivity);
}

export function computePinchTransform(
  start: PinchSnapshot,
  p1: Point2D,
  p2: Point2D,
  viewportRect: { left: number; top: number; width: number; height: number },
  bounds: ScaleBounds,
  content: Size2D,
): DiagramViewportTransform {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const distance = Math.hypot(dx, dy);
  const midX = (p1.x + p2.x) / 2 - viewportRect.left;
  const midY = (p1.y + p2.y) / 2 - viewportRect.top;

  if (start.distance <= 0 || distance <= 0) {
    return clampPanTransform(
      {
        scale: start.transform.scale,
        x: start.transform.x + (midX - start.midX),
        y: start.transform.y + (midY - start.midY),
      },
      { width: viewportRect.width, height: viewportRect.height },
      content,
    );
  }

  const nextScale = clamp(
    start.transform.scale * (distance / start.distance),
    bounds.minScale,
    bounds.maxScale,
  );
  const ratio = nextScale / start.transform.scale;
  const nextX = midX - (start.midX - start.transform.x) * ratio;
  const nextY = midY - (start.midY - start.transform.y) * ratio;

  return clampPanTransform(
    { scale: nextScale, x: nextX, y: nextY },
    { width: viewportRect.width, height: viewportRect.height },
    content,
  );
}
