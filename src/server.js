import express from 'express';
import { ROOT } from './config.js';
import { recordResult, createStatsStream } from './stats.js';
import { fixedWindow, rateLimiter, slidingWindow } from './limiter.js';

/**
 * 建立網站。路徑前綴 /redis-lab 之後由 Caddy 移除，程式本身不需要知道。
 * @param {{config: object, redis: object}} options 相依物件。
 * @returns {import('express').Express} Express app。
 */
export function createApp({ config, redis }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.behindProxy ? 1 : false);
  app.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache' });
    next();
  });
  app.use(express.static(`${ROOT}public`));

  const api = express.Router();
  // Redis 斷線時網站仍可服務，所以 ok 一律為 true，另外回報 Redis 狀態
  api.get('/health', (req, res) => res.json({ ok: true, redis: redis.isReady }));
  api.get('/setup', (req, res) => res.json({ rule: config.rule, version: config.version, now: Date.now() }));

  // 兩種演算法用同一條規則、各自計數，才能公平比較
  for (const [name, algorithm] of Object.entries({ fixed: fixedWindow, sliding: slidingWindow })) {
    const limiter = rateLimiter({ redis, algorithm, scope: 'demo', rule: config.rule, timeoutMs: config.redisTimeoutMs,
      onResult: (result) => recordResult(redis, { algorithm: name, ...result }) });
    api.post(`/test/${name}`, limiter, (req, res) => res.json({ ok: true }));
  }

  const stream = createStatsStream({ redis, timeoutMs: 500 });
  api.get('/stats/stream', stream.handler);
  app.locals.closeStreams = stream.close;

  api.use((req, res) => res.status(404).json({ error: '找不到 API' }));
  app.use('/api', api);
  return app;
}
