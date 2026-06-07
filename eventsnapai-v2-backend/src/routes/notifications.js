'use strict';

/**
 * src/routes/notifications.js  (v2)
 * UNCHANGED from original. Admin → manager/user push notifications.
 * Includes Expo push notification delivery for mobile app.
 */

const express = require('express');
const router = express.Router();
const db = require('../db/client');
const { requireAdmin, requireUser } = require('../middleware/auth');
const { validateUuid } = require('../middleware/validateUuid');

// Try loading Expo SDK — non-fatal if not installed
let Expo;
try {
    ({ Expo } = require('expo-server-sdk'));
} catch {
    console.warn('[notifications] expo-server-sdk not available — push notifications disabled');
}

async function sendExpoPushNotification(userIds, title, body) {
    if (!Expo || !process.env.EXPO_ACCESS_TOKEN) return;
    try {
        const tokenResult = await db.query(
            'SELECT token FROM push_tokens WHERE user_id=ANY($1::uuid[])',
            [userIds]
        ).catch(() => ({ rows: [] }));

        const tokens = tokenResult.rows.map(r => r.token).filter(t => Expo.isExpoPushToken(t));
        if (!tokens.length) return;

        const expo = new Expo({ accessToken: process.env.EXPO_ACCESS_TOKEN });
        const messages = tokens.map(to => ({ to, sound: 'default', title, body }));
        const chunks = expo.chunkPushNotifications(messages);
        for (const chunk of chunks) {
            await expo.sendPushNotificationsAsync(chunk).catch(err =>
                console.error('[notifications] Expo push error:', err.message)
            );
        }
    } catch (err) {
        console.error('[notifications] sendExpoPushNotification failed:', err.message);
    }
}

// POST /notifications  (admin sends notification)
router.post('/', requireAdmin, async (req, res) => {
    const { title, body, recipientId, recipientRole } = req.body;
    if (!title?.trim() || !body?.trim()) {
        return res.status(400).json({ error: 'title and body are required' });
    }
    if (!recipientId && !recipientRole) {
        return res.status(400).json({ error: 'recipientId or recipientRole is required' });
    }
    const validRoles = ['manager', 'user'];
    if (recipientRole && !validRoles.includes(recipientRole)) {
        return res.status(400).json({ error: 'recipientRole must be manager or user' });
    }

    try {
        const senderId = req.user?.userId || null;
        const result = await db.query(
            `INSERT INTO notifications (recipient_id, recipient_role, sender_id, title, body)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
            [recipientId || null, recipientRole || null, senderId, title.trim(), body.trim()]
        );
        const notif = result.rows[0];

        // Fire Expo push notifications async (non-blocking)
        if (recipientId) {
            sendExpoPushNotification([recipientId], title.trim(), body.trim());
        } else if (recipientRole) {
            const usersResult = await db.query('SELECT id FROM users WHERE role=$1 AND is_active=true', [recipientRole]);
            const userIds = usersResult.rows.map(r => r.id);
            if (userIds.length) sendExpoPushNotification(userIds, title.trim(), body.trim());
        }

        res.status(201).json(notif);
    } catch (err) {
        console.error('Send notification error:', err.message);
        res.status(500).json({ error: 'Failed to send notification' });
    }
});

// GET /notifications/my  (authenticated user gets their notifications)
router.get('/my', requireUser, async (req, res) => {
    const userId = req.user.userId;
    const userRole = req.user.role;
    try {
        const result = await db.query(
            `SELECT * FROM notifications
       WHERE is_discarded=false
         AND (recipient_id=$1 OR (recipient_id IS NULL AND recipient_role=$2))
       ORDER BY created_at DESC LIMIT 50`,
            [userId, userRole]
        );
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: 'Failed to load notifications' }); }
});

// GET /notifications/my/unread-count
router.get('/my/unread-count', requireUser, async (req, res) => {
    const userId = req.user.userId;
    const userRole = req.user.role;
    try {
        const result = await db.query(
            `SELECT COUNT(*) AS count FROM notifications
       WHERE is_read=false AND is_discarded=false
         AND (recipient_id=$1 OR (recipient_id IS NULL AND recipient_role=$2))`,
            [userId, userRole]
        );
        res.json({ count: parseInt(result.rows[0].count, 10) });
    } catch (err) { res.status(500).json({ error: 'Failed to count notifications' }); }
});

// GET /notifications  (admin lists all)
router.get('/', requireAdmin, async (req, res) => {
    const { recipientRole, unread } = req.query;
    try {
        const where = ['n.is_discarded=false']; const params = []; let p = 1;
        if (recipientRole) { where.push(`n.recipient_role=$${p++}`); params.push(recipientRole); }
        if (unread === 'true') where.push('n.is_read=false');
        const result = await db.query(
            `SELECT n.*, u.display_name AS sender_name, r.display_name AS recipient_name
       FROM notifications n
       LEFT JOIN users u ON u.id=n.sender_id
       LEFT JOIN users r ON r.id=n.recipient_id
       WHERE ${where.join(' AND ')} ORDER BY n.created_at DESC`,
            params
        );
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: 'Failed to list notifications' }); }
});

// PATCH /notifications/:id  (mark read/pinned/discarded)
router.patch('/:id', requireUser, validateUuid('id'), async (req, res) => {
    const { isRead, isPinned, isDiscarded } = req.body;
    const userId = req.user.userId;
    const userRole = req.user.role;
    try {
        const fields = []; const values = []; let p = 1;
        if (isRead !== undefined) { fields.push(`is_read=$${p++}`); values.push(!!isRead); }
        if (isPinned !== undefined) { fields.push(`is_pinned=$${p++}`); values.push(!!isPinned); }
        if (isDiscarded !== undefined) { fields.push(`is_discarded=$${p++}`); values.push(!!isDiscarded); }
        if (!fields.length) return res.status(400).json({ error: 'No fields to update' });

        values.push(req.params.id);
        // User can only update their own notifications; admin can update any
        const ownerClause = userRole === 'admin'
            ? ''
            : ` AND (recipient_id=$${p + 1} OR (recipient_id IS NULL AND recipient_role=$${p + 2}))`;
        if (userRole !== 'admin') { values.push(userId); values.push(userRole); }

        const result = await db.query(
            `UPDATE notifications SET ${fields.join(',')} WHERE id=$${p}${ownerClause} RETURNING id, is_read, is_pinned, is_discarded`,
            values
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Notification not found' });
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: 'Failed to update notification' }); }
});

// PATCH /notifications/my/read-all  (mark all as read for current user)
router.patch('/my/read-all', requireUser, async (req, res) => {
    const userId = req.user.userId;
    const userRole = req.user.role;
    try {
        await db.query(
            `UPDATE notifications SET is_read=true
       WHERE is_read=false AND is_discarded=false
         AND (recipient_id=$1 OR (recipient_id IS NULL AND recipient_role=$2))`,
            [userId, userRole]
        );
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: 'Failed to mark all as read' }); }
});

// DELETE /notifications/:id  (admin only)
router.delete('/:id', requireAdmin, validateUuid('id'), async (req, res) => {
    try {
        await db.query('DELETE FROM notifications WHERE id=$1', [req.params.id]);
        res.json({ deleted: true });
    } catch (err) { res.status(500).json({ error: 'Failed to delete notification' }); }
});

module.exports = router;