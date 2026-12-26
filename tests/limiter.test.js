import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { createClient } from 'redis';
import { readConfig } from '../src/config.js';
import { fixedWindow, slidingWindow } from '../src/limiter.js';
import { openRedis } from '../src/redis.js';
import { scripts } from '../src/scripts.js';
import { maskIp, readStats, recordResult } from '../src/stats.js';
import { createApp } from '../src/server.js';

// 需要一個可以隨意寫入的 Redis，位址由 TEST_REDIS_PORT 指定
const port = Number(process.env.TEST_REDIS_PORT || 6390);
const scope = `test-${process.pid}`;
let redis;
before(async () => { redis = createClient({ scripts, socket: { host: '127.0.0.1', port, reconnectStrategy: false } }); redis.on('error', () => {}); await redis.connect(); });
after(async () => {
  if (!redis?.isReady) return;
  for await (const keys of redis.scanIterator({ MATCH: `ratelimit:*:${scope}:*` })) if (keys.length) await redis.del(keys);
  await redis.close();
});

/** 啟動 app 並回傳網址。 */
async function serve(client, env = {}) {
  const server = createApp({ config: readConfig(env), redis: client }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

test('同時 100 個請求也只放行 limit 個', async () => {
  const now = Date.now();
  const results = await Promise.all(Array.from({ length: 100 }, () => fixedWindow(redis, { scope, id: 'burst', limit: 10, windowSeconds: 60, now })));
  assert.equal(results.filter((r) => r.allowed).length, 10);
});

test('key 有 TTL，不同 IP 各自計數', async () => {
  const now = 60_000 * 1000;
  await fixedWindow(redis, { scope, id: 'a', limit: 1, windowSeconds: 60, now });
  assert.equal((await fixedWindow(redis, { scope, id: 'a', limit: 1, windowSeconds: 60, now })).allowed, false);
  assert.equal((await fixedWindow(redis, { scope, id: 'b', limit: 1, windowSeconds: 60, now })).allowed, true);
  const ttl = await redis.ttl(`ratelimit:fixed:${scope}:a:1000`);
  assert.ok(ttl > 0 && ttl <= 60);
});

test('已知弱點：跨越視窗交界可以在極短時間內放行兩倍', async () => {
  const boundary = 60_000 * 2000;
  const hit = (now) => fixedWindow(redis, { scope, id: 'edge', limit: 10, windowSeconds: 60, now });
  const results = [];
  for (let i = 0; i < 10; i += 1) results.push(await hit(boundary - 1));
  for (let i = 0; i < 10; i += 1) results.push(await hit(boundary));
  assert.equal(results.filter((r) => r.allowed).length, 20);
});

test('Sliding：跨越 Fixed 的交界仍只放行 limit 個', async () => {
  const boundary = 60_000 * 2000;
  const hit = (now) => slidingWindow(redis, { scope, id: 'edge', limit: 10, windowSeconds: 60, now });
  const results = [];
  for (let i = 0; i < 10; i += 1) results.push(await hit(boundary - 1));
  for (let i = 0; i < 10; i += 1) results.push(await hit(boundary));
  assert.equal(results.filter((r) => r.allowed).length, 10);
});

test('Sliding：同時 100 個請求也只放行 limit 個，且只留下放行的紀錄', async () => {
  const results = await Promise.all(Array.from({ length: 100 }, () => slidingWindow(redis, { scope, id: 'burst', limit: 10, windowSeconds: 60 })));
  assert.equal(results.filter((r) => r.allowed).length, 10);
  const key = `ratelimit:sliding:${scope}:burst`;
  assert.equal(await redis.zCard(key), 10);
  const ttl = await redis.ttl(key);
  assert.ok(ttl > 0 && ttl <= 60);
});

test('Sliding：名額逐一恢復，被擋下的請求不佔名額', async () => {
  const start = 60_000 * 3000;
  const hit = (offset) => slidingWindow(redis, { scope, id: 'slide', limit: 2, windowSeconds: 60, now: start + offset });
  assert.equal((await hit(0)).allowed, true);
  assert.equal((await hit(30_000)).allowed, true);
  const blocked = await hit(59_999);
  assert.deepEqual([blocked.allowed, blocked.resetMs], [false, 1]);
  assert.equal((await hit(60_000)).allowed, true);
  assert.equal((await hit(60_001)).allowed, false);
});

test('Sliding：被擋下的請求不會害同時到達的下一個請求被誤擋', async () => {
  const start = 60_000 * 4000;
  const hit = (offset) => slidingWindow(redis, { scope, id: 'misblock', limit: 1, windowSeconds: 60, now: start + offset });
  await hit(0);
  // 前一個請求還差 1 毫秒所以被擋，後一個剛好等到名額
  const [early, onTime] = await Promise.all([hit(59_999), hit(60_000)]);
  assert.deepEqual([early.allowed, onTime.allowed], [false, true]);
});

test('Sliding：Redis 忘記腳本後（例如重啟）仍能運作', async () => {
  await redis.scriptFlush();
  assert.equal((await slidingWindow(redis, { scope, id: 'noscript', limit: 1, windowSeconds: 60 })).allowed, true);
});

test('Redis 記憶體滿時，兩種演算法都拒絕寫入', async () => {
  await redis.configSet('maxmemory', '1');
  try {
    const options = { scope, id: 'oom', limit: 1, windowSeconds: 60 };
    await assert.rejects(fixedWindow(redis, options));
    await assert.rejects(slidingWindow(redis, options), /OOM/);
  } finally { await redis.configSet('maxmemory', '0'); }
});

test('超過上限回 429；經過代理時以真實 IP 計數', async () => {
  const app = await serve(redis, { BEHIND_PROXY: 'true', RATE_LIMIT: '2', RATE_WINDOW_SECONDS: '3600' });
  const ip = () => `198.51.100.${Math.floor(Math.random() * 250)}-${process.hrtime.bigint()}`;
  const [one, two] = [ip(), ip()];
  const hit = (client) => fetch(`${app.url}/api/test/fixed`, { method: 'POST', headers: { 'X-Forwarded-For': client } });
  try {
    assert.deepEqual([(await hit(one)).status, (await hit(one)).status], [200, 200]);
    const blocked = await hit(one);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await hit(two)).status, 200);
  } finally { app.close(); }
});

