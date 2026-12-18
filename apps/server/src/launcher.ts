import { fork } from 'node:child_process';
import { RESTART_EXIT_CODE } from './core/restart.js';

// Keep the original environment here so each new server re-reads .env.
const entry = new URL(import.meta.url.endsWith('.ts') ? './index.ts' : './index.js', import.meta.url);
let stopping = false;

function launch() {
  const child = fork(entry, ['--supervised'], { stdio: 'inherit' });
  function stop(signal: NodeJS.Signals) {
    stopping = true;
    child.kill(signal);
  }

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.once('exit', (code) => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (!stopping && code === RESTART_EXIT_CODE) {
      launch();
    } else {
      process.exitCode = stopping ? 0 : code ?? 1;
    }
  });
}

launch();
