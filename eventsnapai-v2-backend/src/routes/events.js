'use strict';

/**
 * src/routes/events.js  (v2)
 * CHANGES from original:
 *   - rustfs → seaweedfs (import only — ensureBucket, deleteBucket)
 *   - Removed compreface app/API key fields from queries (not used in v2)
 *   - deleteFacesByEvent called on event delete (via insightface service)
 *   - All other logic identical to original
 */

const express = require('express');
const router = express.Router();
const db = require('../db/client');
const { requireAdmin, requireManager, requireUser, issueVisitorToken } = require('../middleware/auth');
const { validateUuid } = require('../middleware/validateUuid');
const { ensureBucket } = require('../services/seaweedfs');
const { deleteFacesByEvent } = require('../services/insightface');

// POST /events
router.post('/', requireManager, async (req, res) => {
    const { name, bucketName, isCollaborative = false } = req.body;
    if (!name || !bucketName) return res.status(400).json({ error: 'name and bucketName are required' });
    if (!/^[a-z0-9-]+$/.test(bucketName)) return res.status(400).json({ error: 'bucketName must be lowercase alphanumeric with hyphens only' });

    try {
        await ensureBucket(bucketName);
        const ownerId = req.user?.userId || null;
        const result = await db.query(
            'INSERT INTO events (name, bucket_name, owner_id, is_collaborative) VALUES ($1,$2,$3,$4) RETURNING *',
            [name, bucketName, ownerId, !!isCollaborative]
        );
        const event = result.rows[0];
        if (req.userRole === 'manager' && ownerId) {
            await db.query(
                `INSERT INTO event_access (user_id, event_id, can_upload, can_delete, can_manage) VALUES ($1,$2,true,true,true)`,
                [ownerId, event.id]
            );
        }
        res.status(201).json(event);
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: 'An event with that bucket name already exists' });
        console.error('Create event error:', err.message);
        res.status(500).json({ error: 'Failed to create event' });
    }
});

// GET /events
router.get('/', requireAdmin, async (req, res) => {
    try {
        const result = await db.query(`
      SELECT e.id, e.name, e.bucket_name, e.owner_id, e.jpeg_quality, e.is_collaborative,
             e.allow_client_download, e.allow_visitor_download,
             e.allow_paid_download, e.price_per_photo, e.created_at,
             u.display_name AS owner_name, u.username AS owner_username,
             COALESCE(ic.photo_count, 0) AS photo_count
      FROM events e
      LEFT JOIN users u ON u.id=e.owner_id
      LEFT JOIN (SELECT event_id, COUNT(*) AS photo_count FROM indexed_photos GROUP BY event_id) ic ON ic.event_id=e.id
      ORDER BY e.created_at DESC`
        );
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: 'Failed to list events' }); }
});

// GET /events/my
router.get('/my', requireUser, async (req, res) => {
    try {
        let result;
        if (req.userRole === 'admin') {
            result = await db.query(
                `SELECT id, name, bucket_name, owner_id, jpeg_quality, is_collaborative,
                allow_client_download, allow_visitor_download, allow_paid_download, price_per_photo, created_at
         FROM events ORDER BY created_at DESC`
            );
        } else {
            result = await db.query(
                `SELECT e.id, e.name, e.bucket_name, e.owner_id, e.jpeg_quality, e.is_collaborative,
                e.allow_client_download, e.allow_visitor_download, e.allow_paid_download, e.price_per_photo, e.created_at
         FROM events e JOIN event_access ea ON ea.event_id=e.id
         WHERE ea.user_id=$1 ORDER BY e.created_at DESC`,
                [req.user.userId]
            );
        }
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: 'Failed to list events' }); }
});

// GET /events/:eventId
router.get('/:eventId', requireUser, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    try {
        const result = await db.query(
            `SELECT e.*, u.display_name AS owner_name, COALESCE(ic.photo_count,0) AS photo_count
       FROM events e LEFT JOIN users u ON u.id=e.owner_id
       LEFT JOIN (SELECT event_id, COUNT(*) AS photo_count FROM indexed_photos GROUP BY event_id) ic ON ic.event_id=e.id
       WHERE e.id=$1`,
            [eventId]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Event not found' });
        if (req.userRole !== 'admin') {
            const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [req.user.userId, eventId]);
            if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
        }
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: 'Failed to get event' }); }
});

// DELETE /events/:eventId
router.delete('/:eventId', requireAdmin, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    try {
        const evResult = await db.query('SELECT * FROM events WHERE id=$1', [eventId]);
        if (!evResult.rows.length) return res.status(404).json({ error: 'Event not found' });

        // Remove all face embeddings for this event from pgvector
        await deleteFacesByEvent(eventId).catch(err =>
            console.warn('[events] deleteFacesByEvent failed (non-fatal):', err.message)
        );

        // Cascade deletes photos, favorites, face_embeddings, job_tracking via FK
        await db.query('DELETE FROM events WHERE id=$1', [eventId]);

        console.log(`[events] Deleted event ${eventId}`);
        res.json({ deleted: true });
    } catch (err) {
        console.error('Delete event error:', err.message);
        res.status(500).json({ error: 'Failed to delete event' });
    }
});

