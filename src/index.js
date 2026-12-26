import { readConfig } from './config.js';
import { openRedis } from './redis.js';
import { createApp } from './server.js';

const config = readConfig();
const redis = openRedis(config.redis);
const server = createApp({ config, redis }).listen(config.port, (error) => {
  if (error) throw error;
  console.log(JSON.stringify({ event: 'server.started', port: config.port, rule: config.rule }));
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { server.close(() => { redis.destroy(); process.exit(0); }); server.closeIdleConnections(); setTimeout(() => process.exit(0), 5000).unref(); });
}
