import { cors } from 'hono/cors';

export function resolveAllowedLocalOrigins(webPortEnv = process.env.L2Y_WEB_PORT): Set<string> {
  const parsed = Number.parseInt(webPortEnv ?? '', 10);
  const port = Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : 5173;
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

export const localCors = cors({
  origin: (origin) => (resolveAllowedLocalOrigins().has(origin) ? origin : null),
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'x-l2y-token', 'x-l2y-instance'],
});
