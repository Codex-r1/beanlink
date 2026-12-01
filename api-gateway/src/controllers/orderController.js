const pool = require('../config/db');

const VALID_STATUSES = ['pending', 'confirmed', 'processing', 'completed', 'cancelled'];
const IDEMPOTENCY_WINDOW_MINUTES = 3;

/* ============================================================================
   GET /api/orders?role=seller|buyer|all&status=
   ========================================================================== */
exports.getOrders = async (req, res) => {
  const { role, status } = req.query;
  const userId = req.user.user_id;
  
  let query = `
    SELECT 
      t.txn_id,
      t.total_amount,
      t.status,
      t.payment_status,
      t.fulfillment_method,
      t.fulfillment_status,
      t.delivery_address,
      t.delivery_landmark,
      t.pickup_point,
      t.courier_name,
      t.estimated_arrival,
      t.created_at,
      t.buyer_id,
      l.listing_id,
      l.title,
      l.variety,
      l.location,
      l.seller_id,
      oi.quantity,
      buyer.full_name as buyer_name,
      buyer.phone_number as buyer_phone,
      seller.full_name as seller_name,
      seller.phone_number as seller_phone
    FROM transactions t
    JOIN order_items oi ON oi.txn_id = t.txn_id
    JOIN listings l ON l.listing_id = oi.listing_id
    JOIN users buyer ON t.buyer_id = buyer.user_id
    JOIN users seller ON l.seller_id = seller.user_id
    -- THIS IS THE CRITICAL FIX: Show orders where I am the buyer OR the seller
    WHERE (t.buyer_id = $1 OR l.seller_id = $1)
  `;
  const params = [userId];

  // If they explicitly filter by role, apply it
  if (role === 'buyer') {
    query += ` AND t.buyer_id = $1`;
  } else if (role === 'seller') {
    query += ` AND l.seller_id = $1`;
  }

  if (status) {
    query += ` AND t.status = $${params.length + 1}`;
    params.push(status);
  }

  query += ` ORDER BY t.created_at DESC`;

  try {
    const { rows } = await pool.query(query, params);
    
    const orders = rows.map(r => {
      // Determine if the current user is the buyer or seller for this specific order
      const isBuyer = String(r.buyer_id) === String(userId);
      
      return {
        id: `ORD-${r.txn_id}`,
        rawId: r.txn_id,
        item: r.title || r.variety,
        // If I'm the buyer, show me the seller's name. If I'm the seller, show the buyer's name.
        counterpartyName: isBuyer ? r.seller_name : r.buyer_name,
        counterpartyPhone: isBuyer ? r.seller_phone : r.buyer_phone,
        counterpartyLocation: r.location,
        quantity: r.quantity,
        amount: r.total_amount,
        date: r.created_at,
        status: r.status,
        paymentStatus: r.payment_status,
        fulfillmentMethod: r.fulfillment_method,
        fulfillmentStatus: r.fulfillment_status,
        deliveryAddress: r.delivery_address,
        deliveryLandmark: r.delivery_landmark,
        // Used by the notification bell ("ready at …", "on the way with …")
        pickupPoint: r.pickup_point || r.location,
        courierName: r.courier_name,
        estimatedArrival: r.estimated_arrival,
        // This is what your UI uses to show the right buttons!
        myRole: isBuyer ? "buyer" : "seller" 
      };
    });

    res.json({ orders });
  } catch (err) {
    console.error('getOrders error:', err);
    res.status(500).json({ error: 'Failed to fetch orders' });
  }
};
/* ============================================================================
   GET /api/orders/:id
   ========================================================================== */
