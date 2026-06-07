'use strict';

/**
 * src/routes/feedback.js  (v2)
 * UNCHANGED from original. Floating widget feedback from all portals.
 */

const express = require('express');
const router = express.Router();
const db = require('../db/client');
const jwt = require('jsonwebtoken');
const { requireAdmin } = require('../middleware/auth');

// POST /feedback
router.post('/', async (req, res) => {
    const { message, role, displayName, contactInfo, eventId } = req.body;
    if (!message?.trim()) return res.status(400).json({ error: 'message is required' });

    const validRoles = ['manager', 'user', 'visitor', 'admin'];
    const feedbackRole = validRoles.includes(role) ? role : 'visitor';

    let submittedBy = null;
    const authHeader = req.headers['authorization'];
    if (authHeader?.startsWith('Bearer ')) {
        try {
            const payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
            if (payload?.userId) submittedBy = payload.userId;
        } catch { }
    }

    try {
        const result = await db.query(
            `INSERT INTO feedback (submitted_by, role, display_name, contact_info, event_id, message)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, created_at`,
            [submittedBy, feedbackRole, displayName?.trim() || null, contactInfo?.trim() || null, eventId || null, message.trim()]
        );
        res.status(201).json({ submitted: true, id: result.rows[0].id });
    } catch (err) {
        console.error('Feedback submit error:', err.message);
        res.status(500).json({ error: 'Failed to submit feedback' });
    }
});

// GET /feedback  (admin)
router.get('/', requireAdmin, async (req, res) => {
    const { role, unread, pinned } = req.query;
    try {
        const where = ['is_discarded=false']; const params = []; let p = 1;
        if (role) { where.push(`role=$${p++}`); params.push(role); }
        if (unread === 'true') where.push('is_read=false');
        if (pinned === 'true') where.push('is_pinned=true');

        const result = await db.query(
            `SELECT f.*, e.name AS event_name, u.display_name AS user_display_name
       FROM feedback f
       LEFT JOIN events e ON e.id=f.event_id
       LEFT JOIN users  u ON u.id=f.submitted_by
       WHERE ${where.join(' AND ')} ORDER BY f.created_at DESC`,
            params
        );
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: 'Failed to list feedback' }); }
});

// GET /feedback/unread-count
router.get('/unread-count', requireAdmin, async (req, res) => {
    try {
        const result = await db.query('SELECT COUNT(*) AS count FROM feedback WHERE is_read=false AND is_discarded=false');
        res.json({ count: parseInt(result.rows[0].count, 10) });
    } catch (err) { res.status(500).json({ error: 'Failed to count unread feedback' }); }
});

// PATCH /feedback/:id
router.patch('/:id', requireAdmin, async (req, res) => {
    const { isRead, isPinned, isDiscarded } = req.body;
    try {
        const fields = []; const values = []; let p = 1;
        if (isRead !== undefined) { fields.push(`is_read=$${p++}`); values.push(!!isRead); }
        if (isPinned !== undefined) { fields.push(`is_pinned=$${p++}`); values.push(!!isPinned); }
        if (isDiscarded !== undefined) { fields.push(`is_discarded=$${p++}`); values.push(!!isDiscarded); }
        if (!fields.length) return res.status(400).json({ error: 'No fields to update' });
        values.push(req.params.id);
        const result = await db.query(
            `UPDATE feedback SET ${fields.join(',')} WHERE id=$${p} RETURNING id, is_read, is_pinned, is_discarded`,
            values
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Feedback not found' });
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: 'Failed to update feedback' }); }
});

// DELETE /feedback/:id
router.delete('/:id', requireAdmin, async (req, res) => {
    try {
        await db.query('DELETE FROM feedback WHERE id=$1', [req.params.id]);
        res.json({ deleted: true });
    } catch (err) { res.status(500).json({ error: 'Failed to delete feedback' }); }
});

module.exports = router;