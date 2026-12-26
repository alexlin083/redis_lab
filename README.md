# redis-lab

Redis 練習：API Rate Limiter 與即時監控儀表板。預計網址 `https://alex-lin-lab.com/redis-lab/`

## 在本機執行

```bash
echo "REDIS_PASSWORD=$(openssl rand -hex 24)" > .env
docker compose up --build -d
open http://localhost:3200
```

停止並移除容器：`docker compose down`

## 測試

測試會寫入 Redis，因此使用另外的臨時容器：

```bash
docker run --rm -d --name redis-lab-test -p 127.0.0.1:6390:6379 redis:7-alpine
npm ci && npm test
docker stop redis-lab-test
```

## 程式在哪裡

| 檔案 | 內容 |
| --- | --- |
| `src/limiter.js` | Fixed Window 與 Sliding Window 演算法、Express middleware、Fail-Open |
| `src/sliding-window.lua` | Sliding Window 的原子檢查與寫入 |
| `src/scripts.js` | 把 Lua Script 註冊成 Redis 指令 |
| `src/redis.js` | 連線、重連、逾時 |
| `src/stats.js` | 每秒統計、阻擋排行、SSE 推送 |
| `src/server.js` | 路由 |
| `tests/limiter.test.js` | 併發、TTL、視窗交界、Redis 故障 |

## Redis Key

| Key | 型別 | TTL | 用途 |
| --- | --- | --- | --- |
| `ratelimit:fixed:{scope}:{ip}:{視窗編號}` | String | 一個視窗 | 該 IP 在這個視窗的請求次數 |
| `ratelimit:sliding:{scope}:{ip}` | ZSET | 一個視窗 | 該 IP 最近一個視窗內每次放行的時間，最多保留 `RATE_LIMIT` 筆 |
| `stats:sec:{秒}` | Hash | 120 秒 | 該秒兩種演算法的放行與阻擋次數，即時圖表使用 |
| `stats:blocked:{日期}` | ZSET | 2 天 | 當天（台北時間）各 IP 被擋次數，最多 1000 名 |

## 進度

- [x] 第一階段：Fixed Window、Fail-Open、點擊測試頁
- [x] 第二階段：Sliding Window，與 Fixed Window 並排比較
- [x] 第三階段：SSE 即時圖表、Top Blocked IPs（公開頁面遮罩 IP）
- [x] Sliding Window 改用 Lua Script
- [ ] 上線：見 [部署說明](docs/部署說明.md)