// PATCH /events/:eventId/name
router.patch('/:eventId/name', requireManager, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    const { name } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
    try {
        if (req.userRole !== 'admin') {
            const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [req.user.userId, eventId]);
            if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
        }
        const result = await db.query('UPDATE events SET name=$1 WHERE id=$2 RETURNING id, name', [name.trim(), eventId]);
        if (!result.rows.length) return res.status(404).json({ error: 'Event not found' });
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: 'Failed to rename event' }); }
});

// GET /events/:eventId/token  (visitor QR entry point)
router.get('/:eventId/token', validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    try {
        const result = await db.query(
            `SELECT id, name, is_collaborative, jpeg_quality, allow_client_download, allow_visitor_download FROM events WHERE id=$1`,
            [eventId]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Event not found' });
        const event = result.rows[0];
        const jpegQuality = event.jpeg_quality ?? 82;

        if (event.is_collaborative) {
            return res.json({
                isCollaborative: true,
                event: { id: event.id, name: event.name, jpeg_quality: jpegQuality, allow_visitor_download: event.allow_visitor_download },
            });
        }

        const token = issueVisitorToken(eventId);
        res.json({
            token,
            isCollaborative: false,
            event: { id: event.id, name: event.name, jpeg_quality: jpegQuality, allow_visitor_download: event.allow_visitor_download },
        });
    } catch (err) { res.status(500).json({ error: 'Failed to issue token' }); }
});

// PATCH /events/:eventId/download-permissions
router.patch('/:eventId/download-permissions', requireManager, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    const { allowClientDownload, allowVisitorDownload, allowPaidDownload, pricePerPhoto } = req.body;
    const userId = req.user?.userId;

    if ([allowClientDownload, allowVisitorDownload, allowPaidDownload, pricePerPhoto].every(v => v === undefined)) {
        return res.status(400).json({ error: 'At least one permission field is required' });
    }
    if (allowPaidDownload === true) {
        const price = parseFloat(pricePerPhoto);
        if (!pricePerPhoto || isNaN(price) || price < 1) {
            return res.status(400).json({ error: 'pricePerPhoto must be a number ≥ 1 when allowPaidDownload is true' });
        }
    }

    try {
        if (req.userRole !== 'admin') {
            const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [userId, eventId]);
            if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
        }

        const updates = []; const values = [];
        let effectiveClientDownload = allowClientDownload;
        let effectivePaidDownload = allowPaidDownload;
        if (allowPaidDownload === true) effectiveClientDownload = false;
        if (allowClientDownload === true) effectivePaidDownload = false;

        if (effectiveClientDownload !== undefined) { values.push(effectiveClientDownload); updates.push(`allow_client_download=$${values.length}`); }
        if (allowVisitorDownload !== undefined) { values.push(allowVisitorDownload); updates.push(`allow_visitor_download=$${values.length}`); }
        if (effectivePaidDownload !== undefined) { values.push(effectivePaidDownload); updates.push(`allow_paid_download=$${values.length}`); }
        if (pricePerPhoto !== undefined) { values.push(parseFloat(pricePerPhoto)); updates.push(`price_per_photo=$${values.length}`); }
        if (effectivePaidDownload === false && allowPaidDownload === false) updates.push('price_per_photo=NULL');

        values.push(eventId);
        const result = await db.query(
            `UPDATE events SET ${updates.join(',')} WHERE id=$${values.length} RETURNING allow_client_download, allow_visitor_download, allow_paid_download, price_per_photo`,
            values
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Event not found' });
        res.json({ success: true, ...result.rows[0] });
    } catch (err) { res.status(500).json({ error: 'Failed to update download permissions' }); }
});

// PATCH /events/:eventId/quality
router.patch('/:eventId/quality', requireManager, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    const { quality } = req.body;
    const userId = req.user?.userId;

    if (quality !== null && quality !== undefined) {
        const q = parseInt(quality, 10);
        if (isNaN(q) || q < 0 || q > 100) return res.status(400).json({ error: 'quality must be an integer 0–100 or null' });
    }

    try {
        if (req.userRole !== 'admin') {
            const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [userId, eventId]);
            if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
            const userRow = await db.query('SELECT feature_manual_compression FROM users WHERE id=$1', [userId]);
            if (!userRow.rows[0]?.feature_manual_compression) {
                return res.status(403).json({ error: 'Manual compression is not enabled for your account.', upgradeRequired: true });
            }
        }
        const effectiveQuality = (quality !== null && quality !== undefined) ? parseInt(quality, 10) : null;
        await db.query('UPDATE events SET jpeg_quality=$1 WHERE id=$2', [effectiveQuality, eventId]);
        res.json({ success: true, jpeg_quality: effectiveQuality });
    } catch (err) { res.status(500).json({ error: 'Failed to set quality' }); }
});

module.exports = router;