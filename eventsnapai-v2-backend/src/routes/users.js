'use strict';

/**
 * src/routes/users.js  (v2)
 * UNCHANGED from original. All db.query() calls route to primary pool — correct.
 * User management: create, list, update, delete, push tokens, global settings.
 */

const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const db = require('../db/client');
const { requireAdmin, requireManager, requireUser } = require('../middleware/auth');
const { validateUuid } = require('../middleware/validateUuid');

const SALT_ROUNDS = 12;

// POST /users  (admin creates manager)
router.post('/', requireAdmin, async (req, res) => {
    const { username, password, displayName, role = 'manager', mobile, email } = req.body;
    if (!username || !password || !displayName) {
        return res.status(400).json({ error: 'username, password, and displayName are required' });
    }
    if (!['manager', 'admin'].includes(role)) {
        return res.status(400).json({ error: 'role must be manager or admin' });
    }
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

    try {
        const hash = await bcrypt.hash(password, SALT_ROUNDS);
        const result = await db.query(
            `INSERT INTO users (username, password_hash, display_name, role, mobile, email, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, username, display_name, role, mobile, email, created_at`,
            [username.toLowerCase().trim(), hash, displayName.trim(), role, mobile || null, email || null, req.user?.userId || null]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: 'A user with that username already exists' });
        console.error('Create user error:', err.message);
        res.status(500).json({ error: 'Failed to create user' });
    }
});

// GET /users  (admin lists all users)
router.get('/', requireAdmin, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT id, username, display_name, role, is_active, mobile, email,
              feature_manual_compression, feature_album, feature_collab_events, created_at
       FROM users ORDER BY created_at DESC`
        );
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: 'Failed to list users' }); }
});

// GET /users/me
router.get('/me', requireUser, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT id, username, display_name, role, is_active, mobile, email,
              feature_manual_compression, feature_album, feature_collab_events, created_at
       FROM users WHERE id=$1`,
            [req.user.userId]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: 'Failed to get user' }); }
});

// GET /users/:userId  (admin)
router.get('/:userId', requireAdmin, validateUuid('userId'), async (req, res) => {
    try {
        const result = await db.query(
            `SELECT id, username, display_name, role, is_active, mobile, email,
              feature_manual_compression, feature_album, feature_collab_events, created_at
       FROM users WHERE id=$1`,
            [req.params.userId]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: 'Failed to get user' }); }
});

// PATCH /users/:userId  (admin updates user)
router.patch('/:userId', requireAdmin, validateUuid('userId'), async (req, res) => {
    const { userId } = req.params;
    const { displayName, mobile, email, isActive,
        featureManualCompression, featureAlbum, featureCollabEvents } = req.body;
    try {
        const fields = []; const values = []; let p = 1;
        if (displayName !== undefined) { fields.push(`display_name=$${p++}`); values.push(displayName.trim()); }
        if (mobile !== undefined) { fields.push(`mobile=$${p++}`); values.push(mobile || null); }
        if (email !== undefined) { fields.push(`email=$${p++}`); values.push(email || null); }
        if (isActive !== undefined) { fields.push(`is_active=$${p++}`); values.push(!!isActive); }
        if (featureManualCompression !== undefined) { fields.push(`feature_manual_compression=$${p++}`); values.push(!!featureManualCompression); }
        if (featureAlbum !== undefined) { fields.push(`feature_album=$${p++}`); values.push(!!featureAlbum); }
        if (featureCollabEvents !== undefined) { fields.push(`feature_collab_events=$${p++}`); values.push(!!featureCollabEvents); }

        if (!fields.length) return res.status(400).json({ error: 'No fields to update' });
        values.push(userId);
        const result = await db.query(
            `UPDATE users SET ${fields.join(',')} WHERE id=$${p} RETURNING id, username, display_name, role, is_active, mobile, email, feature_manual_compression, feature_album, feature_collab_events`,
            values
        );
        if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: 'Failed to update user' }); }
});

