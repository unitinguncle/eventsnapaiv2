'use strict';

require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const path = require('path');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const jwt = require('jsonwebtoken');
const http = require('http');
const promClient = require('prom-client');

const db = require('./db/client');
const state = require('./state');
const { extractJwt } = require('./middleware/auth');
const { seedAdminUser } = require('./db/seed');

// ── Routes ────────────────────────────────────────────────────────────────────
const authRouter = require('./routes/auth');
const usersRouter = require('./routes/users');
const eventsRouter = require('./routes/events');
const photosRouter = require('./routes/photos');
const uploadRouter = require('./routes/upload');
const searchRouter = require('./routes/search');
const diagnosticsRouter = require('./routes/diagnostics');
const favoritesRouter = require('./routes/favorites');
const albumRouter = require('./routes/album');
const contactRouter = require('./routes/contact');
const feedbackRouter = require('./routes/feedback');
const notificationsRouter = require('./routes/notifications');
const collabRouter = require('./routes/collab');
const paymentsRouter = require('./routes/payments');

const app = express();

// ── Trust proxy ───────────────────────────────────────────────────────────────
// Browser → Cloudflare (hop 1) → Nginx (hop 2) → App
app.set('trust proxy', 2);

// ── Security ──────────────────────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: false,
  // Razorpay checkout opens cross-origin iframe — must relax both policies
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: false,
}));

// ── CORS ──────────────────────────────────────────────────────────────────────
// Mobile apps send no Origin header — must allow null-origin requests
app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true); // mobile apps, curl, Postman
    const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    if (allowed.length === 0 || allowed.includes('*') || allowed.includes(origin)) {
      return callback(null, true);
    }
    callback(new Error(`CORS: origin "${origin}" not in ALLOWED_ORIGINS`));
  },
  methods: ['GET', 'POST', 'DELETE', 'PATCH', 'PUT'],
  allowedHeaders: ['Authorization', 'Content-Type', 'x-admin-key', 'x-delete-key'],
  credentials: true,
}));

app.use(express.json());

// ── HTTP access logging ───────────────────────────────────────────────────────
morgan.token('ts', () => new Date().toISOString().replace('T', ' ').slice(0, 19));
app.use(morgan(':ts | :method :url  :status  :response-time ms  [:res[content-length]b]', {
  skip: (req) => {
    if (req.path === '/health') return true;
    if (req.method !== 'GET') return false;
    if (req.path.startsWith('/favorites/')) return true;
    if (req.path.startsWith('/album/')) return true;
    if (req.path.startsWith('/collab/') &&
      (req.path.endsWith('/group-favorites/ids') || req.path.endsWith('/my-favorites/ids'))) return true;
    if (req.path.startsWith('/notifications/my')) return true;
    if (req.path === '/feedback/unread-count') return true;
    if (req.path === '/contact' && req.query.unread) return true;
    if (req.path === '/payments/my-purchases') return true;
    return false;
  },
}));

// ── Static frontends ──────────────────────────────────────────────────────────
app.use('/landing', express.static(path.join(__dirname, '../public/landing')));
app.use('/admin', express.static(path.join(__dirname, '../public/admin')));
app.use('/manager', express.static(path.join(__dirname, '../public/manager')));
app.use('/client', express.static(path.join(__dirname, '../public/client')));
app.use('/visitor', express.static(path.join(__dirname, '../public/visitor')));
app.use('/assets', express.static(path.join(__dirname, '../public/assets')));
app.use('/assets', express.static(path.join(__dirname, 'assets')));

// ── Health check (BEFORE rate limiter) ───────────────────────────────────────
app.get('/health', async (req, res) => {
  try {
    await db.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected', version: '2.0.0' });
  } catch {
    res.status(503).json({ status: 'degraded', db: 'disconnected' });
  }
});

// ── App Links / Universal Links ───────────────────────────────────────────────
// Must be before rate limiter — OS verification happens at install time
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const fingerprint = process.env.ANDROID_CERT_FINGERPRINT || '';
  res.json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'com.raidcloud.eventsnapai',
      sha256_cert_fingerprints: fingerprint ? [fingerprint] : [],
    },
  }]);
});

