import { cors } from 'hono/cors';

export const localCors = cors({
  origin: ['http://127.0.0.1:5173', 'http://localhost:5173'],
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'x-l2y-token', 'x-l2y-instance'],
});