// PATCH /users/:userId/password  (admin resets password)
router.patch('/:userId/password', requireAdmin, validateUuid('userId'), async (req, res) => {
    const { password } = req.body;
    if (!password || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    try {
        const hash = await bcrypt.hash(password, SALT_ROUNDS);
        const result = await db.query('UPDATE users SET password_hash=$1 WHERE id=$2 RETURNING id', [hash, req.params.userId]);
        if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: 'Failed to reset password' }); }
});

// PATCH /users/me/password  (user changes own password)
router.patch('/me/password', requireUser, async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'currentPassword and newPassword are required' });
    if (newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
    try {
        const result = await db.query('SELECT password_hash FROM users WHERE id=$1', [req.user.userId]);
        if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
        const valid = await bcrypt.compare(currentPassword, result.rows[0].password_hash);
        if (!valid) return res.status(401).json({ error: 'Current password is incorrect' });
        const hash = await bcrypt.hash(newPassword, SALT_ROUNDS);
        await db.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash, req.user.userId]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: 'Failed to change password' }); }
});

// DELETE /users/:userId  (admin soft-deletes user)
router.delete('/:userId', requireAdmin, validateUuid('userId'), async (req, res) => {
    const { userId } = req.params;
    const deleteKey = req.headers['x-delete-key'];
    if (!deleteKey || deleteKey !== process.env.DELETE_API_KEY) {
        return res.status(403).json({ error: 'Delete key required' });
    }
    try {
        const userResult = await db.query('SELECT * FROM users WHERE id=$1', [userId]);
        if (!userResult.rows.length) return res.status(404).json({ error: 'User not found' });
        const user = userResult.rows[0];
        await db.query(
            `INSERT INTO past_customers (original_user_id, username, display_name, role, mobile, email)
       VALUES ($1,$2,$3,$4,$5,$6)`,
            [user.id, user.username, user.display_name, user.role, user.mobile, user.email]
        );
        await db.query('DELETE FROM users WHERE id=$1', [userId]);
        res.json({ deleted: true });
    } catch (err) {
        console.error('Delete user error:', err.message);
        res.status(500).json({ error: 'Failed to delete user' });
    }
});

// POST /users/push-token  (mobile app registers Expo push token)
router.post('/push-token', requireUser, async (req, res) => {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'token is required' });
    try {
        await db.query(
            `INSERT INTO push_tokens (user_id, token, updated_at) VALUES ($1,$2,now())
       ON CONFLICT (user_id) DO UPDATE SET token=EXCLUDED.token, updated_at=now()`,
            [req.user.userId, token]
        );
        res.json({ registered: true });
    } catch (err) {
        // push_tokens table may not exist yet — non-fatal
        if (err.code === '42P01') {
            console.warn('[users] push_tokens table does not exist — skipping token registration');
            return res.json({ registered: false, reason: 'push_tokens table not found' });
        }
        res.status(500).json({ error: 'Failed to register push token' });
    }
});

// GET /users/global-settings  (admin reads global settings)
router.get('/global-settings', requireAdmin, async (req, res) => {
    try {
        const result = await db.query('SELECT key, value FROM global_settings');
        const settings = {};
        result.rows.forEach(r => { settings[r.key] = r.value; });
        res.json(settings);
    } catch (err) { res.status(500).json({ error: 'Failed to load settings' }); }
});

// PATCH /users/global-settings  (admin updates global settings)
router.patch('/global-settings', requireAdmin, async (req, res) => {
    const { maintenance_mode } = req.body;
    try {
        if (maintenance_mode !== undefined) {
            const value = maintenance_mode ? 'true' : 'false';
            await db.query(
                `INSERT INTO global_settings (key, value) VALUES ('maintenance_mode',$1)
         ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
                [value]
            );
            const state = require('../state');
            state.isMaintenanceMode = maintenance_mode === true || maintenance_mode === 'true';
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: 'Failed to update settings' }); }
});

module.exports = router;