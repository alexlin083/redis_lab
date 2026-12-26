import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * 讀取正整數設定；填錯時直接拒絕啟動，避免限流規則默默失效。
 * @param {NodeJS.ProcessEnv} source 環境參數。
 * @param {string} name 參數名稱。
 * @param {number} fallback 預設值。
 * @returns {number} 正整數。
 */
function positiveInt(source, name, fallback) {
  const value = Number(source[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} 必須是正整數`);
  return value;
}

/**
 * 由環境參數建立設定。
 * @param {NodeJS.ProcessEnv} [source=process.env] 環境參數。
 * @returns {object} 設定。
 */
export function readConfig(source = process.env) {
  return {
    version: source.APP_VERSION || null,
    commit: source.APP_COMMIT || null,
    // 只有正式站前面有 Caddy，才能相信它提供的 X-Forwarded-For
    behindProxy: source.BEHIND_PROXY === 'true',
    port: positiveInt(source, 'PORT', 3200),
    redis: {
      host: source.REDIS_HOST || '127.0.0.1',
      port: positiveInt(source, 'REDIS_PORT', 6379),
      password: source.REDIS_PASSWORD || undefined,
    },
    redisTimeoutMs: positiveInt(source, 'REDIS_TIMEOUT_MS', 100),
    rule: {
      limit: positiveInt(source, 'RATE_LIMIT', 10),
      windowSeconds: positiveInt(source, 'RATE_WINDOW_SECONDS', 10),
    },
  };
}
