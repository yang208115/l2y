import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DIAGRAM_FIT_MAX_SCALE,
  DIAGRAM_MIN_SCALE_FLOOR,
  buildScopedIdMap,
  computeFitTransform,
  computePinchTransform,
  computeWheelZoomFactor,
  getScaleBounds,
  parseSvgLength,
  parseSvgViewBox,
  rewriteIdRefList,
  rewriteSvgCssIds,
  rewriteSvgUrlRefs,
  zoomAtPoint,
} from '../src/components/diagramPreviewUtils.ts';

test('buildScopedIdMap creates disjoint non-colliding IDs even when suffixed ID already exists', () => {
  const idMap = buildScopedIdMap(['foo', 'foo-preview', 'bar'], '-preview');
  assert.equal(idMap.get('foo'), 'foo-preview-2');
  assert.equal(idMap.get('foo-preview'), 'foo-preview-preview');
  assert.equal(idMap.get('bar'), 'bar-preview');

  const keys = new Set(idMap.keys());
  const values = new Set(idMap.values());
  assert.equal(values.size, idMap.size);
  for (const val of values) {
    assert.equal(keys.has(val), false);
  }
});

test('rewriteSvgUrlRefs rewrites unquoted and quoted fragment URLs while keeping unknown IDs', () => {
  const idMap = new Map([
    ['grad-1', 'grad-1-p'],
    ['clip_a', 'clip_a-p'],
  ]);
  const input = 'fill:url(#grad-1);clip-path:url(\'#clip_a\');mask:url( "#grad-1" );filter:url(#unknown)';
  assert.equal(
    rewriteSvgUrlRefs(input, idMap),
    'fill:url(#grad-1-p);clip-path:url(\'#clip_a-p\');mask:url("#grad-1-p");filter:url(#unknown)',
  );
});

test('rewriteSvgCssIds rewrites exact ID selectors, escaped IDs, and url() without touching colors or longer prefixes', () => {
  const idMap = new Map([
    ['l2y-diagram-1', 'l2y-diagram-1-p1'],
    ['node.1', 'node.1-p1'],
    ['arrow', 'arrow-p1'],
  ]);
  const css = [
    '#l2y-diagram-1{color:#333;background:#ffffff;}',
    '#l2y-diagram-1 .node{marker-end:url(#arrow);}',
    '#l2y-diagram-1_flowchart-v2-pointEnd{fill:#000;}',
    '#l2y-diagram-1.active,#l2y-diagram-1:root{stroke:#abcdef;}',
    '#node\\.1{opacity:0.9;}',
  ].join('\n');

  const result = rewriteSvgCssIds(css, idMap);
  assert.equal(
    result,
    [
      '#l2y-diagram-1-p1{color:#333;background:#ffffff;}',
      '#l2y-diagram-1-p1 .node{marker-end:url(#arrow-p1);}',
      '#l2y-diagram-1_flowchart-v2-pointEnd{fill:#000;}',
      '#l2y-diagram-1-p1.active,#l2y-diagram-1-p1:root{stroke:#abcdef;}',
      '#node\\.1-p1{opacity:0.9;}',
    ].join('\n'),
  );
});

test('rewriteIdRefList replaces whitespace-separated IDREFs and keeps unmatched tokens', () => {
  const idMap = new Map([
    ['title-1', 'title-1-p'],
    ['desc-2', 'desc-2-p'],
  ]);
  assert.equal(
    rewriteIdRefList('title-1  other   desc-2', idMap),
    'title-1-p  other   desc-2-p',
  );
});

test('parseSvgViewBox and parseSvgLength validate finite positive SVG dimensions', () => {
  assert.deepEqual(parseSvgViewBox('-10 -20 400 300'), {
    minX: -10,
    minY: -20,
    width: 400,
    height: 300,
  });
  assert.deepEqual(parseSvgViewBox('0,0,800,600'), {
    minX: 0,
    minY: 0,
    width: 800,
    height: 600,
  });
  assert.equal(parseSvgViewBox('0 0 0 100'), null);
  assert.equal(parseSvgViewBox('0 0 100'), null);
  assert.equal(parseSvgViewBox('0 0 NaN 100'), null);

  assert.equal(parseSvgLength('320'), 320);
  assert.equal(parseSvgLength(' 480.5px '), 480.5);
  assert.equal(parseSvgLength('100%'), null);
  assert.equal(parseSvgLength('auto'), null);
  assert.equal(parseSvgLength('0px'), null);
});

