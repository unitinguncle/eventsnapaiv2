'use strict';

/**
 * src/workers/main.js  (v2)
 * Single entry point for all worker containers.
 * Role controlled by WORKER_TYPE env var:
 *   WORKER_TYPE=compression → compressionWorker.js
 *   WORKER_TYPE=indexing    → indexingWorker.js
 *
 * Prometheus metrics server starts on WORKER_METRICS_PORT.
 * Set per container in Portainer:
 *   compression worker: WORKER_METRICS_PORT=9092
 *   indexing worker:    WORKER_METRICS_PORT=9093
 */

require('dotenv').config();

const http = require('http');
const promClient = require('prom-client');
const redis = require('../db/redisClient');

const WORKER_TYPE = process.env.WORKER_TYPE || 'compression';
const METRICS_PORT = parseInt(process.env.WORKER_METRICS_PORT || '9092', 10);

// ── Prometheus metrics server ─────────────────────────────────────────────────
const register = new promClient.Registry();
promClient.collectDefaultMetrics({
  register,
  prefix: `eventsnapai_worker_${WORKER_TYPE}_`,
});

const metricsServer = http.createServer(async (req, res) => {
  if (req.url === '/metrics') {
    res.setHeader('Content-Type', register.contentType);
    res.end(await register.metrics());
  } else {
    res.writeHead(404);
    res.end();
  }
});

metricsServer.listen(METRICS_PORT, () => {
  console.log(`[worker:${WORKER_TYPE}] Metrics on :${METRICS_PORT}`);
});

// ── Load the correct worker ───────────────────────────────────────────────────
console.log(`[worker:main] Starting WORKER_TYPE=${WORKER_TYPE}`);

if (WORKER_TYPE === 'compression') {
  require('./compressionWorker');
} else if (WORKER_TYPE === 'indexing') {
  require('./indexingWorker');
} else {
  console.error(`[worker:main] Unknown WORKER_TYPE: "${WORKER_TYPE}" — must be compression or indexing`);
  process.exit(1);
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────
async function shutdown(signal) {
  console.log(`[worker:${WORKER_TYPE}] ${signal} — shutting down`);
  metricsServer.close();
  await redis.closeAll().catch(() => { });
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  console.error(`[worker:${WORKER_TYPE}] Uncaught exception:`, err.message);
  process.exit(1);
});