#!lua
-- 第一行不能刪：有它，Redis 7 才會在記憶體滿時拒絕整段腳本；否則先執行過刪除後，後面的寫入就不再受 maxmemory 限制
--
-- Sliding Window 限流。Redis 執行整段腳本時不會插入其他指令，所以「先查、再決定要不要寫」是安全的。
-- KEYS[1] 這個 IP 的 ZSET
-- ARGV[1] 現在時間（毫秒）  ARGV[2] 視窗長度（毫秒）  ARGV[3] 上限  ARGV[4] 這次請求的編號
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])

-- 1. 刪掉已經離開視窗的紀錄
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)

-- 2. 還有名額才寫入；被擋下的請求完全不留紀錄
local count = redis.call('ZCARD', key)
local allowed = 0
if count < limit then
  redis.call('ZADD', key, now, ARGV[4])
  redis.call('PEXPIRE', key, window)
  count = count + 1
  allowed = 1
end

-- 3. 最舊的一筆過期時，就會空出下一個名額
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local reset = math.max(0, tonumber(oldest[2]) + window - now)
return { allowed, math.max(0, limit - count), reset }
