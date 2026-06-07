'use strict';

/**
 * src/routes/photos.js  (v2)
 * All original logic preserved exactly.
 * Changes from original:
 *   - rustfs  → seaweedfs  (service import + function names)
 *   - deleteSubjectFaces (compreface) → deleteFacesByPhoto (insightface)
 *   - rustfs_object_id references → object_key (v2 schema column name)
 *   - checkObjectExists removed (vis_ tier not used in v2 — presigned URL direct)
 *   - has_faces check preserved for backward compat (index_status used going forward)
 */

const express = require('express');
const router = express.Router();
const db = require('../db/client');
const { requireManager, requireUser } = require('../middleware/auth');
const { validateUuid } = require('../middleware/validateUuid');
const {
    getPresignedUrl,
    deleteObject,
    ensureBucket,
} = require('../services/seaweedfs');
const { deleteFacesByPhoto } = require('../services/insightface');

// ── GET /events/:eventId/photos ───────────────────────────────────────────
/**
 * Lists all photos for an event with thumbnail URLs.
 * Sorted by photo_date descending, falling back to indexed_at.
 * Accessible by admin, manager, and user (with event_access check).
 */
router.get('/:eventId/photos', requireUser, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    try {
        if (req.user.role === 'user') {
            const access = await db.query(
                'SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2',
                [req.user.userId, eventId]
            );
            if (access.rows.length === 0) {
                return res.status(403).json({ error: 'No access to this event' });
            }
        }

        const eventResult = await db.query(
            `SELECT id, name, bucket_name, jpeg_quality, is_collaborative,
              allow_client_download, allow_visitor_download,
              allow_paid_download, price_per_photo
       FROM events WHERE id=$1`,
            [eventId]
        );
        if (eventResult.rows.length === 0) {
            return res.status(404).json({ error: 'Event not found' });
        }
        const event = eventResult.rows[0];

        // Verify SeaweedFS bucket exists
        try {
            await ensureBucket(event.bucket_name);
        } catch (bucketErr) {
            console.warn(`[photos] Bucket check failed for ${event.bucket_name}:`, bucketErr.message);
        }

        const photosResult = await db.query(
            `SELECT ip.id,
              COALESCE(ip.object_key, ip.rustfs_object_id) AS object_key,
              ip.rustfs_object_id,
              ip.has_faces, ip.face_count,
              ip.index_status, ip.compression_status,
              ip.photo_date, ip.indexed_at,
              ip.uploaded_by,
              u.display_name AS uploader_name,
              u.username AS uploader_username
       FROM indexed_photos ip
       LEFT JOIN users u ON ip.uploaded_by = u.id
       WHERE ip.event_id=$1
       ORDER BY COALESCE(ip.photo_date, ip.indexed_at) DESC`,
            [eventId]
        );

        // Generate thumbnail URLs only at list time (full URLs fetched on-demand)
        const photos = await Promise.all(photosResult.rows.map(async (p) => {
            const thumbKey = p.thumbnail_url || `${eventId}/thumbs/thumb_${p.id}.jpg`;
            let thumbUrl = null;
            try {
                thumbUrl = await getPresignedUrl(event.bucket_name, thumbKey, 21600);
            } catch (_) { }
            return { ...p, thumbUrl };
        }));

        res.json({ event, photos, total: photos.length });
    } catch (err) {
        console.error('[photos] List error:', err.message);
        res.status(500).json({ error: 'Failed to list photos' });
    }
});

// ── DELETE /events/:eventId/photos/:photoId ───────────────────────────────
/**
 * Deletes a single photo: removes from SeaweedFS, pgvector, and Postgres.
 * Accessible by admin, manager (with event access).
 * Also accessible by collaborative event members who uploaded the photo.
 */
