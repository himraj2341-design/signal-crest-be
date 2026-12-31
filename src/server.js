import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { createFreshwayClient } from './services/freshwayClient.js';
import { createMaxcashClient } from './services/maxcashClient.js';
import { createIpChecker } from './services/ipCheck.js';
import { createFreshwayLog } from './utils/freshwayLog.js';
import { logger } from './utils/logger.js';

// Values already in the environment win over .env.
if (existsSync('.env')) process.loadEnvFile('.env');

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const freshwayLog = createFreshwayLog({
  enabled: config.freshwayLogEnabled,
  dir: config.freshwayLogDir,
  fullPii: config.freshwayLogFullPii,
  retentionDays: config.freshwayLogRetentionDays,
});
if (config.freshwayLogFullPii) {
  logger.warn('freshway_log.full_pii', { message: 'Full SSN, bank account and licence numbers are written to the request log' });
}
const freshwayClient = createFreshwayClient(config, { log: freshwayLog });
const maxcashLog = createFreshwayLog({
  enabled: config.freshwayLogEnabled,
  dir: config.freshwayLogDir,
  fullPii: config.freshwayLogFullPii,
  retentionDays: config.freshwayLogRetentionDays,
  name: 'maxcash',
});
const maxcashClient = createMaxcashClient(config, { log: maxcashLog });
const ipChecker = createIpChecker(config);
const app = createApp(config, freshwayClient, ipChecker, maxcashClient);

const server = app.listen(config.port, config.host, () => {
  logger.info('server.started', {
    host: config.host,
    port: config.port,
    network: config.leadNetwork,
    ...(config.leadNetwork === 'maxcash'
      ? { maxcash: config.maxcashUrl, maxcashTestMode: config.maxcashTestMode }
      : { freshway: config.freshwayBaseUrl }),
    nodeEnv: config.nodeEnv,
    ipCheck: config.ipCheckEnabled ? ipChecker.providers : 'disabled',
  });
});
// Longer than the worst-case Freshway call (retries included).
server.requestTimeout = 120_000;

function shutdown(signal) {
  logger.info('server.stopping', { signal });
  server.close(async () => {
    await Promise.all([freshwayClient.close(), maxcashClient.close()]);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 60_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
