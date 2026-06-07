'use strict';

require('dotenv').config();

const http = require('http');
const promClient = require('prom-client');
const app = require('./app');
const db = require('./db/client');
const redis = require('./db/redisClient');
const state = require('./state');
const { initWebSocket } = require('./services/websocket');

const PORT = parseInt(process.env.PORT || '3002', 10);
const METRICS_PORT = parseInt(process.env.PROMETHEUS_METRICS_PORT || '9091', 10);

// ── Prometheus metrics server ─────────────────────────────────────────────────
const register = new promClient.Registry();
promClient.collectDefaultMetrics({
  register,
  prefix: 'eventsnapai_app_',
});

// Custom counters exposed to routes via global (set before app loads routes)
global.promRegister = register;
global.promClient = promClient;

const metricsServer = http.createServer(async (req, res) => {
  if (req.url === '/metrics') {
    res.setHeader('Content-Type', register.contentType);
    res.end(await register.metrics());
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

// ── HTTP + WebSocket server ───────────────────────────────────────────────────
const httpServer = http.createServer(app);

async function start() {
  try {
    // 1. Verify Postgres primary is reachable
    await db.query('SELECT 1');
    console.log('[server] Postgres primary connected');

    // 2. Load maintenance mode from DB (persists across restarts)
    try {
      const { rows } = await db.query(
        "SELECT value FROM global_settings WHERE key='maintenance_mode'"
      );
      if (rows.length > 0) {
        state.isMaintenanceMode = rows[0].value === 'true';
        if (state.isMaintenanceMode) {
          console.warn('[server] ⚠️  Maintenance mode is ACTIVE — non-admin routes blocked');
        }
      }
    } catch (err) {
      console.warn('[server] Could not load maintenance mode (non-fatal):', err.message);
    }

    // 3. Start replica lag background monitor (writes to Redis db:4 every 10s)
    db.startReplicaLagMonitor();
    console.log('[server] Replica lag monitor started');

    // 4. Start Prometheus metrics server on separate port
    metricsServer.listen(METRICS_PORT, () => {
      console.log(`[server] Prometheus metrics on :${METRICS_PORT}`);
    });

    // 5. Initialise Socket.io with Redis pub/sub adapter
    await initWebSocket(httpServer);

    // 6. Start HTTP server
    httpServer.listen(PORT, () => {
      console.log(`[server] EventSnapAI v2 listening on :${PORT}`);
      console.log(`[server] NODE_ENV=${process.env.NODE_ENV || 'development'}`);
      console.log(`[server] VM_ID=${process.env.VM_ID || 'unset'}`);
    });

  } catch (err) {
    console.error('[server] Fatal startup error:', err.message);
    process.exit(1);
  }
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────
async function shutdown(signal) {
  console.log(`[server] ${signal} — graceful shutdown initiated`);
  state.isShuttingDown = true;

  // Stop accepting new connections
  httpServer.close(async () => {
    console.log('[server] HTTP server closed');

    metricsServer.close(() => {
      console.log('[server] Metrics server closed');
    });

    // Close DB pools
    await Promise.all([
      db.primary.end().catch(() => { }),
      db.replica.end().catch(() => { }),
    ]);
    console.log('[server] Postgres pools closed');

    // Close Redis clients
    await redis.closeAll().catch(() => { });
    console.log('[server] Redis connections closed');

    console.log('[server] Clean shutdown complete');
    process.exit(0);
  });

  // Force kill after 15s if graceful shutdown hangs
  setTimeout(() => {
    console.error('[server] Forced shutdown — 15s timeout exceeded');
    process.exit(1);
  }, 15_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  console.error('[server] Uncaught exception:', err.message, err.stack);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[server] Unhandled rejection:', reason);
});

start();