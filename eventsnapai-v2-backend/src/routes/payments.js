'use strict';

/**
 * src/routes/payments.js  (v2)
 * Razorpay payment integration — per-photo paid downloads.
 * UNCHANGED from original application. No v2 modifications needed.
 *
 * The only internal dependency that changed is mailer.js:
 *   sendPaymentNotificationEmail signature is identical — no updates needed here.
 *
 * db/client.js changed to dual-pool (primary + replica).
 * All payment writes use db.query() which always hits the primary pool.
 * This is correct — payment state must never go to the read replica.
 *
 * Routes:
 *   POST   /payments/create-order
 *   POST   /payments/verify
 *   POST   /payments/webhook          (raw body — express.raw() in app.js)
 *   GET    /payments/my-purchases
 *   GET    /payments/event-paid-photos/:eventId
 *   GET    /payments/event-revenue/:eventId
 *   GET    /payments/admin/all
 *   PATCH  /payments/admin/:orderId/settle
 */

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const Razorpay = require('razorpay');
const db = require('../db/client');
const { requireManager, requireUser } = require('../middleware/auth');
const { validateUuid } = require('../middleware/validateUuid');
const { sendPaymentNotificationEmail } = require('../services/mailer');

// ── Razorpay client ───────────────────────────────────────────────────────────
const razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
});

if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    console.warn('[payments] WARNING: RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is not set. Paid downloads will fail.');
}

// ── Webhook signature verification ───────────────────────────────────────────
function verifyRazorpayWebhook(req, res, next) {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = req.headers['x-razorpay-signature'];

    if (!secret) {
        if (process.env.NODE_ENV === 'production') {
            console.error('[payments/webhook] RAZORPAY_WEBHOOK_SECRET not set — rejecting in production');
            return res.status(500).json({ error: 'Webhook secret not configured' });
        }
        console.warn('[payments/webhook] RAZORPAY_WEBHOOK_SECRET not set — skipping verification (dev/test only)');
        return next();
    }

    if (!signature) return res.status(400).json({ error: 'Missing webhook signature' });

    const expected = crypto
        .createHmac('sha256', secret)
        .update(req.body)
        .digest('hex');

    if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
        console.warn('[payments/webhook] Invalid signature — possible spoofed request');
        return res.status(400).json({ error: 'Invalid webhook signature' });
    }
    next();
}

