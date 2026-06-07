'use strict';

/**
 * src/routes/favorites.js  (v2)
 * CHANGE: rustfs → seaweedfs (import only).
 * All logic identical to original.
 */

const express = require('express');
const router = express.Router();
const db = require('../db/client');
const { requireUser } = require('../middleware/auth');
const { validateUuid } = require('../middleware/validateUuid');
const { getPresignedUrl } = require('../services/seaweedfs');

// GET /favorites/:eventId
router.get('/:eventId', requireUser, validateUuid('eventId'), async (req, res) => {
  const { eventId } = req.params;
  const userId = req.user?.userId;
  try {
    if (req.userRole !== 'admin') {
      const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [userId, eventId]);
      if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
    }
    const result = await db.query(
      `SELECT DISTINCT pf.photo_id, MIN(pf.marked_at) AS marked_at
       FROM photo_favorites pf WHERE pf.event_id=$1
       GROUP BY pf.photo_id ORDER BY MIN(pf.marked_at) DESC`,
      [eventId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('List favorites error:', err.message);
    res.status(500).json({ error: 'Failed to list favorites' });
  }
});

// GET /favorites/:eventId/photos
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
              ip.thumbnail_url, ip.has_faces, ip.face_count, ip.photo_date, ip.indexed_at
       FROM photo_favorites pf JOIN indexed_photos ip ON pf.photo_id=ip.id
       WHERE pf.event_id=$1 ORDER BY pf.marked_at DESC`,
      [eventId]
    );

    const photos = await Promise.all(result.rows.map(async (p) => {
      const thumbKey = p.thumbnail_url || `${eventId}/thumbs/thumb_${p.id}.jpg`;
      const [thumbUrl, fullUrl] = await Promise.all([
        getPresignedUrl(bucket_name, thumbKey, 21600).catch(() => null),
        getPresignedUrl(bucket_name, p.object_key, 21600).catch(() => null),
      ]);
      return { ...p, thumbUrl, fullUrl };
    }));

    res.json(photos);
  } catch (err) {
    console.error('Get favorite photos error:', err.message);
    res.status(500).json({ error: 'Failed to get favorite photos' });
  }
});

// POST /favorites/:eventId/:photoId
router.post('/:eventId/:photoId', requireUser, validateUuid('eventId', 'photoId'), async (req, res) => {
  const { eventId, photoId } = req.params;
  const userId = req.user?.userId;
  try {
    if (req.userRole !== 'admin') {
      const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [userId, eventId]);
      if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
    }
    await db.query(
      `INSERT INTO photo_favorites (event_id, photo_id, marked_by)
       VALUES ($1,$2,$3) ON CONFLICT (event_id, photo_id, marked_by) DO NOTHING`,
      [eventId, photoId, userId]
    );
    res.status(201).json({ favorited: true });
  } catch (err) {
    if (err.code === '23503') return res.status(404).json({ error: 'Photo or event not found' });
    console.error('Add favorite error:', err.message);
    res.status(500).json({ error: 'Failed to add favorite' });
  }
});

// DELETE /favorites/:eventId/:photoId
router.delete('/:eventId/:photoId', requireUser, validateUuid('eventId', 'photoId'), async (req, res) => {
  const { eventId, photoId } = req.params;
  const userId = req.user?.userId;
  try {
    await db.query(
      'DELETE FROM photo_favorites WHERE event_id=$1 AND photo_id=$2 AND marked_by=$3',
      [eventId, photoId, userId]
    );
    res.json({ unfavorited: true });
  } catch (err) {
    console.error('Remove favorite error:', err.message);
    res.status(500).json({ error: 'Failed to remove favorite' });
  }
});

module.exports = router;