router.delete('/:eventId/photos/:photoId', async (req, res) => {
    const { eventId, photoId } = req.params;

    const jwt = require('jsonwebtoken');
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    let payload;
    try {
        payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
    } catch {
        return res.status(401).json({ error: 'Unauthorized — invalid or expired token' });
    }

    let isMember = false;

    if (payload.role === 'manager' || payload.role === 'admin') {
        if (payload.role === 'manager') {
            const access = await db.query(
                'SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2',
                [payload.userId, eventId]
            ).catch(() => ({ rows: [] }));
            if (!access.rows.length) {
                return res.status(403).json({ error: 'No access to this event' });
            }
        }
    } else if (payload.role === 'user' && payload.eventId === eventId) {
        isMember = true;
    } else {
        return res.status(403).json({ error: 'Forbidden' });
    }

    try {
        const photoResult = await db.query(
            'SELECT * FROM indexed_photos WHERE id=$1 AND event_id=$2',
            [photoId, eventId]
        );
        if (photoResult.rows.length === 0) {
            return res.status(404).json({ error: 'Photo not found' });
        }
        const photo = photoResult.rows[0];

        if (isMember && photo.uploaded_by !== payload.userId) {
            return res.status(403).json({ error: 'You can only delete photos you uploaded' });
        }

        const eventResult = await db.query(
            'SELECT bucket_name FROM events WHERE id=$1',
            [eventId]
        );
        if (eventResult.rows.length === 0) {
            return res.status(404).json({ error: 'Event not found' });
        }
        const bucketName = eventResult.rows[0].bucket_name;

        // 1. Delete from SeaweedFS (original + thumbnail)
        const objectKey = photo.object_key || photo.rustfs_object_id;
        const thumbKey = photo.thumbnail_url || `${eventId}/thumbs/thumb_${photoId}.jpg`;
        try {
            await deleteObject(bucketName, objectKey);
            await deleteObject(bucketName, thumbKey);
        } catch (fsErr) {
            console.warn(`[photos] SeaweedFS delete failed for ${objectKey}:`, fsErr.message);
        }

        // 2. Delete face embeddings from pgvector
        try {
            await deleteFacesByPhoto(photoId);
        } catch (faceErr) {
            console.warn(`[photos] pgvector delete failed for ${photoId}:`, faceErr.message);
        }

        // 3. Delete from Postgres (cascades to favorites, photo_album, face_embeddings)
        await db.query('DELETE FROM indexed_photos WHERE id=$1', [photoId]);

        console.log(`[photos] Deleted photo ${photoId} (${objectKey}) from event ${eventId}`);
        res.json({ deleted: true, photoId, objectKey });
    } catch (err) {
        console.error('[photos] Delete error:', err.message);
        res.status(500).json({ error: 'Failed to delete photo' });
    }
});

// ── GET /events/:eventId/photos/general ──────────────────────────────────
/**
 * Returns all faceless photos for an event with their visibility state.
 * Used by manager to review what visitors see in the General tab.
 */
router.get('/:eventId/photos/general', requireManager, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    try {
        const eventResult = await db.query(
            'SELECT id, name, bucket_name FROM events WHERE id=$1',
            [eventId]
        );
        if (eventResult.rows.length === 0) {
            return res.status(404).json({ error: 'Event not found' });
        }
        const event = eventResult.rows[0];

        const photosResult = await db.query(
            `SELECT id,
              COALESCE(object_key, rustfs_object_id) AS object_key,
              thumbnail_url,
              has_faces, face_count,
              index_status,
              photo_date, indexed_at, visible_in_general
       FROM indexed_photos
       WHERE event_id=$1
         AND (has_faces = false OR index_status = 'no_faces')
       ORDER BY COALESCE(photo_date, indexed_at) DESC`,
            [eventId]
        );

        const photos = await Promise.all(photosResult.rows.map(async (p) => {
            const thumbKey = p.thumbnail_url || `${eventId}/thumbs/thumb_${p.id}.jpg`;
            const [thumbUrl, fullUrl] = await Promise.all([
                getPresignedUrl(event.bucket_name, thumbKey, 21600).catch(() => null),
                getPresignedUrl(event.bucket_name, p.object_key, 21600).catch(() => null),
            ]);
            return { ...p, thumbUrl, fullUrl };
        }));

        res.json({ photos, total: photos.length });
    } catch (err) {
        console.error('[photos] List general error:', err.message);
        res.status(500).json({ error: 'Failed to list general photos' });
    }
});

// ── GET /events/:eventId/photos/:photoId/url ──────────────────────────────
/**
 * On-demand presigned URL for a single photo. Role-aware delivery.
 * Preserved exactly from original — all payment gate logic kept intact.
 */
