'use strict';

/**
 * src/routes/album.js  (v2)
 * Premium shared print album — manager + client collaborative curation.
 * Original logic preserved exactly.
 * Change: rustfs → seaweedfs (service import only).
 * object_key used for v2; rustfs_object_id as fallback for old photos.
 */

const express = require('express');
const router = express.Router();
const db = require('../db/client');
const { requireUser } = require('../middleware/auth');
const { validateUuid } = require('../middleware/validateUuid');
const { getPresignedUrl } = require('../services/seaweedfs');

async function checkAlbumAccess(userId, userRole) {
    if (userRole === 'admin') return true;
    const row = await db.query('SELECT feature_album FROM users WHERE id=$1', [userId]);
    return row.rows[0]?.feature_album === true;
}

// GET /album/:eventId
router.get('/:eventId', requireUser, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    const userId = req.user?.userId;
    try {
        if (req.userRole !== 'admin') {
            const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [userId, eventId]);
            if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
        }
        const result = await db.query('SELECT photo_id, added_at FROM photo_album WHERE event_id=$1 ORDER BY added_at DESC', [eventId]);
        res.json(result.rows);
    } catch (err) {
        console.error('[album] List IDs error:', err.message);
        res.status(500).json({ error: 'Failed to list album' });
    }
});

// GET /album/:eventId/photos
router.get('/:eventId/photos', requireUser, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    const userId = req.user?.userId;
    try {
        if (req.userRole !== 'admin') {
            const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [userId, eventId]);
            if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
        }
        const eventResult = await db.query('SELECT bucket_name FROM events WHERE id=$1', [eventId]);
        if (!eventResult.rows.length) return res.status(404).json({ error: 'Event not found' });
        const { bucket_name } = eventResult.rows[0];

        const result = await db.query(
            `SELECT ip.id,
              COALESCE(ip.object_key, ip.rustfs_object_id) AS object_key,
              ip.thumbnail_url,
              ip.has_faces, ip.face_count, ip.photo_date, ip.indexed_at
       FROM photo_album pa
       JOIN indexed_photos ip ON pa.photo_id=ip.id
       WHERE pa.event_id=$1 ORDER BY pa.added_at DESC`,
            [eventId]
        );

        const photos = await Promise.all(result.rows.map(async (p) => {
            const thumbKey = p.thumbnail_url || `${eventId}/thumbs/thumb_${p.id}.jpg`;
            const [fullUrl, thumbUrl] = await Promise.all([
                getPresignedUrl(bucket_name, p.object_key, 21600).catch(() => null),
                getPresignedUrl(bucket_name, thumbKey, 21600).catch(() => null),
            ]);
            return { ...p, fullUrl, thumbUrl: thumbUrl || fullUrl };
        }));

        res.json(photos);
    } catch (err) {
        console.error('[album] Get photos error:', err.message);
        res.status(500).json({ error: 'Failed to get album photos' });
    }
});

// POST /album/:eventId/:photoId
router.post('/:eventId/:photoId', requireUser, validateUuid('eventId', 'photoId'), async (req, res) => {
    const { eventId, photoId } = req.params;
    const userId = req.user?.userId;
    try {
        if (!(await checkAlbumAccess(userId, req.userRole))) {
            return res.status(403).json({
                error: 'Album feature is not enabled for your account. Contact the administrator.',
                upgradeRequired: true,
            });
        }
        if (req.userRole !== 'admin') {
            const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [userId, eventId]);
            if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
        }
        await db.query(`INSERT INTO photo_album (event_id, photo_id, added_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [eventId, photoId, userId]);
        res.status(201).json({ added: true });
    } catch (err) {
        if (err.code === '23503') return res.status(404).json({ error: 'Photo or event not found' });
        console.error('[album] Add error:', err.message);
        res.status(500).json({ error: 'Failed to add to album' });
    }
});

// DELETE /album/:eventId/:photoId
router.delete('/:eventId/:photoId', requireUser, validateUuid('eventId', 'photoId'), async (req, res) => {
    const { eventId, photoId } = req.params;
    const userId = req.user?.userId;
    try {
        if (!(await checkAlbumAccess(userId, req.userRole))) {
            return res.status(403).json({
                error: 'Album feature is not enabled for your account.',
                upgradeRequired: true,
            });
        }
        await db.query('DELETE FROM photo_album WHERE event_id=$1 AND photo_id=$2', [eventId, photoId]);
        res.json({ removed: true });
    } catch (err) {
        console.error('[album] Remove error:', err.message);
        res.status(500).json({ error: 'Failed to remove from album' });
    }
});

module.exports = router;
