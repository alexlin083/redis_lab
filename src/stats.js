import { withTimeout } from './redis.js';

const SECONDS = 60;
const TOP = 5;
const RANK_MAX = 1000;
const DAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' });
export const FIELDS = ['fixed:allowed', 'fixed:blocked', 'sliding:allowed', 'sliding:blocked'];

const secondKey = (second) => `stats:sec:${second}`;
const rankKey = (now) => `stats:blocked:${DAY.format(now)}`;

/**
 * 遮罩 IP，公開頁面只看得出大概來源。
 * @param {string} ip 完整 IP。
 * @returns {string} IPv4 保留前兩段，IPv6 保留前兩組。
 */
export function maskIp(ip) {
  const v4 = ip.replace(/^::ffff:/i, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) return `${v4.split('.').slice(0, 2).join('.')}.x.x`;
  return `${ip.split(':').slice(0, 2).join(':')}:x`;
}

/**
 * 記錄一次限流結果。只累加數字，不保存每次請求，所以流量再大，記憶體也不會跟著成長。
 * @param {import('redis').RedisClientType} redis Redis client。
 * @param {{algorithm: string, id: string, allowed: boolean, now?: number}} result 結果。
 * @returns {Promise<unknown>} 寫入結果。
 */
export function recordResult(redis, { algorithm, id, allowed, now = Date.now() }) {
  const key = secondKey(Math.floor(now / 1000));
  const multi = redis.multi().hIncrBy(key, `${algorithm}:${allowed ? 'allowed' : 'blocked'}`, 1).expire(key, SECONDS * 2);
  if (!allowed) {
    const rank = rankKey(now);
    // 只留前 1000 名，避免大量不同 IP 把記憶體用完
    multi.zIncrBy(rank, 1, id).zRemRangeByRank(rank, 0, -RANK_MAX - 1).expire(rank, 2 * 24 * 60 * 60);
  }
  return multi.exec();
}

/**
 * 讀取儀表板需要的資料。
 * @param {import('redis').RedisClientType} redis Redis client。
 * @param {number} [now] 現在時間。
 * @returns {Promise<{seconds: number[][], top: {value: string, score: number}[]}>} 由舊到新的 60 秒（欄位順序同 FIELDS），以及今日排行。
 */
export async function readStats(redis, now = Date.now()) {
  const current = Math.floor(now / 1000);
  const multi = redis.multi();
  for (let i = SECONDS - 1; i >= 0; i -= 1) multi.hmGet(secondKey(current - i), FIELDS);
  multi.zRangeWithScores(rankKey(now), 0, TOP - 1, { REV: true });
  const rows = await multi.exec();
  const top = rows.pop();
  return { seconds: rows.map((row) => row.map(Number)), top };
}

/**
 * 以 SSE 推送儀表板。所有訪客共用一個計時器，因此 Redis 的讀取量不會隨人數增加；沒有人在看時就停止。
 * @param {{redis: object, timeoutMs: number, maxClients?: number, maxPerIp?: number}} options 設定。
 * @returns {{handler: import('express').RequestHandler, close: () => void}} 路由與關閉函式。
 */
export function createStatsStream({ redis, timeoutMs, maxClients = 100, maxPerIp = 5 }) {
  const clients = new Map();
  let timer = null;
  let busy = false;

  async function push() {
    if (busy) return;
    busy = true;
    let stats = null;
    try { stats = await withTimeout(readStats(redis), timeoutMs); } catch { /* 前端會顯示 Redis 無法使用 */ }
    busy = false;
    for (const [res, ip] of clients) {
      // 對方收得太慢就斷開，避免資料堆在伺服器記憶體；瀏覽器會自動重連
      if (res.writableLength > 64 * 1024) { res.destroy(); continue; }
      const data = stats
        ? { redis: true, seconds: stats.seconds, top: stats.top.map(({ value, score }) => ({ ip: maskIp(value), count: score, you: value === ip })) }
        : { redis: false };
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    }
  }

  return {
    handler(req, res) {
      const sameIp = [...clients.values()].filter((ip) => ip === req.ip).length;
      if (clients.size >= maxClients || sameIp >= maxPerIp) return res.status(503).json({ error: '即時連線數已滿' });
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' });
      res.flushHeaders();
      clients.set(res, req.ip);
      res.on('error', () => {});
      res.on('close', () => {
        clients.delete(res);
        if (!clients.size) { clearInterval(timer); timer = null; }
      });
      timer ??= setInterval(push, 1000);
      return push();
    },
    close() { for (const res of clients.keys()) res.end(); },
  };
}
