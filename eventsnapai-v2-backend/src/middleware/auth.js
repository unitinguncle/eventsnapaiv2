'use strict';

/**
 * src/middleware/auth.js  (v2)
 * Preserves ALL original exports exactly.
 * Added: visitor token now attaches to req.user (not req.visitor) for
 *        consistency with search.js v2 which reads req.user.eventId.
 * All other functions identical to original.
 */

const jwt = require('jsonwebtoken');
const db = require('../db/client');

const JWT_SECRET = process.env.JWT_SECRET;

// ── requireAdmin ──────────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  // Legacy API key path (backward compat)
  const apiKey = req.headers['x-admin-key'];
  if (apiKey && apiKey === process.env.ADMIN_API_KEY) {
    req.userRole = 'admin';
    return next();
  }

  const payload = extractJwt(req);
  if (payload && payload.role === 'admin') {
    req.user = payload;
    req.userRole = 'admin';
    return next();
  }

  return res.status(401).json({ error: 'Unauthorized — invalid admin key or token' });
}

// ── requireManager ────────────────────────────────────────────────────────────
async function requireManager(req, res, next) {
  const apiKey = req.headers['x-admin-key'];
  if (apiKey && apiKey === process.env.ADMIN_API_KEY) {
    req.userRole = 'admin';
    return next();
  }

  const payload = extractJwt(req);
  if (payload && (payload.role === 'manager' || payload.role === 'admin')) {
    try {
      const result = await db.query(
        'SELECT is_active FROM users WHERE id=$1',
        [payload.userId]
      );
      if (result.rows.length === 0 || !result.rows[0].is_active) {
        return res.status(403).json({ error: 'ACCESS_REVOKED' });
      }
    } catch (dbErr) {
      console.error('[auth] DB check failed in requireManager:', dbErr.message);
      return res.status(500).json({ error: 'Authentication check failed' });
    }

    req.user = payload;
    req.userRole = payload.role;
    return next();
  }

  return res.status(401).json({ error: 'Unauthorized — manager access required' });
}

// ── requireUser ───────────────────────────────────────────────────────────────
async function requireUser(req, res, next) {
  const payload = extractJwt(req);
  if (payload && ['user', 'manager', 'admin'].includes(payload.role)) {
    try {
      const result = await db.query(
        'SELECT is_active FROM users WHERE id=$1',
        [payload.userId]
      );
      if (result.rows.length === 0 || !result.rows[0].is_active) {
        return res.status(403).json({ error: 'ACCESS_REVOKED' });
      }
    } catch (dbErr) {
      console.error('[auth] DB check failed in requireUser:', dbErr.message);
      return res.status(500).json({ error: 'Authentication check failed' });
    }

    req.user = payload;
    req.userRole = payload.role;
    return next();
  }

  return res.status(401).json({ error: 'Unauthorized — login required' });
}

// ── requireVisitor ────────────────────────────────────────────────────────────
// v2: attaches to req.user (not req.visitor) so search.js can read req.user.eventId
// Original: attached to req.visitor — kept for backward compat in existing routes
function requireVisitor(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized — missing token' });
  }

  const token = authHeader.slice(7);
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.role !== 'visitor') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    req.visitor = payload; // original field — keeps existing routes working
    req.user = payload; // v2 field — search.js reads req.user.eventId
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized — invalid or expired token' });
  }
}

// ── requireMember ─────────────────────────────────────────────────────────────
async function requireMember(req, res, next) {
  const payload = extractJwt(req);
  if (payload && payload.role === 'user' && payload.eventId) {
    try {
      const result = await db.query(
        `SELECT ea.can_upload FROM event_access ea
         JOIN users u ON ea.user_id = u.id
         WHERE ea.user_id=$1 AND ea.event_id=$2 AND u.is_active=true`,
        [payload.userId, payload.eventId]
      );
      if (result.rows.length === 0) {
        return res.status(403).json({ error: 'ACCESS_REVOKED' });
      }
      req.user = { ...payload, canUpload: result.rows[0].can_upload };
      req.userRole = 'user';
      return next();
    } catch (dbErr) {
      console.error('[auth] DB check failed in requireMember:', dbErr.message);
      return res.status(500).json({ error: 'Authentication check failed' });
    }
  }
  return res.status(401).json({ error: 'Unauthorized — member token required' });
}

// ── issueVisitorToken ─────────────────────────────────────────────────────────
function issueVisitorToken(eventId) {
  return jwt.sign(
    { role: 'visitor', eventId },
    JWT_SECRET,
    { expiresIn: process.env.VISITOR_JWT_EXPIRES_IN || '6h' }
  );
}

// ── extractJwt ────────────────────────────────────────────────────────────────
function extractJwt(req) {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  try {
    return jwt.verify(authHeader.slice(7), JWT_SECRET);
  } catch {
    return null;
  }
}

module.exports = {
  requireAdmin,
  requireManager,
  requireUser,
  requireVisitor,
  requireMember,
  issueVisitorToken,
  extractJwt,
};