test('Redis 連不上時放行', async () => {
  const client = openRedis({ host: '127.0.0.1', port: 1 });
  const app = await serve(client);
  try {
    const response = await fetch(`${app.url}/api/test/fixed`, { method: 'POST' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-ratelimit-status'), 'bypassed');
  } finally { app.close(); client.destroy(); }
});

test('Redis 連著卻不回應時，逾時後放行', async () => {
  // 只在連線交握時回應，之後的指令一律不理會
  const sockets = [];
  const frozen = createServer((socket) => { sockets.push(socket); socket.on('error', () => {}); socket.on('data', (data) => { if (!String(data).includes('INCR')) socket.write('+OK\r\n'.repeat((String(data).match(/^\*/gm) ?? []).length)); }); }).listen(0, '127.0.0.1');
  await once(frozen, 'listening');
  const client = openRedis({ host: '127.0.0.1', port: frozen.address().port });
  if (!client.isReady) await once(client, 'ready');
  const app = await serve(client);
  try {
    const started = Date.now();
    const response = await fetch(`${app.url}/api/test/fixed`, { method: 'POST' });
    assert.equal(response.headers.get('x-ratelimit-status'), 'bypassed');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 90 && elapsed < 600, `${elapsed}ms`);
  } finally { app.close(); client.destroy(); sockets.forEach((s) => s.destroy()); frozen.close(); }
});

test('IP 遮罩', () => {
  assert.equal(maskIp('203.0.113.5'), '203.0.x.x');
  assert.equal(maskIp('::ffff:203.0.113.5'), '203.0.x.x');
  assert.equal(maskIp('2001:b011:7000::1'), '2001:b011:x');
});

test('統計：每秒次數與阻擋排行', async () => {
  const now = Date.UTC(2001, 0, 1) + process.pid * 1000;
  const hit = (id, allowed) => recordResult(redis, { algorithm: 'sliding', id, allowed, now });
  await redis.del('stats:blocked:2001-01-01');
  await Promise.all([hit('a', true), hit('a', false), hit('b', false), hit('b', false)]);
  const { seconds, top } = await readStats(redis, now + 1000);
  assert.equal(seconds.length, 60);
  assert.deepEqual(seconds[58], [0, 0, 1, 3]);
  assert.deepEqual(top.map((row) => [row.value, row.score]), [['b', 2], ['a', 1]]);
});

/** 讀取 SSE 的第一筆資料。 */
async function firstEvent(url, headers) {
  const controller = new AbortController();
  const response = await fetch(`${url}/api/stats/stream`, { headers, signal: controller.signal });
  const { value } = await response.body.getReader().read();
  return { type: response.headers.get('content-type'), text: Buffer.from(value).toString(), stop: () => controller.abort() };
}

test('SSE：推送統計、不外洩完整 IP、限制每個 IP 的連線數', async () => {
  const app = await serve(redis, { BEHIND_PROXY: 'true' });
  const headers = { 'X-Forwarded-For': '198.51.100.77' };
  const streams = [];
  try {
    await redis.zIncrBy(`stats:blocked:${new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format()}`, 1e6, '198.51.100.77');
    for (let i = 0; i < 5; i += 1) streams.push(await firstEvent(app.url, headers));
    assert.match(streams[0].type, /^text\/event-stream/);
    const data = JSON.parse(streams[0].text.slice(6));
    assert.deepEqual([data.redis, data.top[0].ip, data.top[0].you], [true, '198.51.x.x', true]);
    assert.ok(!streams[0].text.includes('198.51.100.77'));
    assert.equal((await fetch(`${app.url}/api/stats/stream`, { headers })).status, 503);
  } finally { streams.forEach((s) => s.stop()); app.close(); }
});

test('SSE：Redis 斷線時連線仍在，並回報狀態', async () => {
  const client = openRedis({ host: '127.0.0.1', port: 1 });
  const app = await serve(client);
  let stream;
  try { stream = await firstEvent(app.url); assert.equal(stream.text, 'data: {"redis":false}\n\n'); } finally { stream?.stop(); app.close(); client.destroy(); }
});
