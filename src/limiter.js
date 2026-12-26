import { randomUUID } from 'node:crypto';
import { withTimeout } from './redis.js';

/**
 * Fixed Window：把時間切成固定長度的格子，每格一個計數器。
 * Key 例：ratelimit:fixed:demo:203.0.113.5:179826073
 * @param {import('redis').RedisClientType} redis Redis client。
 * @param {{scope: string, id: string, limit: number, windowSeconds: number, now?: number}} options 規則與對象。
 * @returns {Promise<{allowed: boolean, limit: number, remaining: number, resetMs: number}>} 判斷結果。
 */
export async function fixedWindow(redis, { scope, id, limit, windowSeconds, now = Date.now() }) {
  const windowMs = windowSeconds * 1000;
  const slot = Math.floor(now / windowMs);
  const key = `ratelimit:fixed:${scope}:${id}:${slot}`;
  // INCR 一個指令就完成「加一並回傳」，同時來 100 個請求也會各自拿到不同的數字。
  // 包在 MULTI 裡，確保不會只加了次數卻沒設 TTL，留下永遠不消失的 key。
  const [count] = await redis.multi().incr(key).expire(key, windowSeconds, 'NX').exec();
  return { allowed: count <= limit, limit, remaining: Math.max(0, limit - count), resetMs: (slot + 1) * windowMs - now };
}

/**
 * Sliding Window Log：記下每次放行的時間，只看「從現在往回算」的一個視窗，沒有固定交界。
 * Key 例：ratelimit:sliding:demo:203.0.113.5（ZSET，score 是請求時間）
 * @param {import('redis').RedisClientType} redis Redis client。
 * @param {{scope: string, id: string, limit: number, windowSeconds: number, now?: number}} options 規則與對象。
 * @returns {Promise<{allowed: boolean, limit: number, remaining: number, resetMs: number}>} 判斷結果；resetMs 是最舊一筆過期、空出名額的時間。
 */
export async function slidingWindow(redis, { scope, id, limit, windowSeconds, now = Date.now() }) {
  const windowMs = windowSeconds * 1000;
  const key = `ratelimit:sliding:${scope}:${id}`;
  const member = randomUUID();
  // 先寫入再計數，並包在 MULTI 裡。若改成「先查次數、再決定要不要寫入」，
  // 同時到達的請求會在寫入前都看到還有名額，結果全部放行（Race Condition）。
  const [, , count, [oldest]] = await redis.multi()
    .zRemRangeByScore(key, '-inf', now - windowMs)
    .zAdd(key, { score: now, value: member })
    .zCard(key)
    .zRangeWithScores(key, 0, 0)
    .pExpire(key, windowMs)
    .exec();
  const allowed = count <= limit;
  // 被擋下的請求不佔名額，所以收回自己那一筆；否則一直點的人永遠等不到名額。
  // 不必等結果：同一條連線的指令會依序執行，收回一定早於下一次檢查。
  if (!allowed) redis.zRem(key, member).catch(() => {});
  return { allowed, limit, remaining: Math.max(0, limit - count), resetMs: Math.max(0, oldest.score + windowMs - now) };
}

/**
 * 把限流演算法包成 Express middleware，業務程式不需要知道限流的存在。
 * @param {{redis: object, algorithm: Function, scope: string, rule: {limit: number, windowSeconds: number}, timeoutMs: number, onResult?: Function}} options 設定；onResult 收到每次的結果，失敗不影響請求。
 * @returns {import('express').RequestHandler} middleware。
 */
export function rateLimiter({ redis, algorithm, scope, rule, timeoutMs, onResult }) {
  let lastLog = 0;
  return async (req, res, next) => {
    let result;
    try {
      result = await withTimeout(algorithm(redis, { scope, id: req.ip, ...rule }), timeoutMs);
    } catch (error) {
      // Fail-Open：Redis 壞掉時寧可暫時不限流，也不要讓整個 API 一起停擺
      if (Date.now() - lastLog > 5000) {
        lastLog = Date.now();
        console.error(JSON.stringify({ event: 'ratelimit.bypassed', scope, reason: error.message }));
      }
      res.set('X-RateLimit-Status', 'bypassed');
      return next();
    }
    // 統計不必等：寫入失敗頂多少算一次，不該拖慢請求
    onResult?.({ id: req.ip, allowed: result.allowed })?.catch(() => {});
    const resetSeconds = Math.ceil(result.resetMs / 1000);
    res.set({ 'X-RateLimit-Status': 'active', 'X-RateLimit-Limit': String(result.limit), 'X-RateLimit-Remaining': String(result.remaining), 'X-RateLimit-Reset': String(resetSeconds) });
    if (result.allowed) return next();
    return res.set('Retry-After', String(resetSeconds)).status(429).json({ error: '請求太頻繁，請稍後再試' });
  };
}