exports.getOne = async (req, res) => {
  const userId = req.user.user_id;
  try {
    const { rows } = await pool.query(
      `SELECT
         t.txn_id, t.status, t.total_amount, t.created_at,
         t.payment_status, t.mpesa_receipt,
         t.fulfillment_method, t.fulfillment_status,
         t.delivery_address, t.delivery_landmark,
         -- The pickup code proves the buyer collected the order, so only
         -- the buyer may see it. The seller types in what the buyer shows.
         CASE WHEN t.buyer_id = $2 THEN t.pickup_code END AS pickup_code,
         t.dispatched_at, t.delivered_at,
         t.pickup_point, t.pickup_hours, t.pickup_notes, t.pickup_contact_phone,
         t.courier_type, t.courier_name, t.courier_phone, t.courier_vehicle,
         t.estimated_arrival,
         t.buyer_id, buyer.full_name AS buyer_name, buyer.phone_number AS buyer_phone,
         l.listing_id, l.title, l.category, l.variety, l.location,
         l.seller_id, seller.full_name AS seller_name, seller.phone_number AS seller_phone,
         oi.quantity, oi.unit_price
       FROM transactions t
       JOIN order_items oi ON oi.txn_id = t.txn_id
       JOIN listings l ON l.listing_id = oi.listing_id
       JOIN users buyer ON buyer.user_id = t.buyer_id
       JOIN users seller ON seller.user_id = l.seller_id
       WHERE t.txn_id = $1 AND (t.buyer_id = $2 OR l.seller_id = $2)`,
      [req.params.id, userId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json({ order: rows[0] });
  } catch (err) {
    console.error('getOne order', err);
    res.status(500).json({ error: 'Failed to load order' });
  }
};

/* ============================================================================
   GET /api/orders/:id/payment-status
   ========================================================================== */
exports.getPaymentStatus = async (req, res) => {
  const userId = req.user.user_id;
  try {
    const { rows } = await pool.query(
      `SELECT status, payment_status, mpesa_receipt
         FROM transactions
        WHERE txn_id = $1 AND buyer_id = $2`,
      [req.params.id, userId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('getPaymentStatus', err);
    res.status(500).json({ error: 'Failed to fetch payment status' });
  }
};

/* ============================================================================
   POST /api/orders
   Idempotent: reuses a recent pending order for the same buyer+listing.
   ========================================================================== */
exports.create = async (req, res) => {
  const { listing_id, quantity } = req.body;
  const userId = req.user.user_id;

  if (!listing_id || !quantity || Number(quantity) <= 0) {
    return res.status(400).json({ error: 'listing_id and positive quantity required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Idempotency: is there a recent pending order from this buyer for this
    // listing and the SAME quantity? If so, return it instead of creating a
    // new one. (Matching the quantity matters: otherwise a buyer who changes
    // the quantity and retries would be charged for the old amount.)
    const existing = await client.query(
      `SELECT t.txn_id, t.status, t.payment_status, t.total_amount
         FROM transactions t
         JOIN order_items oi ON oi.txn_id = t.txn_id
        WHERE t.buyer_id = $1
          AND oi.listing_id = $2
          AND oi.quantity = $4
          AND t.status = 'pending'
          AND t.created_at > now() - ($3 || ' minutes')::interval
        ORDER BY t.created_at DESC
        LIMIT 1`,
      [userId, listing_id, String(IDEMPOTENCY_WINDOW_MINUTES), Number(quantity)]
    );

    if (existing.rows.length > 0) {
      await client.query('COMMIT');
      return res.status(200).json({
        order: existing.rows[0],
        reused: true,
      });
    }

    // Lock the listing row so concurrent buyers can't oversell
    const { rows: [listing] } = await client.query(
      `SELECT listing_id, seller_id, price_per_unit, quantity_available, status
         FROM listings WHERE listing_id = $1 FOR UPDATE`,
      [listing_id]
    );

    if (!listing) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Listing not found' });
    }
    if (listing.status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Listing not available' });
    }
    if (String(listing.seller_id) === String(userId)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: "You can't buy your own listing" });
    }
    if (Number(quantity) > Number(listing.quantity_available)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Requested quantity exceeds availability' });
    }

    const total = Number(quantity) * Number(listing.price_per_unit);

    const { rows: [txn] } = await client.query(
      `INSERT INTO transactions (buyer_id, total_amount, status)
       VALUES ($1, $2, 'pending')
       RETURNING *`,
      [userId, total]
    );

    await client.query(
      `INSERT INTO order_items (txn_id, listing_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4)`,
      [txn.txn_id, listing_id, quantity, listing.price_per_unit]
    );

    await client.query(
      `UPDATE listings
          SET quantity_available = quantity_available - $1
        WHERE listing_id = $2`,
      [quantity, listing_id]
    );

    await client.query('COMMIT');
    res.status(201).json({ order: txn, reused: false });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('create order', err);
    res.status(500).json({ error: 'Failed to create order' });
  } finally {
    client.release();
  }
};

/* ============================================================================
   PATCH /api/orders/:id/status
   ========================================================================== */
// Order status is driven by payment (M-Pesa callback) and fulfillment
// (seller-advance / confirm-receipt), so users cannot set it freely.
// Previously either party could set any status, e.g. a buyer marking their
// own unpaid order "completed". The only manual change allowed now is a buyer
// cancelling their own order before paying, which returns the stock.
exports.updateStatus = async (req, res) => {
  const { status } = req.body;
  if (!VALID_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  if (status !== 'cancelled') {
    return res.status(400).json({ error: 'Order status changes automatically with payment and delivery' });
  }

  const userId = req.user.user_id;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE transactions SET status = 'cancelled'
        WHERE txn_id = $1 AND buyer_id = $2
          AND status = 'pending'
          AND COALESCE(payment_status::text, '') <> 'paid'
        RETURNING *`,
      [req.params.id, userId]
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Only your own unpaid orders can be cancelled' });
    }

    // Put the reserved quantity back on the listing.
    await client.query(
      `UPDATE listings l
          SET quantity_available = l.quantity_available + oi.quantity
         FROM order_items oi
        WHERE oi.txn_id = $1 AND l.listing_id = oi.listing_id`,
      [req.params.id]
    );
    await client.query('COMMIT');
    res.json({ order: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('updateStatus order', err);
    res.status(500).json({ error: 'Failed to update order status' });
  } finally {
    client.release();
  }
};

/* ============================================================================
   PATCH /api/orders/:id/fulfillment
   ========================================================================== */
const VALID_METHODS = ['pickup', 'delivery'];

exports.setFulfillment = async (req, res) => {
  const userId = req.user.user_id;
  const { method, address, landmark } = req.body;

  if (!VALID_METHODS.includes(method)) {
    return res.status(400).json({ error: 'Invalid fulfillment method' });
  }
  if (method === 'delivery' && !address) {
    return res.status(400).json({ error: 'Delivery address is required' });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE transactions
          SET fulfillment_method = $1,
              delivery_address = $2,
              delivery_landmark = $3
        WHERE txn_id = $4 AND buyer_id = $5 AND status = 'pending'
        RETURNING txn_id, fulfillment_method, delivery_address, delivery_landmark`,
      [method, address || null, landmark || null, req.params.id, userId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Order not found, not yours, or already paid' });
    }
    res.json({ order: rows[0] });
  } catch (err) {
    console.error('setFulfillment', err);
    res.status(500).json({ error: 'Failed to save fulfillment details' });
  }
};

/* ============================================================================
   PATCH /api/orders/:id/seller-advance
   ========================================================================== */
const generatePickupCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
};

// Kenyan phone numbers: 07xxxxxxxx, 01xxxxxxxx, 2547xxxxxxxx or +2547xxxxxxxx
const KE_PHONE = /^(\+?254|0)\d{9}$/;
const cleanText = (v, max = 200) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
const cleanPhone = (v) => {
  const p = typeof v === 'string' ? v.replace(/[\s-]/g, '') : '';
  return p || null;
};

exports.sellerAdvance = async (req, res) => {
  const userId = req.user.user_id;
  const { action } = req.body;

  const allowed = ['ready_for_pickup', 'dispatched', 'issue'];
  if (!allowed.includes(action)) {
    return res.status(400).json({ error: 'Invalid action' });
  }

  try {
    const check = await pool.query(
      `SELECT t.txn_id, t.fulfillment_method, t.fulfillment_status, t.payment_status,
              t.pickup_code, seller.full_name AS seller_name, seller.phone_number AS seller_phone
         FROM transactions t
         JOIN order_items oi ON oi.txn_id = t.txn_id
         JOIN listings l ON l.listing_id = oi.listing_id
         JOIN users seller ON seller.user_id = l.seller_id
        WHERE t.txn_id = $1 AND l.seller_id = $2`,
      [req.params.id, userId]
    );
    if (check.rows.length === 0) {
      return res.status(404).json({ error: 'Order not found or not yours' });
    }

    const order = check.rows[0];
    const method = order.fulfillment_method;

    // Never prepare or send goods that have not been paid for, and never
    // move a completed order backwards.
    if (String(order.payment_status) !== 'paid') {
      return res.status(400).json({ error: 'This order has not been paid yet' });
    }
    if (order.fulfillment_status === 'delivered') {
      return res.status(400).json({ error: 'This order is already complete' });
    }

    // Fields saved with each action. Every update sets all of them, so
    // unused ones stay NULL.
    const fields = {
      pickup_point: null, pickup_hours: null, pickup_notes: null, pickup_contact_phone: null,
      courier_type: null, courier_name: null, courier_phone: null, courier_vehicle: null,
      estimated_arrival: null,
    };
    let pickupCode = null;
    let dispatchedAt = null;

    if (action === 'ready_for_pickup') {
      if (method !== 'pickup') return res.status(400).json({ error: 'This is not a pickup order' });

      const pickupPoint = cleanText(req.body.pickup_point);
      if (!pickupPoint) return res.status(400).json({ error: 'Please enter where the buyer should collect the order' });
      const contactPhone = cleanPhone(req.body.pickup_contact_phone) || cleanPhone(order.seller_phone);
      if (req.body.pickup_contact_phone && !KE_PHONE.test(contactPhone)) {
        return res.status(400).json({ error: 'Please enter a valid contact phone number' });
      }

      Object.assign(fields, {
        pickup_point: pickupPoint,
        pickup_hours: cleanText(req.body.pickup_hours),
        pickup_notes: cleanText(req.body.pickup_notes, 500),
        pickup_contact_phone: contactPhone,
      });
      pickupCode = order.pickup_code || generatePickupCode();
    } else if (action === 'dispatched') {
      if (method !== 'delivery') return res.status(400).json({ error: 'This is not a delivery order' });

      const isRider = req.body.courier_type === 'rider';
      const courierName = isRider ? cleanText(req.body.courier_name, 100) : order.seller_name;
      const courierPhone = isRider ? cleanPhone(req.body.courier_phone) : cleanPhone(order.seller_phone);
      if (isRider && (!courierName || !courierPhone || !KE_PHONE.test(courierPhone))) {
        return res.status(400).json({ error: "Please enter the rider's name and a valid phone number" });
      }

      const eta = req.body.estimated_arrival ? new Date(req.body.estimated_arrival) : null;
      if (!eta || Number.isNaN(eta.getTime())) {
        return res.status(400).json({ error: 'Please choose when the order should arrive' });
      }
      if (eta.getTime() < Date.now() - 5 * 60 * 1000) {
        return res.status(400).json({ error: 'The arrival time must be in the future' });
      }

      Object.assign(fields, {
        courier_type: isRider ? 'rider' : 'seller',
        courier_name: courierName,
        courier_phone: courierPhone,
        courier_vehicle: isRider ? cleanText(req.body.courier_vehicle, 100) : null,
        estimated_arrival: eta.toISOString(),
      });
      dispatchedAt = new Date();
    }

    // 'issue' only changes the status and keeps any details already saved.
    const saveDetails = action !== 'issue';

    const { rows } = await pool.query(
      `UPDATE transactions
          SET fulfillment_status = $1::fulfillment_status_enum,
              pickup_code = COALESCE($2, pickup_code),
              dispatched_at = COALESCE($3, dispatched_at),
              pickup_point         = CASE WHEN $5 THEN $6  ELSE pickup_point END,
              pickup_hours         = CASE WHEN $5 THEN $7  ELSE pickup_hours END,
              pickup_notes         = CASE WHEN $5 THEN $8  ELSE pickup_notes END,
              pickup_contact_phone = CASE WHEN $5 THEN $9  ELSE pickup_contact_phone END,
              courier_type         = CASE WHEN $5 THEN $10 ELSE courier_type END,
              courier_name         = CASE WHEN $5 THEN $11 ELSE courier_name END,
              courier_phone        = CASE WHEN $5 THEN $12 ELSE courier_phone END,
              courier_vehicle      = CASE WHEN $5 THEN $13 ELSE courier_vehicle END,
              estimated_arrival    = CASE WHEN $5 THEN $14::timestamptz ELSE estimated_arrival END
        WHERE txn_id = $4
        RETURNING txn_id, fulfillment_status, dispatched_at,
                  pickup_point, pickup_hours, pickup_notes, pickup_contact_phone,
                  courier_type, courier_name, courier_phone, courier_vehicle, estimated_arrival`,
      [
        action, pickupCode, dispatchedAt, req.params.id, saveDetails,
        fields.pickup_point, fields.pickup_hours, fields.pickup_notes, fields.pickup_contact_phone,
        fields.courier_type, fields.courier_name, fields.courier_phone, fields.courier_vehicle,
        fields.estimated_arrival,
      ]
    );

    // pickup_code is not returned: it belongs to the buyer.
    res.json({ order: rows[0] });
  } catch (err) {
    console.error('sellerAdvance', err);
    res.status(500).json({ error: 'Failed to update fulfillment' });
  }
};

/* ============================================================================
   PATCH /api/orders/:id/confirm-receipt
   ========================================================================== */
exports.buyerConfirm = async (req, res) => {
  const userId = req.user.user_id;
  const { pickup_code } = req.body;

  try {
    // Check if user is buyer OR seller for this order
       const { rows: [order] } = await pool.query(
      `SELECT t.txn_id, t.fulfillment_method, t.fulfillment_status, t.pickup_code, t.buyer_id, l.seller_id
         FROM transactions t
         JOIN order_items oi ON oi.txn_id = t.txn_id
         JOIN listings l ON l.listing_id = oi.listing_id
        WHERE t.txn_id = $1 AND (t.buyer_id = $2 OR l.seller_id = $2)`,
      [req.params.id, userId]
    );
    
    if (!order) return res.status(404).json({ error: 'Order not found or not yours' });

    if (order.fulfillment_status === 'delivered') {
      return res.status(400).json({ error: 'This order is already complete' });
    }

    if (order.fulfillment_method === 'pickup') {
      // Handover: the SELLER enters the code the buyer shows them. The buyer
      // can see their own code, so letting the buyer submit it would let
      // them mark an order collected without ever visiting the seller.
      if (String(userId) !== String(order.seller_id)) {
        return res.status(403).json({ error: 'The seller confirms pickup by entering your code.' });
      }
      if (order.fulfillment_status !== 'ready_for_pickup') {
        return res.status(400).json({ error: 'Mark the order ready for pickup first' });
      }
      const entered = String(pickup_code || '').trim().toUpperCase();
      if (!entered || entered !== String(order.pickup_code || '').toUpperCase()) {
        return res.status(400).json({ error: 'Incorrect pickup code' });
      }
    } else {
      // Delivery confirmation (only buyer should do this)
      if (String(userId) !== String(order.buyer_id)) {
         return res.status(403).json({ error: 'Only the buyer can confirm delivery.' });
      }
      if (order.fulfillment_status !== 'dispatched') {
        return res.status(400).json({ error: 'Order has not been dispatched yet' });
      }
    }

    const { rows } = await pool.query(
      `UPDATE transactions
          SET fulfillment_status = 'delivered',
              delivered_at = now(),
              status = 'completed'
        WHERE txn_id = $1
        RETURNING txn_id, fulfillment_status, delivered_at, status`,
      [req.params.id]
    );

    res.json({ order: rows[0] });
  } catch (err) {
    console.error('buyerConfirm', err);
    res.status(500).json({ error: 'Failed to confirm receipt' });
  }
};
exports.getOrderReview = async (req, res) => {
  const { txnId } = req.params;
  const userId = req.user.user_id;
  try {
    const { rows } = await pool.query(
      'SELECT * FROM reviews WHERE txn_id = $1 AND reviewer_id = $2',
      [txnId, userId]
    );
    res.json({ review: rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'Failed to check review' });
  }
};
exports.createReview = async (req, res) => {
  // Get txn_id from the URL params, not the body
  const { txnId } = req.params; 
  const { comment } = req.body;
  const rating = Number(req.body.rating);
  const reviewer_id = req.user.user_id;

  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: 'Rating must be a whole number from 1 to 5' });
  }

  try {
    // Check the order is delivered and the reviewer is its buyer. The seller
    // being reviewed is taken from the order itself, not from the request,
    // so a buyer cannot attach a review to some other user.
    const check = await pool.query(
      `SELECT t.txn_id, l.seller_id
         FROM transactions t
         JOIN order_items oi ON oi.txn_id = t.txn_id
         JOIN listings l ON l.listing_id = oi.listing_id
        WHERE t.txn_id = $1 AND t.buyer_id = $2 AND t.fulfillment_status = 'delivered'
        LIMIT 1`,
      [txnId, reviewer_id]
    );

    if (check.rows.length === 0) {
      return res.status(403).json({ error: 'You can only review your own delivered orders.' });
    }

    const { rows } = await pool.query(
      `INSERT INTO reviews (txn_id, reviewer_id, reviewee_id, rating, comment)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [txnId, reviewer_id, check.rows[0].seller_id, rating, cleanText(comment, 1000)]
    );
    res.status(201).json({ review: rows[0] });
  } catch (err) {
    if (err.code === '23505') { // Unique violation
      return res.status(409).json({ error: 'You have already reviewed this order.' });
    }
    res.status(500).json({ error: 'Failed to submit review' });
  }
};
exports.getSellerRating = async (req, res) => {
  const { sellerId } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*) as count, AVG(rating) as average 
       FROM reviews WHERE reviewee_id = $1`,
      [sellerId]
    );
    res.json({ 
      count: parseInt(rows[0].count), 
      average: rows[0].average ? parseFloat(rows[0].average).toFixed(1) : null 
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch rating' });
  }
};