// ── POST /payments/create-order ───────────────────────────────────────────────
router.post('/create-order', requireUser, async (req, res) => {
    const { eventId, photoIds } = req.body;
    const clientId = req.user.userId;

    if (!eventId || !Array.isArray(photoIds) || photoIds.length === 0) {
        return res.status(400).json({ error: 'eventId and non-empty photoIds array are required' });
    }

    try {
        const [evResult, accessResult] = await Promise.all([
            db.query(
                `SELECT e.id, e.name, e.allow_paid_download, e.price_per_photo,
                u.display_name AS manager_name
         FROM events e LEFT JOIN users u ON u.id=e.owner_id WHERE e.id=$1`,
                [eventId]
            ),
            db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [clientId, eventId]),
        ]);

        if (!evResult.rows.length) return res.status(404).json({ error: 'Event not found' });
        const event = evResult.rows[0];
        if (!accessResult.rows.length) return res.status(403).json({ error: 'No access to this event' });
        if (!event.allow_paid_download) return res.status(400).json({ error: 'Paid downloads are not enabled for this event' });
        if (!event.price_per_photo || parseFloat(event.price_per_photo) < 1) {
            return res.status(400).json({ error: 'Invalid price per photo — manager must set a price ≥ ₹1' });
        }

        const clientResult = await db.query('SELECT display_name, email FROM users WHERE id=$1', [clientId]);
        const client = clientResult.rows[0];

        const photosResult = await db.query(
            `SELECT id FROM indexed_photos WHERE id=ANY($1::uuid[]) AND event_id=$2`,
            [photoIds, eventId]
        );
        const validPhotoIds = photosResult.rows.map(r => r.id);
        if (!validPhotoIds.length) return res.status(400).json({ error: 'No valid photos found' });

        const alreadyPaidResult = await db.query(
            `SELECT photo_id FROM photo_purchases WHERE event_id=$1 AND client_id=$2 AND photo_id=ANY($3::uuid[]) AND status='paid'`,
            [eventId, clientId, validPhotoIds]
        );
        const alreadyPaidIds = new Set(alreadyPaidResult.rows.map(r => r.photo_id));
        const chargeableIds = validPhotoIds.filter(id => !alreadyPaidIds.has(id));

        if (!chargeableIds.length) {
            return res.status(400).json({ error: 'All selected photos are already purchased', alreadyPaidIds: [...alreadyPaidIds] });
        }

        const pricePerPhoto = parseFloat(event.price_per_photo);
        const totalAmount = pricePerPhoto * chargeableIds.length;
        const amountInPaise = Math.round(totalAmount * 100);

        const rzpOrder = await razorpay.orders.create({
            amount: amountInPaise,
            currency: 'INR',
            receipt: `esai_${Date.now()}`,
            notes: {
                platform: 'EventSnapAI',
                event_name: event.name,
                manager_name: event.manager_name || '',
                client_name: client.display_name || '',
                photo_count: String(chargeableIds.length),
                price_per_photo: `₹${pricePerPhoto.toFixed(2)}`,
                order_type: 'photo_download',
            },
        });

        const orderInsert = await db.query(
            `INSERT INTO payment_orders
         (razorpay_order_id, event_id, client_id, photo_ids, photo_count,
          price_per_photo, total_amount, currency, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'INR','created') RETURNING id`,
            [rzpOrder.id, eventId, clientId, chargeableIds, chargeableIds.length, pricePerPhoto, totalAmount]
        );
        const orderId = orderInsert.rows[0].id;

        if (chargeableIds.length > 0) {
            const values = chargeableIds.map((_, i) => {
                const b = i * 6;
                return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6})`;
            }).join(',');
            const params = chargeableIds.flatMap(photoId => [eventId, clientId, photoId, orderId, rzpOrder.id, pricePerPhoto]);
            await db.query(
                `INSERT INTO photo_purchases (event_id,client_id,photo_id,order_id,razorpay_order_id,amount_paid)
         VALUES ${values} ON CONFLICT (event_id,client_id,photo_id) DO NOTHING`,
                params
            );
        }

        res.json({
            orderId, razorpayOrderId: rzpOrder.id, amount: amountInPaise, currency: 'INR',
            keyId: process.env.RAZORPAY_KEY_ID, photoCount: chargeableIds.length,
            chargeableIds, alreadyPaidIds: [...alreadyPaidIds],
            eventId, eventName: event.name, managerName: event.manager_name || '',
            clientName: client.display_name || '', clientEmail: client.email || '',
        });
    } catch (err) {
        console.error('[payments] create-order error:', err.message);
        res.status(500).json({ error: 'Failed to create payment order' });
    }
});

// ── POST /payments/verify ─────────────────────────────────────────────────────
router.post('/verify', requireUser, async (req, res) => {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    const clientId = req.user.userId;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ error: 'razorpay_order_id, razorpay_payment_id, and razorpay_signature are required' });
    }

    const expectedSignature = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');

    if (!crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(razorpay_signature))) {
        console.warn(`[payments/verify] Invalid signature for order ${razorpay_order_id}`);
        return res.status(400).json({ error: 'Invalid payment signature — verification failed' });
    }

    try {
        const orderResult = await db.query(
            `SELECT po.*, e.name AS event_name, e.owner_id,
              uc.display_name AS client_name, uc.email AS client_email,
              um.display_name AS manager_name, um.email AS manager_email
       FROM payment_orders po JOIN events e ON e.id=po.event_id
       JOIN users uc ON uc.id=po.client_id LEFT JOIN users um ON um.id=e.owner_id
       WHERE po.razorpay_order_id=$1 AND po.client_id=$2`,
            [razorpay_order_id, clientId]
        );

        if (!orderResult.rows.length) return res.status(404).json({ error: 'Order not found or does not belong to this client' });
        const order = orderResult.rows[0];
        if (order.status === 'paid') return res.json({ verified: true, alreadyPaid: true });

        await db.query(
            `UPDATE payment_orders SET status='paid', razorpay_payment_id=$1, webhook_received_at=now() WHERE razorpay_order_id=$2`,
            [razorpay_payment_id, razorpay_order_id]
        );
        await db.query(
            `UPDATE photo_purchases SET status='paid', razorpay_payment_id=$1, purchased_at=now() WHERE razorpay_order_id=$2`,
            [razorpay_payment_id, razorpay_order_id]
        );

        console.log(`[payments/verify] Payment verified: ${razorpay_payment_id} | ${order.photo_count} photos | ₹${order.total_amount}`);

        sendPaymentNotificationEmail({
            eventName: order.event_name, managerName: order.manager_name || 'Manager',
            managerEmail: order.manager_email || null, clientName: order.client_name || 'Client',
            photoCount: order.photo_count, pricePerPhoto: parseFloat(order.price_per_photo),
            totalAmount: parseFloat(order.total_amount), razorpayOrderId: razorpay_order_id,
            razorpayPaymentId: razorpay_payment_id, paidAt: new Date().toISOString(),
        }).catch(err => console.error('[payments/verify] Email failed:', err.message));

        return res.json({ verified: true, alreadyPaid: false });
    } catch (err) {
        console.error('[payments/verify] Error:', err.message);
        return res.status(500).json({ error: 'Verification processing error' });
    }
});

// ── POST /payments/webhook ────────────────────────────────────────────────────
// express.raw() applied at route level so webhook body arrives as raw Buffer
router.post('/webhook', express.raw({ type: 'application/json' }), verifyRazorpayWebhook, async (req, res) => {
    let event;
    try { event = JSON.parse(req.body.toString()); }
    catch { return res.status(400).json({ error: 'Invalid JSON in webhook body' }); }

    if (event.event !== 'payment.captured') return res.json({ received: true, action: 'ignored' });

    const payment = event.payload?.payment?.entity;
    const razorpayOrderId = payment?.order_id;
    const razorpayPaymentId = payment?.id;
    if (!razorpayOrderId || !razorpayPaymentId) return res.status(400).json({ error: 'Missing order_id or payment id' });

    try {
        const orderResult = await db.query(
            `SELECT po.*, e.name AS event_name, e.owner_id,
              uc.display_name AS client_name, uc.email AS client_email,
              um.display_name AS manager_name, um.email AS manager_email
       FROM payment_orders po JOIN events e ON e.id=po.event_id
       JOIN users uc ON uc.id=po.client_id LEFT JOIN users um ON um.id=e.owner_id
       WHERE po.razorpay_order_id=$1`,
            [razorpayOrderId]
        );

        if (!orderResult.rows.length) {
            console.warn(`[payments/webhook] Unknown order: ${razorpayOrderId}`);
            return res.json({ received: true, action: 'order_not_found' });
        }

        const order = orderResult.rows[0];
        if (order.status === 'paid') return res.json({ received: true, action: 'already_processed' });

        await db.query(
            `UPDATE payment_orders SET status='paid', razorpay_payment_id=$1, webhook_received_at=now() WHERE razorpay_order_id=$2`,
            [razorpayPaymentId, razorpayOrderId]
        );
        await db.query(
            `UPDATE photo_purchases SET status='paid', razorpay_payment_id=$1, purchased_at=now() WHERE razorpay_order_id=$2`,
            [razorpayPaymentId, razorpayOrderId]
        );

        console.log(`[payments/webhook] Confirmed: ${razorpayPaymentId} | ${order.photo_count} photos | ₹${order.total_amount}`);

        sendPaymentNotificationEmail({
            eventName: order.event_name, managerName: order.manager_name || 'Manager',
            managerEmail: order.manager_email || null, clientName: order.client_name || 'Client',
            photoCount: order.photo_count, pricePerPhoto: parseFloat(order.price_per_photo),
            totalAmount: parseFloat(order.total_amount), razorpayOrderId,
            razorpayPaymentId, paidAt: new Date().toISOString(),
        }).catch(err => console.error('[payments/webhook] Email failed:', err.message));

        return res.json({ received: true, action: 'payment_confirmed' });
    } catch (err) {
        console.error('[payments/webhook] Error:', err.message);
        return res.status(500).json({ error: 'Webhook processing error' });
    }
});

// ── GET /payments/my-purchases ────────────────────────────────────────────────
router.get('/my-purchases', requireUser, async (req, res) => {
    const { eventId } = req.query;
    const clientId = req.user.userId;
    if (!eventId) return res.status(400).json({ error: 'eventId query param required' });
    try {
        const result = await db.query(
            `SELECT photo_id FROM photo_purchases WHERE event_id=$1 AND client_id=$2 AND status='paid'`,
            [eventId, clientId]
        );
        res.json({ paidPhotoIds: result.rows.map(r => r.photo_id) });
    } catch (err) { res.status(500).json({ error: 'Failed to load purchases' }); }
});

// ── GET /payments/event-paid-photos/:eventId ──────────────────────────────────
router.get('/event-paid-photos/:eventId', requireManager, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    const managerId = req.user.userId;
    try {
        if (req.userRole !== 'admin') {
            const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [managerId, eventId]);
            if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });
        }
        const [paidPhotos, soldCount] = await Promise.all([
            db.query(`SELECT DISTINCT photo_id FROM photo_purchases WHERE event_id=$1 AND status='paid'`, [eventId]),
            db.query(`SELECT COALESCE(SUM(photo_count),0) AS photos_sold FROM payment_orders WHERE event_id=$1 AND status='paid'`, [eventId]),
        ]);
        res.json({
            paidPhotoIds: paidPhotos.rows.map(r => r.photo_id),
            photosSoldCount: parseInt(soldCount.rows[0].photos_sold, 10),
        });
    } catch (err) { res.status(500).json({ error: 'Failed to load paid photos' }); }
});

// ── GET /payments/event-revenue/:eventId ─────────────────────────────────────
router.get('/event-revenue/:eventId', requireManager, validateUuid('eventId'), async (req, res) => {
    const { eventId } = req.params;
    const managerId = req.user.userId;
    try {
        const access = await db.query('SELECT 1 FROM event_access WHERE user_id=$1 AND event_id=$2', [managerId, eventId]);
        if (!access.rows.length) return res.status(403).json({ error: 'No access to this event' });

        const [summaryResult, ordersResult, paidPhotosResult] = await Promise.all([
            db.query(`SELECT COALESCE(SUM(total_amount),0) AS total_revenue, COUNT(*) AS order_count,
                       COALESCE(SUM(photo_count),0) AS photos_purchased
                FROM payment_orders WHERE event_id=$1 AND status='paid'`, [eventId]),
            db.query(`SELECT po.id, po.razorpay_order_id, po.razorpay_payment_id, po.photo_count,
                       po.price_per_photo, po.total_amount, po.status, po.settled_with_manager,
                       po.settlement_txn_id, po.created_at, po.webhook_received_at, po.photo_ids,
                       u.display_name AS client_name, u.email AS client_email
                FROM payment_orders po JOIN users u ON u.id=po.client_id
                WHERE po.event_id=$1 ORDER BY po.created_at DESC`, [eventId]),
            db.query(`SELECT DISTINCT photo_id FROM photo_purchases WHERE event_id=$1 AND status='paid'`, [eventId]),
        ]);

        const s = summaryResult.rows[0];
        res.json({
            summary: {
                totalRevenue: parseFloat(s.total_revenue),
                orderCount: parseInt(s.order_count, 10),
                photosPurchased: parseInt(s.photos_purchased, 10),
            },
            orders: ordersResult.rows,
            purchasedPhotoIds: paidPhotosResult.rows.map(r => r.photo_id),
        });
    } catch (err) { res.status(500).json({ error: 'Failed to load revenue data' }); }
});

// ── GET /payments/admin/all ───────────────────────────────────────────────────
router.get('/admin/all', async (req, res) => {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || adminKey !== process.env.ADMIN_API_KEY) return res.status(401).json({ error: 'Admin key required' });

    const { eventId, managerId, from, to, settled, status: statusFilter, limit = '100', offset = '0' } = req.query;
    try {
        const where = []; const params = []; let p = 1;
        if (statusFilter) { where.push(`po.status=$${p++}`); params.push(statusFilter); }
        if (eventId) { where.push(`po.event_id=$${p++}`); params.push(eventId); }
        if (managerId) { where.push(`e.owner_id=$${p++}`); params.push(managerId); }
        if (from) { where.push(`po.created_at>=$${p++}`); params.push(from); }
        if (to) { where.push(`po.created_at<=$${p++}`); params.push(to); }
        if (settled === 'true') where.push('po.settled_with_manager=true');
        if (settled === 'false') where.push('po.settled_with_manager=false');
        const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

        const paidWhere = where.filter(c => !c.includes('po.status')).concat(["po.status='paid'"]).join(' AND ');
        const paidParams = params.filter((_, i) => !statusFilter || i !== 0);

        const [totalResult, ordersResult] = await Promise.all([
            db.query(
                `SELECT COALESCE(SUM(po.total_amount),0) AS grand_total, COUNT(*) AS order_count,
                COALESCE(SUM(po.photo_count),0) AS total_photos,
                COALESCE(SUM(CASE WHEN NOT po.settled_with_manager THEN po.total_amount ELSE 0 END),0) AS pending_payout
         FROM payment_orders po JOIN events e ON e.id=po.event_id
         ${paidWhere ? 'WHERE ' + paidWhere : ''}`, paidParams
            ),
            db.query(
                `SELECT po.id, po.razorpay_order_id, po.razorpay_payment_id, po.photo_count,
                po.price_per_photo, po.total_amount, po.currency, po.status,
                po.settled_with_manager, po.settlement_txn_id, po.settled_at,
                po.created_at, po.webhook_received_at, po.photo_ids,
                e.name AS event_name, e.id AS event_id,
                um.display_name AS manager_name, um.email AS manager_email, um.id AS manager_id,
                uc.display_name AS client_name, uc.email AS client_email
         FROM payment_orders po JOIN events e ON e.id=po.event_id
         JOIN users uc ON uc.id=po.client_id LEFT JOIN users um ON um.id=e.owner_id
         ${whereClause} ORDER BY po.created_at DESC LIMIT $${p} OFFSET $${p + 1}`,
                [...params, parseInt(limit, 10), parseInt(offset, 10)]
            ),
        ]);

        const t = totalResult.rows[0];
        res.json({
            summary: {
                grandTotal: parseFloat(t.grand_total),
                orderCount: parseInt(t.order_count, 10),
                totalPhotos: parseInt(t.total_photos, 10),
                pendingPayout: parseFloat(t.pending_payout),
            },
            orders: ordersResult.rows,
        });
    } catch (err) { res.status(500).json({ error: 'Failed to load payment data' }); }
});

// ── PATCH /payments/admin/:orderId/settle ─────────────────────────────────────
router.patch('/admin/:orderId/settle', validateUuid('orderId'), async (req, res) => {
    const adminKey = req.headers['x-admin-key'];
    if (!adminKey || adminKey !== process.env.ADMIN_API_KEY) return res.status(401).json({ error: 'Admin key required' });
    const { orderId } = req.params;
    const { settlementTxnId } = req.body;
    if (!settlementTxnId?.trim()) return res.status(400).json({ error: 'settlementTxnId is required' });
    try {
        const result = await db.query(
            `UPDATE payment_orders SET settled_with_manager=true, settlement_txn_id=$1, settled_at=now()
       WHERE id=$2 AND settled_with_manager=false AND status='paid'
       RETURNING id, settled_with_manager, settlement_txn_id, settled_at`,
            [settlementTxnId.trim(), orderId]
        );
        if (!result.rows.length) return res.status(409).json({ error: 'Order not found, already settled, or not yet paid' });
        res.json({ settled: true, ...result.rows[0] });
    } catch (err) { res.status(500).json({ error: 'Failed to settle order' }); }
});

module.exports = router;