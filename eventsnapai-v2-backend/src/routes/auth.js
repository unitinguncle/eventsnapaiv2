'use strict';

/**
 * src/routes/auth.js  (v2)
 * UNCHANGED from original. No v2 modifications needed.
 * All DB calls use db.query() which routes to the primary pool — correct
 * for auth (login must always read fresh is_active, not stale replica).
 */

const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('../db/client');

// POST /auth/login
router.post('/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ error: 'Username and password are required' });
    }
    try {
        const result = await db.query(
            'SELECT id, username, password_hash, display_name, role, is_active FROM users WHERE username=$1',
            [username.toLowerCase().trim()]
        );
        if (!result.rows.length) return res.status(401).json({ error: 'Invalid username or password' });
        const user = result.rows[0];
        if (!user.is_active) return res.status(403).json({ error: 'Account is deactivated. Contact your administrator.' });
        const valid = await bcrypt.compare(password, user.password_hash);
        if (!valid) return res.status(401).json({ error: 'Invalid username or password' });

        let collabInfo = { isCollabMember: false };
        if (user.role === 'user') {
            const cr = await db.query(
                `SELECT e.id as event_id, e.name as event_name, ea.can_upload
         FROM event_access ea JOIN events e ON e.id=ea.event_id
         WHERE ea.user_id=$1 AND e.is_collaborative=true LIMIT 1`,
                [user.id]
            );
            if (cr.rows.length > 0) {
                collabInfo = { isCollabMember: true, eventId: cr.rows[0].event_id, eventName: cr.rows[0].event_name, canUpload: cr.rows[0].can_upload };
            }
        }

        const tokenPayload = { userId: user.id, username: user.username, role: user.role };
        if (collabInfo.isCollabMember) {
            tokenPayload.eventId = collabInfo.eventId;
            tokenPayload.canUpload = collabInfo.canUpload;
            tokenPayload.displayName = user.display_name;
        }

        const token = jwt.sign(tokenPayload, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '6h' });
        res.json({ token, user: { id: user.id, username: user.username, displayName: user.display_name, role: user.role, ...collabInfo } });
    } catch (err) {
        console.error('Login error:', err.message);
        res.status(500).json({ error: 'Login failed — please try again' });
    }
});

// GET /auth/me
router.get('/me', async (req, res) => {
    const authHeader = req.headers['authorization'];
    if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ error: 'Not authenticated' });
    try {
        const payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
        const result = await db.query(
            'SELECT id, username, display_name, role, is_active, feature_manual_compression, feature_album, feature_collab_events FROM users WHERE id=$1',
            [payload.userId]
        );
        if (!result.rows.length || !result.rows[0].is_active) return res.status(401).json({ error: 'Account not found or deactivated' });
        const user = result.rows[0];

        let collabInfo = { isCollabMember: false };
        if (user.role === 'user') {
            const cr = await db.query(
                `SELECT e.id as event_id, e.name as event_name, ea.can_upload
         FROM event_access ea JOIN events e ON e.id=ea.event_id
         WHERE ea.user_id=$1 AND e.is_collaborative=true LIMIT 1`,
                [user.id]
            );
            if (cr.rows.length > 0) {
                collabInfo = { isCollabMember: true, eventId: cr.rows[0].event_id, eventName: cr.rows[0].event_name, canUpload: cr.rows[0].can_upload };
            }
        }

        res.json({
            id: user.id, username: user.username, displayName: user.display_name, role: user.role,
            featureManualCompression: user.feature_manual_compression,
            featureAlbum: user.feature_album,
            featureCollabEvents: user.feature_collab_events,
            ...collabInfo,
        });
    } catch { return res.status(401).json({ error: 'Invalid or expired token' }); }
});

// POST /auth/member-login
router.post('/member-login', async (req, res) => {
    const { username, password, eventId } = req.body;
    if (!username || !password || !eventId) return res.status(400).json({ error: 'username, password, and eventId are required' });
    try {
        const eventResult = await db.query('SELECT id, name, is_collaborative FROM events WHERE id=$1', [eventId]);
        if (!eventResult.rows.length) return res.status(404).json({ error: 'Event not found' });
        if (!eventResult.rows[0].is_collaborative) return res.status(400).json({ error: 'This event does not support member login' });

        const userResult = await db.query(
            `SELECT u.id, u.username, u.password_hash, u.display_name, u.role, u.is_active
       FROM users u JOIN event_access ea ON ea.user_id=u.id
       WHERE u.username=$1 AND ea.event_id=$2 AND u.role='user'`,
            [username.toLowerCase().trim(), eventId]
        );
        if (!userResult.rows.length) return res.status(401).json({ error: 'Invalid username or password' });
        const user = userResult.rows[0];
        if (!user.is_active) return res.status(403).json({ error: 'Account is deactivated. Contact the event organizer.' });
        const valid = await bcrypt.compare(password, user.password_hash);
        if (!valid) return res.status(401).json({ error: 'Invalid username or password' });

        const accessResult = await db.query('SELECT can_upload FROM event_access WHERE user_id=$1 AND event_id=$2', [user.id, eventId]);
        const canUpload = accessResult.rows[0]?.can_upload ?? true;

        const token = jwt.sign(
            { userId: user.id, username: user.username, displayName: user.display_name, role: user.role, eventId, canUpload },
            process.env.JWT_SECRET,
            { expiresIn: process.env.JWT_EXPIRES_IN || '6h' }
        );
        res.json({ token, member: { id: user.id, username: user.username, displayName: user.display_name, role: user.role, eventId, canUpload, eventName: eventResult.rows[0].name } });
    } catch (err) {
        console.error('Member login error:', err.message);
        res.status(500).json({ error: 'Login failed — please try again' });
    }
});

module.exports = router;
