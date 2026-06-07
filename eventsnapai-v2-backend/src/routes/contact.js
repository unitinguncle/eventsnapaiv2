'use strict';

/**
 * src/routes/contact.js  (v2)
 * UNCHANGED from original. Landing page contact form submissions.
 */

const express = require('express');
const router = express.Router();
const db = require('../db/client');
const { requireAdmin } = require('../middleware/auth');

// POST /contact
router.post('/', async (req, res) => {
    const { name, contactInfo, message } = req.body;
    if (!name?.trim() || !contactInfo?.trim() || !message?.trim()) {
        return res.status(400).json({ error: 'name, contactInfo, and message are required' });
    }
    try {
        const result = await db.query(
            `INSERT INTO contact_requests (name, contact_info, message)
       VALUES ($1,$2,$3) RETURNING id, created_at`,
            [name.trim(), contactInfo.trim(), message.trim()]
        );
        res.status(201).json({ submitted: true, id: result.rows[0].id });
    } catch (err) {
        console.error('Contact submit error:', err.message);
        res.status(500).json({ error: 'Failed to submit contact request' });
    }
});

// GET /contact  (admin)
router.get('/', requireAdmin, async (req, res) => {
    const { unread } = req.query;
    try {
        let query = 'SELECT * FROM contact_requests ORDER BY created_at DESC';
        const params = [];
        if (unread === 'true') {
            query = 'SELECT * FROM contact_requests WHERE is_read=false ORDER BY created_at DESC';
        }
        const result = await db.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: 'Failed to list contact requests' }); }
});

// GET /contact/unread-count
router.get('/unread-count', requireAdmin, async (req, res) => {
    try {
        const result = await db.query('SELECT COUNT(*) AS count FROM contact_requests WHERE is_read=false');
        res.json({ count: parseInt(result.rows[0].count, 10) });
    } catch (err) { res.status(500).json({ error: 'Failed to count unread contacts' }); }
});

// PATCH /contact/:id/read
router.patch('/:id/read', requireAdmin, async (req, res) => {
    try {
        await db.query('UPDATE contact_requests SET is_read=true WHERE id=$1', [req.params.id]);
        res.json({ updated: true });
    } catch (err) { res.status(500).json({ error: 'Failed to mark as read' }); }
});

// DELETE /contact/:id
router.delete('/:id', requireAdmin, async (req, res) => {
    try {
        await db.query('DELETE FROM contact_requests WHERE id=$1', [req.params.id]);
        res.json({ deleted: true });
    } catch (err) { res.status(500).json({ error: 'Failed to delete contact request' }); }
});

module.exports = router;