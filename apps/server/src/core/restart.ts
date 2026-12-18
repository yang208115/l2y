import { randomUUID } from 'node:crypto';
import { isLoopbackHost } from '../siwc/constants.js';

export const RESTART_EXIT_CODE = 75;

export class ServerRestart {
  readonly instanceId = randomUUID();
  pending = false;

  constructor(
    private readonly host: string,
    private readonly supervised: boolean,
    private readonly busy: () => boolean,
  ) {}

  request(headers: Headers) {
    const origin = URL.parse(headers.get('origin') ?? '');
    if (!isLoopbackHost(this.host) || !origin || !isLoopbackHost(origin.hostname)
      || !['http:', 'https:'].includes(origin.protocol) || headers.get('sec-fetch-site') === 'cross-site') {
      return { status: 403, error: '只能从本机网页重启本地后端。' } as const;
    }
    if (!this.supervised) {
      return { status: 503, error: '当前启动方式不支持重启，请用 pnpm dev、pnpm dev:stable 或服务端的 pnpm start 启动。' } as const;
    }
    if (headers.get('x-l2y-instance') !== this.instanceId || this.pending) {
      return { status: 409, error: '后端正在重启或已更换实例，请稍后重试。' } as const;
    }
    if (this.busy()) {
      return { status: 409, error: '还有任务在运行或等待审批，请先完成或取消任务。' } as const;
    }
    this.pending = true;
    return null;
  }
}
