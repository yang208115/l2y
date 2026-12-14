#!/usr/bin/env node
const { L2Y_TASK_ID: taskId, L2Y_CALLBACK_URL: url, L2Y_TOKEN: token } = process.env;
if (!taskId || !url) process.exit(0);

async function forward() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) return;
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const eventName = process.argv[2] || payload.hook_event_name || payload.hookEventName;
  if (!eventName) return;

  // Leave time for the gate's five-minute timeout to return an explicit denial.
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(eventName === 'PermissionRequest' ? 305_000 : 1500),
    headers: { 'content-type': 'application/json', 'x-l2y-token': token || '' },
    body: JSON.stringify({ taskId, eventName, payload }),
  });
  if (!response.ok || response.status === 204) return;
  const decision = await response.json();
  if (decision && typeof decision === 'object' && Object.keys(decision).length) {
    process.stdout.write(JSON.stringify(decision) + '\n');
  }
}

// Exit code 2 blocks Codex. A broken bridge must not interrupt a terminal session.
process.stdout.on('error', () => process.exit(0));
forward().catch(() => process.exit(0));
