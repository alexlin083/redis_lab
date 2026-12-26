import { createClient } from 'redis';
import { scripts } from './scripts.js';

/**
 * 建立 Redis 連線，斷線時在背景持續重連。
 * @param {{host: string, port: number, password?: string}} options 連線設定。
 * @returns {import('redis').RedisClientType} Redis client。
 */
export function openRedis({ host, port, password }) {
  const client = createClient({
    password,
    scripts,
    // 預設會把斷線期間的指令排隊等重連，請求就會卡住；關閉後立刻失敗，才能馬上放行
    disableOfflineQueue: true,
    socket: { host, port, connectTimeout: 1000, reconnectStrategy: (retries) => Math.min(100 * 2 ** Math.min(retries, 6), 3000) },
  });
  let down = false;
  // 沒有監聽 error 事件時 Node.js 會直接結束程式；重連期間只記第一次，避免洗版
  client.on('error', (error) => {
    if (!down) console.error(JSON.stringify({ event: 'redis.down', code: error.code ?? error.name }));
    down = true;
  });
  client.on('ready', () => { down = false; console.log(JSON.stringify({ event: 'redis.ready' })); });
  client.connect().catch(() => {});
  return client;
}

/**
 * 限制等待時間；逾時視為失敗。
 * @template T
 * @param {Promise<T>} promise Redis 指令。
 * @param {number} ms 最多等幾毫秒。
 * @returns {Promise<T>} 指令結果。
 */
export function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('REDIS_TIMEOUT')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