app.get('/.well-known/apple-app-site-association', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const teamId = process.env.APPLE_TEAM_ID || '';
  res.json({
    applinks: {
      details: teamId ? [{
        appIDs: [`${teamId}.com.raidcloud.eventsnapai`],
        components: [{ '/': '/e/*', comment: 'EventSnapAI QR entry point' }],
      }] : [],
    },
  });
});

// ── Rate limiting ─────────────────────────────────────────────────────────────
// Uses JWT userId as key to avoid punishing shared carrier-NAT IPs (mobile users)
const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const authHeader = req.headers['authorization'];
    if (authHeader?.startsWith('Bearer ')) {
      try {
        const payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
        if (payload?.userId) return `user:${payload.userId}`;
      } catch { }
    }
    return `ip:${req.ip}`;
  },
});
app.use(generalLimiter);

const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: { error: 'Too many requests — please wait before searching again' },
});

const contactLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  message: { error: 'Too many contact submissions — please wait before trying again' },
  skip: (req) => req.method !== 'POST',
});

const feedbackLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: { error: 'Too many feedback submissions — please wait before trying again' },
});

const visitorEntryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: { error: 'Too many requests — please slow down' },
});

// ── Maintenance mode gate ─────────────────────────────────────────────────────
app.use((req, res, next) => {
  if (state.isMaintenanceMode &&
    !req.path.startsWith('/auth') &&
    !req.path.startsWith('/users')) {
    if (req.headers['x-admin-key'] === process.env.ADMIN_API_KEY) return next();
    const payload = extractJwt(req);
    if (payload && payload.role === 'admin') return next();
    return res.status(503).json({ error: 'MAINTENANCE_MODE' });
  }
  next();
});

// ── API routes ────────────────────────────────────────────────────────────────
app.use('/auth', authRouter);
app.use('/users', usersRouter);
app.use('/events', eventsRouter);
app.use('/events', photosRouter);
app.use('/diagnostics', diagnosticsRouter);
app.use('/upload', uploadRouter);
app.use('/favorites', favoritesRouter);
app.use('/album', albumRouter);
app.use('/search', searchLimiter, searchRouter);
app.use('/contact', contactLimiter, contactRouter);
app.use('/feedback', feedbackLimiter, feedbackRouter);
app.use('/notifications', notificationsRouter);
app.use('/collab', collabRouter);
app.use('/payments', paymentsRouter);

// ── Upload session status (v2 — manager job tracking) ────────────────────────
app.get('/upload/session/:sessionId/status',
  require('./middleware/auth').requireManager,
  async (req, res) => {
    const { rows } = await db.query(
      `SELECT filename, step, status, error_msg, updated_at
       FROM job_tracking WHERE session_id=$1
       ORDER BY filename, step`,
      [req.params.sessionId]
    );
    return res.json({ sessionId: req.params.sessionId, jobs: rows });
  }
);

// ── Failed jobs (v2 — admin retry UI) ────────────────────────────────────────
app.get('/admin/failed-jobs',
  require('./middleware/auth').requireAdmin,
  async (req, res) => {
    const { rows } = await db.query(
      `SELECT jt.id, jt.session_id, jt.filename, jt.step, jt.status,
              jt.error_msg, jt.created_at, jt.updated_at,
              u.display_name AS manager_name, e.name AS event_name
       FROM job_tracking jt
       JOIN users  u ON u.id = jt.manager_id
       JOIN events e ON e.id = jt.event_id
       WHERE jt.status IN ('failed','upload_failed','index_failed')
       ORDER BY jt.updated_at DESC LIMIT 200`
    );
    return res.json({ failed: rows });
  }
);

// ── Root redirect ─────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.redirect('/landing'));

// Visitor QR entry point
app.get('/e/:eventId', visitorEntryLimiter, (req, res) => {
  res.redirect(`/visitor#${req.params.eventId}`);
});

// ── 404 + Global error handler ────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => {
  if (process.env.NODE_ENV !== 'production') {
    console.error('Unhandled error stack:', err.stack);
  } else {
    console.error('Unhandled error:', err.message);
  }
  if (err.message?.includes('CORS')) {
    return res.status(403).json({ error: 'CORS policy violation' });
  }
  res.status(500).json({ error: 'Internal server error' });
});

// ── Boot tasks ────────────────────────────────────────────────────────────────
seedAdminUser().catch(err => {
  console.warn('[boot] Admin seed failed (schema may not have run yet):', err.message);
});

module.exports = app;