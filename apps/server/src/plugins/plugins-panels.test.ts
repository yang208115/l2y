import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { PluginPreview } from '@l2y/shared';
import { createHarness } from './plugins.test-helpers.js';

test('Phase 2C panel plugin: template allowlist, event grant gating, snapshot sanitization, live SSE, disable revoke, upgrade invalidation', async (t) => {
  const h = createHarness(t);
  t.after(() => {
    h.streamRegistry.revoke('task-monitor');
  });

  // Create a room in wsA with a task containing sensitive sentinel strings.
  const room = h.repos.rooms.create({
    title: 'Stats Room',
    workspacePath: h.wsA,
    participants: ['personal'],
  }, 'default-personal');
  const seededTask = h.repos.tasks.create({
    id: 'task-stats-1',
    roomId: room.id,
    agent: 'personal',
    workspacePath: h.wsA,
    prompt: 'SECRET_PANEL_PROMPT_TEXT',
    inputArtifactIds: [],
    outputArtifactIds: [],
    status: 'completed',
    round: 1,
    startedAt: 1000,
    finishedAt: 2500,
  });
  h.repos.tasks.update(seededTask.id, {
    summary: 'SECRET_PANEL_SUMMARY_TEXT',
    error: 'SECRET_PANEL_ERROR_TEXT',
    usage: {
      inputTokens: 150,
      outputTokens: 60,
      totalTokens: 210,
      cachedInputTokens: 30,
    },
    telemetry: {
      model: 'gpt-4o-mini',
      stepCount: 2,
      modelTimeMs: 900,
      decodeTimeMs: 400,
      toolTimeMs: 300,
      firstTokenMs: 120,
      latestSpeedTokPerSec: 75,
    },
  });

  // 1. Reject disallowed non-host template (no custom JS allowed).
  const badDir = path.join(h.dir, 'bad-panel-plugin');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(
    path.join(badDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'bad-panel',
      name: 'Bad Panel',
      version: '0.1.0',
      contributes: {
        panels: [{ id: 'ui', title: 'Bad', template: 'custom_js', events: ['task_lifecycle'] }],
      },
    }),
  );
  const badPreviewRes = await h.app.request('/api/plugins/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: badDir, workspacePath: h.wsA }),
  });
  assert.equal(badPreviewRes.status, 400);

  // 2. Preview & install valid panel-only plugin -> starts disabled -> 403 on snapshot & events.
  const panelDir = path.join(h.dir, 'task-monitor-plugin');
  fs.mkdirSync(panelDir, { recursive: true });
  const writePanelManifest = (title: string, version: string) => {
    fs.writeFileSync(
      path.join(panelDir, 'plugin.json'),
      JSON.stringify({
        apiVersion: 1,
        id: 'task-monitor',
        name: '任务监控',
        version,
        contributes: {
          panels: [
            {
              id: 'stats',
              title,
              description: '宿主渲染的本房间任务统计面板',
              icon: 'bar_chart',
              template: 'room_task_stats',
              events: ['task_lifecycle', 'task_usage'],
            },
          ],
        },
      }),
    );
  };
  writePanelManifest('本房间任务统计', '0.1.0');

  const previewRes = await h.app.request('/api/plugins/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: panelDir, workspacePath: h.wsA }),
  });
  assert.equal(previewRes.status, 200);
  const preview = (await previewRes.json()) as PluginPreview;
  assert.equal(preview.panels.length, 1);
  assert.equal(preview.panels[0].slug, 'task-monitor-stats');

  const installRes = await h.app.request('/api/plugins/install', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: panelDir, expectedDigest: preview.digest }),
  });
  assert.equal(installRes.status, 201);

  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    403,
  );
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/events`)).status,
    403,
  );

  // 3. Enable WITHOUT grantedEvents -> still 403 on snapshot.
  const enableNoGrantsRes = await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePath: h.wsA, enabled: true }),
  });
  assert.equal(enableNoGrantsRes.status, 200);
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    403,
  );

  // 4. Enable with task_lifecycle ONLY -> visible in wsA, hidden in wsB, no usage fields or secrets.
  const enableLifecycleRes = await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspacePath: h.wsA,
      enabled: true,
      grants: {
        grantedTools: [],
        authorizedMcpIds: [],
        grantedEvents: ['task_lifecycle'],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      },
    }),
  });
  assert.equal(enableLifecycleRes.status, 200);

  const capsA = (await (
    await h.app.request(`/api/agents/personal/capabilities?workspacePath=${encodeURIComponent(h.wsA)}`)
  ).json()) as { panels: Array<{ id: string; grantedEvents: string[] }> };
  assert.equal(capsA.panels.length, 1);
  assert.deepEqual(capsA.panels[0].grantedEvents, ['task_lifecycle']);

  const capsB = (await (
    await h.app.request(`/api/agents/personal/capabilities?workspacePath=${encodeURIComponent(h.wsB)}`)
  ).json()) as { panels: Array<{ id: string }> };
  assert.equal(capsB.panels.length, 0);

  const snapLifecycleRes = await h.app.request(
    `/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`,
  );
  assert.equal(snapLifecycleRes.status, 200);
  const snapLifecycleText = await snapLifecycleRes.text();
  assert.equal(snapLifecycleText.includes('SECRET_PANEL_PROMPT_TEXT'), false);
  assert.equal(snapLifecycleText.includes('SECRET_PANEL_SUMMARY_TEXT'), false);
  assert.equal(snapLifecycleText.includes('SECRET_PANEL_ERROR_TEXT'), false);
  assert.equal(snapLifecycleText.includes('totalTokens'), false);
  const snapLifecycle = JSON.parse(snapLifecycleText) as {
    snapshot: { totals: { taskCount: number; completedCount: number; totalDurationMs: number } };
  };
  assert.equal(snapLifecycle.snapshot.totals.taskCount, 1);
  assert.equal(snapLifecycle.snapshot.totals.completedCount, 1);
  assert.equal(snapLifecycle.snapshot.totals.totalDurationMs, 1500);

  // 5. Re-authorize with both topics -> snapshot has usage & SSE streams live updates until disabled.
  await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspacePath: h.wsA,
      enabled: true,
      grants: {
        grantedTools: [],
        authorizedMcpIds: [],
        grantedEvents: ['task_lifecycle', 'task_usage'],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      },
    }),
  });

  const snapBoth = (await (
    await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)
  ).json()) as {
    snapshot: { totals: { totalTokens: number; totalDurationMs: number } };
  };
  assert.equal(snapBoth.snapshot.totals.totalTokens, 210);
  assert.equal(snapBoth.snapshot.totals.totalDurationMs, 1500);

  const sseRes = await h.app.request(
    `/api/plugins/task-monitor/panels/stats/rooms/${room.id}/events`,
  );
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let streamText = '';

  const readUntil = async (needle: string) => {
    const deadline = Date.now() + 2000;
    while (!streamText.includes(needle) && Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: boolean; value?: Uint8Array }>((resolve) =>
          setTimeout(() => resolve({ done: false }), 200),
        ),
      ]);
      if (next.done) break;
      if (next.value) streamText += decoder.decode(next.value, { stream: true });
    }
  };

  await readUntil('"type":"snapshot"');
  assert.equal(h.bus.listenerCount(room.id), 1);
  assert.equal(h.streamRegistry.activeCount('task-monitor'), 1);

  const liveTask = h.repos.tasks.update(seededTask.id, {
    usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 },
  })!;
  h.bus.emit(room.id, { type: 'task_updated', task: liveTask });
  await readUntil('"totalTokens":400');
  assert.equal(streamText.includes('SECRET_PANEL_PROMPT_TEXT'), false);
  assert.equal(streamText.includes('"type":"task_lifecycle"'), true);
  assert.equal(streamText.includes('"type":"task_usage"'), true);

  // Moving a different room must discard its queued events and leave this stream open.
  const other = h.repos.rooms.create({ title: 'Moving room', workspacePath: h.wsA }, 'default-personal');
  const otherRes = await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${other.id}/events`);
  const otherReader = otherRes.body!.getReader();
  assert.match(decoder.decode((await otherReader.read()).value), /"type":"snapshot"/);
  h.bus.emit(other.id, { type: 'room_updated', room: { ...other, title: 'Renamed' } });
  assert.equal(h.bus.listenerCount(other.id), 1);
  h.bus.emit(other.id, { type: 'task_updated', task: { ...liveTask, roomId: other.id } });
  const moved = h.repos.rooms.update(other.id, { workspacePath: h.wsB })!;
  h.bus.emit(other.id, { type: 'room_updated', room: moved });
  assert.equal(h.bus.listenerCount(other.id), 0);
  assert.equal(h.bus.listenerCount(room.id), 1);
  assert.equal(h.streamRegistry.activeCount('task-monitor'), 1);
  assert.equal((await otherReader.read()).done, true);

  // 6. Disabling plugin immediately revokes active stream and drops listener count to 0.
  await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePath: h.wsA, enabled: false }),
  });
  await reader.cancel().catch(() => {});
  assert.equal(h.bus.listenerCount(room.id), 0);
  assert.equal(h.streamRegistry.activeCount('task-monitor'), 0);
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    403,
  );

  // 7. Re-enable then upgrade plugin digest -> old activation invalidated -> 403 until re-authorized.
  await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspacePath: h.wsA,
      enabled: true,
      grants: {
        grantedTools: [],
        authorizedMcpIds: [],
        grantedEvents: ['task_lifecycle'],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      },
    }),
  });
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    200,
  );

  writePanelManifest('本房间任务统计 v2', '0.2.0');
  const upgradePreview = (await (
    await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: panelDir, workspacePath: h.wsA }),
    })
  ).json()) as PluginPreview;
  assert.notEqual(upgradePreview.digest, preview.digest);
  const upgradeRes = await h.app.request('/api/plugins/install', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: panelDir, expectedDigest: upgradePreview.digest }),
  });
  assert.equal(upgradeRes.status, 200);
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    403,
  );
});
