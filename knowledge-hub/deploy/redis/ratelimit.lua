-- KnowledgeHub 分布式限流：Redis + Lua 令牌桶（原子执行，对齐 v1.0 09.1 / 8.1）
-- KEYS[1] = 桶键，例如 rl:{tenantId}:{api}:{window}
-- ARGV[1] = rate（每秒补充令牌数）
-- ARGV[2] = burst（桶容量上限）
-- ARGV[3] = now（当前毫秒时间戳，Redis TIME 由调用方传入以保证可测试性）
-- ARGV[4] = ttl（毫秒，桶空闲过期时间；建议 >= ceil(burst / rate * 1000)）
-- 返回 {allowed, remaining, reset}：allowed ∈ {0,1}，remaining 为剩余整数令牌，
-- reset 为距下一个可用令牌的毫秒数（allowed=1 时为 0）。
local key   = KEYS[1]
local rate  = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local now   = tonumber(ARGV[3])
local ttl   = tonumber(ARGV[4])

if not rate or not burst or not now or not ttl or rate <= 0 or burst <= 0 or ttl <= 0 then
  return {0, 0, -1}
end

local state = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if not tokens or not ts then
  tokens = burst
  ts = now
end

-- 按经过时间补充令牌，不超过桶容量；时钟回拨时不倒扣
local elapsed = math.max(0, now - ts) / 1000.0
tokens = math.min(burst, tokens + elapsed * rate)

local allowed = 0
local reset = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  reset = math.ceil((1 - tokens) / rate * 1000)
end

redis.call('HSET', key, 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', key, ttl)
return {allowed, math.floor(tokens), reset}