router.get('/:eventId/photos/:photoId/url', validateUuid('eventId'), async (req, res) => {
    const { eventId, photoId } = req.params;
    const mode = req.query.mode || 'view';

    const jwt = require('jsonwebtoken');
    const authHeader = req.headers['authorization'];
    const adminKey = req.headers['x-admin-key'];

    if (!adminKey && (!authHeader || !authHeader.startsWith('Bearer '))) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    let callerRole = null;
    let callerId = null;

    if (adminKey && adminKey === process.env.ADMIN_API_KEY) {
        callerRole = 'admin';
    } else {
        let payload;
        try {
            payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
        } catch {
            return res.status(401).json({ error: 'Unauthorized — invalid or expired token' });
        }

        callerId = payload.userId;

        if (payload.role === 'admin') {
            callerRole = 'admin';
        } else if (payload.role === 'manager') {
            callerRole = 'manager';
        } else if (payload.role === 'visitor' && payload.eventId === eventId) {
            callerRole = 'visitor';
        } else if (payload.role === 'user') {
            const access = await db.query(
                `SELECT ea.id FROM event_access ea
         WHERE ea.user_id=$1 AND ea.event_id=$2`,
                [payload.userId, eventId]
            ).catch(() => ({ rows: [] }));
            if (!access.rows.length) {
                return res.status(403).json({ error: 'Forbidden' });
            }
            const evCheck = await db.query(
                'SELECT is_collaborative, allow_paid_download FROM events WHERE id=$1',
                [eventId]
            ).catch(() => ({ rows: [] }));
            const evRow = evCheck.rows[0];
            callerRole = (evRow?.is_collaborative && payload.eventId === eventId) ? 'collab' : 'client';
        } else {
            return res.status(403).json({ error: 'Forbidden' });
        }
    }

    try {
        const photoResult = await db.query(
            `SELECT ip.id,
              COALESCE(ip.object_key, ip.rustfs_object_id) AS object_key,
              ip.thumbnail_url,
              e.bucket_name, e.allow_paid_download, e.allow_client_download
       FROM indexed_photos ip
       JOIN events e ON e.id = ip.event_id
       WHERE ip.id=$1 AND ip.event_id=$2`,
            [photoId, eventId]
        );
        if (!photoResult.rows.length) {
            return res.status(404).json({ error: 'Photo not found' });
        }

        const { object_key, thumbnail_url, bucket_name, allow_paid_download } = photoResult.rows[0];

        // Payment gate — preserved from original
        if (callerRole === 'client' && mode === 'download' && allow_paid_download) {
            const purchase = await db.query(
                `SELECT id FROM photo_purchases
         WHERE event_id=$1 AND client_id=$2 AND photo_id=$3 AND status='paid'`,
                [eventId, callerId, photoId]
            );
            if (!purchase.rows.length) {
                return res.status(403).json({
                    error: 'PURCHASE_REQUIRED',
                    message: 'Purchase this photo to download',
                });
            }
        }

        const thumbKey = thumbnail_url || `${eventId}/thumbs/thumb_${photoId}.jpg`;
        const expiry = 21600; // 6 hours — matches visitor JWT
        const [fullUrl, thumbUrl] = await Promise.all([
            getPresignedUrl(bucket_name, object_key, expiry),
            getPresignedUrl(bucket_name, thumbKey, expiry).catch(() => null),
        ]);

        res.json({ fullUrl, thumbUrl: thumbUrl || fullUrl });
    } catch (err) {
        console.error('[photos] On-demand URL error:', err.message);
        res.status(500).json({ error: 'Failed to generate photo URL' });
    }
});

// ── PATCH /events/:eventId/photos/:photoId/general-visibility ─────────────
/**
 * Toggles whether a faceless photo appears in the visitor General tab.
 * Preserved exactly from original.
 */
router.patch(
    '/:eventId/photos/:photoId/general-visibility',
    requireManager,
    validateUuid('eventId'),
    async (req, res) => {
        const { eventId, photoId } = req.params;
        const { visible } = req.body;
        if (typeof visible !== 'boolean') {
            return res.status(400).json({ error: '"visible" must be a boolean' });
        }
        try {
            const result = await db.query(
                `UPDATE indexed_photos
         SET visible_in_general=$1
         WHERE id=$2 AND event_id=$3
           AND (has_faces = false OR index_status = 'no_faces')
         RETURNING id, visible_in_general`,
                [visible, photoId, eventId]
            );
            if (result.rows.length === 0) {
                return res.status(404).json({ error: 'Photo not found or is not a general photo' });
            }
            res.json({ updated: true, visible_in_general: result.rows[0].visible_in_general });
        } catch (err) {
            console.error('[photos] Toggle visibility error:', err.message);
            res.status(500).json({ error: 'Failed to update visibility' });
        }
    }
);

module.exports = router;