'use strict';

const crypto = require('crypto');
const { pool: defaultPool } = require('../db');
const { storage } = require('../middleware/als');
const { getPlan, getPricePaise } = require('./subscriptionCatalog');

const COUPONS_KEY = 'subscription_coupons';
const VALID_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function normalizeCode(raw) {
  return String(raw || '').trim().toUpperCase();
}

function generateCouponCode(prefix = 'SMR') {
  const randomPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${randomPart}`;
}

function parseCouponsRow(row) {
  const val = row?.value;
  return Array.isArray(val) ? val : [];
}

async function listCoupons(db = defaultPool) {
  return storage.run({ isWebRequest: false, bypassRls: true, role: 'super_admin' }, async () => {
    const res = await db.query(
      'SELECT value FROM system_settings WHERE key = $1 LIMIT 1',
      [COUPONS_KEY]
    );
    return parseCouponsRow(res.rows[0]);
  });
}

async function saveCouponsInClient(client, coupons) {
  await client.query(
    `INSERT INTO system_settings (key, value, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [COUPONS_KEY, JSON.stringify(coupons)]
  );
}

async function createCoupon({
  code,
  discountType = 'percent',
  discountValue,
  applicablePlanId = null,
  maxUses = null,
  expiresAt = null,
  description = '',
  createdBy = null,
}, db = defaultPool) {
  const finalCode = code ? normalizeCode(code) : generateCouponCode();
  if (!VALID_CODE_RE.test(finalCode)) {
    throw httpError(400, 'Coupon code must be 3-32 characters (letters, numbers, hyphens, underscores).');
  }

  const normalizedType = String(discountType || '').toLowerCase();
  if (!['percent', 'fixed'].includes(normalizedType)) {
    throw httpError(400, 'discountType must be "percent" or "fixed".');
  }

  const numericValue = Number(discountValue);
  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    throw httpError(400, 'discountValue must be a positive number.');
  }
  if (normalizedType === 'percent' && numericValue > 99) {
    throw httpError(400, 'Percentage discount cannot exceed 99%.');
  }
  if (normalizedType === 'fixed' && numericValue > 100000) {
    throw httpError(400, 'Fixed discount cannot exceed ₹1,00,000.');
  }

  let planFilter = null;
  if (applicablePlanId !== null && applicablePlanId !== '' && applicablePlanId !== undefined) {
    const parsedPlan = Number.parseInt(applicablePlanId, 10);
    if (![2, 3].includes(parsedPlan)) {
      throw httpError(400, 'applicablePlanId must be 2 (Professional), 3 (Enterprise), or empty for all paid plans.');
    }
    planFilter = parsedPlan;
  }

  let parsedMaxUses = null;
  if (maxUses !== null && maxUses !== '' && maxUses !== undefined) {
    const n = Number.parseInt(maxUses, 10);
    if (!Number.isInteger(n) || n <= 0) {
      throw httpError(400, 'maxUses must be a positive whole number.');
    }
    parsedMaxUses = n;
  }

  let parsedExpiry = null;
  if (expiresAt) {
    const d = new Date(expiresAt);
    if (Number.isNaN(d.getTime())) {
      throw httpError(400, 'expiresAt must be a valid date.');
    }
    parsedExpiry = d.toISOString();
  }

  return storage.run({ isWebRequest: false, bypassRls: true, role: 'super_admin' }, async () => {
    const client = await db.connect();
    let txOpen = false;
    try {
      await client.query('BEGIN');
      txOpen = true;
      const existing = await client.query(
        'SELECT value FROM system_settings WHERE key = $1 FOR UPDATE',
        [COUPONS_KEY]
      );
      const coupons = parseCouponsRow(existing.rows[0]);
      if (coupons.some((c) => normalizeCode(c.code) === finalCode)) {
        await client.query('ROLLBACK');
        txOpen = false;
        throw httpError(409, `Coupon code "${finalCode}" already exists.`);
      }

      const newCoupon = {
        code: finalCode,
        discountType: normalizedType,
        discountValue: Math.round(numericValue * 100) / 100,
        applicablePlanId: planFilter,
        maxUses: parsedMaxUses,
        usedCount: 0,
        expiresAt: parsedExpiry,
        isActive: true,
        description: String(description || '').trim().slice(0, 200),
        createdBy: createdBy ? String(createdBy) : null,
        createdAt: new Date().toISOString(),
      };

      const nextCoupons = [newCoupon, ...coupons];
      await saveCouponsInClient(client, nextCoupons);
      await client.query('COMMIT');
      txOpen = false;
      return newCoupon;
    } catch (err) {
      if (txOpen) await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}

async function toggleCoupon(code, isActive, db = defaultPool) {
  const target = normalizeCode(code);
  return storage.run({ isWebRequest: false, bypassRls: true, role: 'super_admin' }, async () => {
    const client = await db.connect();
    let txOpen = false;
    try {
      await client.query('BEGIN');
      txOpen = true;
      const res = await client.query('SELECT value FROM system_settings WHERE key = $1 FOR UPDATE', [COUPONS_KEY]);
      const coupons = parseCouponsRow(res.rows[0]);
      const idx = coupons.findIndex((c) => normalizeCode(c.code) === target);
      if (idx === -1) {
        await client.query('ROLLBACK');
        txOpen = false;
        throw httpError(404, 'Coupon not found.');
      }
      coupons[idx] = { ...coupons[idx], isActive: Boolean(isActive), updatedAt: new Date().toISOString() };
      await saveCouponsInClient(client, coupons);
      await client.query('COMMIT');
      txOpen = false;
      return coupons[idx];
    } catch (err) {
      if (txOpen) await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}

async function deleteCoupon(code, db = defaultPool) {
  const target = normalizeCode(code);
  return storage.run({ isWebRequest: false, bypassRls: true, role: 'super_admin' }, async () => {
    const client = await db.connect();
    let txOpen = false;
    try {
      await client.query('BEGIN');
      txOpen = true;
      const res = await client.query('SELECT value FROM system_settings WHERE key = $1 FOR UPDATE', [COUPONS_KEY]);
      const coupons = parseCouponsRow(res.rows[0]);
      const next = coupons.filter((c) => normalizeCode(c.code) !== target);
      if (next.length === coupons.length) {
        await client.query('ROLLBACK');
        txOpen = false;
        throw httpError(404, 'Coupon not found.');
      }
      await saveCouponsInClient(client, next);
      await client.query('COMMIT');
      txOpen = false;
      return { deleted: true, code: target };
    } catch (err) {
      if (txOpen) await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}

async function validateCouponForPlan({ code, planId, billingCycle = 'monthly' }, db = defaultPool) {
  const normalizedCode = normalizeCode(code);
  if (!normalizedCode) throw httpError(400, 'Please enter a coupon code.');

  const numericPlanId = Number.parseInt(planId, 10);
  const catalogPlan = getPlan(numericPlanId);
  if (![2, 3].includes(numericPlanId) || !catalogPlan || !['monthly', 'yearly'].includes(billingCycle)) {
    throw httpError(400, 'Invalid paid plan or billing cycle selected.');
  }

  const originalPaise = getPricePaise(numericPlanId, billingCycle);
  if (!originalPaise || originalPaise <= 0) {
    throw httpError(400, 'Plan price unavailable.');
  }

  const coupons = await listCoupons(db);
  const coupon = coupons.find((c) => normalizeCode(c.code) === normalizedCode);
  if (!coupon) throw httpError(404, 'Invalid coupon code.');
  if (coupon.isActive === false) throw httpError(400, 'This coupon code is inactive.');
  if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() <= Date.now()) {
    throw httpError(400, 'This coupon code has expired.');
  }
  if (coupon.maxUses != null && Number(coupon.usedCount || 0) >= Number(coupon.maxUses)) {
    throw httpError(400, 'This coupon code has reached its redemption limit.');
  }
  if (coupon.applicablePlanId != null && Number(coupon.applicablePlanId) !== numericPlanId) {
    const requiredPlan = getPlan(Number(coupon.applicablePlanId))?.name || `Plan ${coupon.applicablePlanId}`;
    throw httpError(400, `This coupon applies only to the ${requiredPlan} plan.`);
  }

  let rawDiscountPaise = 0;
  if (coupon.discountType === 'percent') {
    rawDiscountPaise = Math.round(originalPaise * (Number(coupon.discountValue) / 100));
  } else {
    rawDiscountPaise = Math.round(Number(coupon.discountValue) * 100);
  }

  // Razorpay requires at least ₹1 (100 paise) for paid checkout
  const finalPaise = Math.max(100, originalPaise - rawDiscountPaise);
  const discountPaise = Math.max(0, originalPaise - finalPaise);

  return {
    valid: true,
    code: coupon.code,
    discountType: coupon.discountType,
    discountValue: coupon.discountValue,
    description: coupon.description || '',
    planId: numericPlanId,
    billingCycle,
    originalPaise,
    discountPaise,
    finalPaise,
    originalAmount: originalPaise / 100,
    discountAmount: discountPaise / 100,
    finalAmount: finalPaise / 100,
  };
}

async function incrementCouponUsage(client, code) {
  const normalizedCode = normalizeCode(code);
  if (!normalizedCode) return;
  const res = await client.query('SELECT value FROM system_settings WHERE key = $1 FOR UPDATE', [COUPONS_KEY]);
  const coupons = parseCouponsRow(res.rows[0]);
  const idx = coupons.findIndex((c) => normalizeCode(c.code) === normalizedCode);
  if (idx === -1) return;
  coupons[idx] = {
    ...coupons[idx],
    usedCount: Number(coupons[idx].usedCount || 0) + 1,
    lastUsedAt: new Date().toISOString(),
  };
  await saveCouponsInClient(client, coupons);
}

module.exports = {
  listCoupons,
  createCoupon,
  toggleCoupon,
  deleteCoupon,
  validateCouponForPlan,
  incrementCouponUsage,
};
