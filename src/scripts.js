import { readFileSync } from 'node:fs';
import { defineScript } from 'redis';

/**
 * 註冊到 client 的 Lua Script，之後可以像一般指令一樣呼叫，例如 redis.slidingWindow(...)。
 * 套件平常用 EVALSHA 只傳腳本的雜湊值；Redis 重啟後找不到腳本時，會自動改用 EVAL 重送全文。
 */
export const scripts = {
  slidingWindow: defineScript({
    SCRIPT: readFileSync(new URL('./sliding-window.lua', import.meta.url), 'utf8'),
    NUMBER_OF_KEYS: 1,
    parseCommand(parser, key, now, windowMs, limit, member) {
      parser.pushKey(key);
      parser.push(String(now), String(windowMs), String(limit), member);
    },
    transformReply: ([allowed, remaining, resetMs]) => ({ allowed: allowed === 1, remaining, resetMs }),
  }),
};