test('computeFitTransform and getScaleBounds handle large, small, and narrow viewports', () => {
  const largeFit = computeFitTransform({ width: 1000, height: 600 }, { width: 2000, height: 1000 });
  assert.equal(largeFit.scale, (1000 - 64) / 2000);
  assert.equal(largeFit.x, 32);
  assert.ok(Math.abs(largeFit.y - (600 - 1000 * largeFit.scale) / 2) < 1e-9);

  const smallFit = computeFitTransform({ width: 1000, height: 800 }, { width: 100, height: 50 });
  assert.equal(smallFit.scale, DIAGRAM_FIT_MAX_SCALE);
  assert.equal(smallFit.x, (1000 - 150) / 2);
  assert.equal(smallFit.y, (800 - 75) / 2);

  const tinyFit = computeFitTransform({ width: 120, height: 100 }, { width: 4000, height: 4000 });
  assert.equal(tinyFit.scale, DIAGRAM_MIN_SCALE_FLOOR);

  const narrowBounds = getScaleBounds(0.2);
  assert.equal(narrowBounds.minScale, 0.1);
  assert.equal(narrowBounds.maxScale, 5);
});

test('zoomAtPoint keeps cursor anchor mapped to the same diagram coordinate and clamps scale', () => {
  const start = { scale: 1, x: 100, y: 50 };
  const anchorX = 320;
  const anchorY = 190;
  const contentXBefore = (anchorX - start.x) / start.scale;
  const contentYBefore = (anchorY - start.y) / start.scale;

  const bounds = { minScale: 0.25, maxScale: 4 };
  const zoomed = zoomAtPoint(start, 2.5, anchorX, anchorY, bounds);
  const contentXAfter = (anchorX - zoomed.x) / zoomed.scale;
  const contentYAfter = (anchorY - zoomed.y) / zoomed.scale;

  assert.equal(zoomed.scale, 2.5);
  assert.ok(Math.abs(contentXAfter - contentXBefore) < 1e-9);
  assert.ok(Math.abs(contentYAfter - contentYBefore) < 1e-9);

  const clampedMax = zoomAtPoint(start, 10, anchorX, anchorY, bounds);
  assert.equal(clampedMax.scale, 4);
  const clampedMin = zoomAtPoint(start, 0.05, anchorX, anchorY, bounds);
  assert.equal(clampedMin.scale, 0.25);
});

test('computeWheelZoomFactor normalizes deltaMode, direction, ctrl pinch sensitivity, and clamping', () => {
  const zoomIn = computeWheelZoomFactor(-100, 0, false, 800);
  const zoomOut = computeWheelZoomFactor(100, 0, false, 800);
  assert.ok(zoomIn > 1);
  assert.ok(zoomOut < 1);
  assert.ok(Math.abs(zoomIn * zoomOut - 1) < 1e-9);

  const lineFactor = computeWheelZoomFactor(-5, 1, false, 800);
  const pxFactor = computeWheelZoomFactor(-80, 0, false, 800);
  assert.equal(lineFactor, pxFactor);

  const pageFactor = computeWheelZoomFactor(-1, 2, false, 800);
  const clampedFactor = computeWheelZoomFactor(-240, 0, false, 800);
  assert.equal(pageFactor, clampedFactor);

  const pinchIn = computeWheelZoomFactor(-50, 0, true, 800);
  const normalIn = computeWheelZoomFactor(-50, 0, false, 800);
  assert.ok(pinchIn > normalIn);
});

test('computePinchTransform scales around pinch midpoint and applies simultaneous pan', () => {
  const viewportRect = { left: 100, top: 50, width: 800, height: 600 };
  const start = {
    distance: 100,
    midX: 400,
    midY: 300,
    transform: { scale: 1, x: 200, y: 150 },
  };
  // Content point under start midpoint: (400 - 200) / 1 = 200, (300 - 150) / 1 = 150
  const p1 = { x: 420, y: 390 };
  const p2 = { x: 620, y: 390 };
  // New distance = 200 (2x scale), new midpoint in viewport = (520 - 100, 390 - 50) = (420, 340)
  const result = computePinchTransform(
    start,
    p1,
    p2,
    viewportRect,
    { minScale: 0.25, maxScale: 5 },
    { width: 400, height: 300 },
  );

  assert.equal(result.scale, 2);
  assert.equal((420 - result.x) / result.scale, 200);
  assert.equal((340 - result.y) / result.scale, 150);
});
