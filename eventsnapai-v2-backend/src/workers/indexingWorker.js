'use strict';

/**
 * src/workers/indexingWorker.js  (v2)
 * BullMQ consumer — Redis db:1 (index queue).
 * Fetches compressed photo from SeaweedFS, sends to InsightFace /detect,
 * stores 512-d ArcFace embeddings in pgvector, emits Socket.io events.
 * On 3 failures: email alert.
 */

const { Worker } = require('bullmq');
const db = require('../db/client');
const redis = require('../db/redisClient');
const seaweed = require('../services/seaweedfs');
const { detectFaces, indexFace } = require('../services/insightface');
const { emitToSession } = require('../services/websocket');
const { sendFailureAlert } = require('../services/mailer');

const REDIS_DB_INDEX = parseInt(process.env.REDIS_DB_INDEX || '1', 10);
const CONCURRENCY = parseInt(process.env.INDEXING_CONCURRENCY || '2', 10);
// CHANGE_IN_PROD (GPU): INDEXING_CONCURRENCY=8

const worker = new Worker(
  'index',
  async (job) => {
    const { eventId, photoId, bucket, objectKey, managerId, sessionId, filename } = job.data;

    job.log(`Indexing ${filename} — photo ${photoId}`);
    emitToSession(sessionId, 'index:start', { photoId, sessionId });

    await db.query(
      `INSERT INTO job_tracking (session_id, manager_id, event_id, photo_id, filename, step, status)
       VALUES ($1,$2,$3,$4,$5,'INDEXED','processing') ON CONFLICT DO NOTHING`,
      [sessionId, managerId, eventId, photoId, filename]
    );
    await db.query(
      `UPDATE indexed_photos SET index_status='processing' WHERE id=$1`,
      [photoId]
    );

    // 1. Fetch compressed image from SeaweedFS
    let imageBuffer;
    try {
      imageBuffer = await seaweed.getObjectBuffer(bucket, objectKey);
    } catch (err) {
      throw new Error(`SeaweedFS fetch failed for ${objectKey}: ${err.message}`);
    }

    // 2. Send to InsightFace sidecar
    let faces;
    try {
      faces = await detectFaces(imageBuffer);
    } catch (err) {
      throw new Error(`InsightFace detection failed: ${err.message}`);
    }

    job.log(`Detected ${faces?.length || 0} faces`);

    // 3. No faces — photo stored but not face-searchable
    if (!faces || faces.length === 0) {
      await db.query(
        `UPDATE indexed_photos SET index_status='no_faces', face_count=0 WHERE id=$1`,
        [photoId]
      );
      await db.query(
        `UPDATE job_tracking SET status='no_faces' WHERE photo_id=$1 AND step='INDEXED'`,
        [photoId]
      );
      emitToSession(sessionId, 'index:no_faces', { photoId, sessionId });
      job.log('No faces — photo stored, not face-searchable');
      return { photoId, faces: 0, status: 'no_faces' };
    }

    // 4. Insert each face embedding into pgvector
    let indexedCount = 0;
    for (const face of faces) {
      if (!face.embedding || face.embedding.length !== 512) {
        job.log(`Face ${face.face_index} has no valid embedding — skipping`);
        continue;
      }
      const cropKey = seaweed.faceKey(eventId, photoId, face.face_index);
      try {
        await indexFace(eventId, photoId, face.face_index, face.embedding, cropKey);
        indexedCount++;
      } catch (err) {
        job.log(`Failed to index face ${face.face_index}: ${err.message}`);
      }
    }

    // 5. Mark as indexed
    await db.query(
      `UPDATE indexed_photos SET index_status='indexed', face_count=$1 WHERE id=$2`,
      [indexedCount, photoId]
    );
    await db.query(
      `UPDATE job_tracking SET status='done' WHERE photo_id=$1 AND step='INDEXED'`,
      [photoId]
    );

    emitToSession(sessionId, 'index:done', { photoId, faceCount: indexedCount, sessionId });
    job.log(`Indexing complete — ${indexedCount} faces stored`);
    return { photoId, faces: indexedCount, status: 'done' };
  },
  {
    connection: redis.getBullMQConnection(REDIS_DB_INDEX),
    concurrency: CONCURRENCY,
    removeOnComplete: { count: 500 },
    removeOnFail: { count: 200 },
  }
);

worker.on('failed', async (job, err) => {
  console.error(`[index-worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}): ${err.message}`);
  if (job?.attemptsMade >= 3) {
    const { photoId, eventId, filename, sessionId } = job?.data || {};

    if (photoId) {
      await db.query(`UPDATE indexed_photos SET index_status='index_failed' WHERE id=$1`, [photoId]).catch(() => { });
      await db.query(`UPDATE job_tracking SET status='failed', error_msg=$1 WHERE photo_id=$2 AND step='INDEXED'`, [err.message, photoId]).catch(() => { });
    }
    if (sessionId) emitToSession(sessionId, 'index:failed', { photoId, error: err.message, sessionId });

    if (process.env.ALERT_EMAIL_INDEX_FAILURE !== 'false') {
      await sendFailureAlert({
        to: process.env.ALERT_EMAIL_TO || 'info@raidcloud.in',
        stage: 'Face Indexing',
        eventId,
        photoId,
        filename: filename || photoId,
        error: err.message,
      });
    }
  }
});

worker.on('completed', (job, result) =>
  console.log(`[index-worker] ${job.id} — ${result?.faces} faces, ${result?.status}`)
);
worker.on('error', (err) => console.error('[index-worker] Error:', err.message));

console.log(`[index-worker] Started — concurrency=${CONCURRENCY}`);