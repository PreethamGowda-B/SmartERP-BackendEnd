'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  listCoupons,
  createCoupon,
  toggleCoupon,
  deleteCoupon,
  validateCouponForPlan,
  incrementCouponUsage,
} = require('../services/couponService');
const { getPricePaise } = require('../services/subscriptionCatalog');

function createMockDb(initialCoupons = []) {
  let storedCoupons = JSON.parse(JSON.stringify(initialCoupons));

  async function runQuery(sql, params) {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT value FROM system_settings WHERE key = $1')) {
      return { rows: storedCoupons.length || storedCoupons ? [{ value: storedCoupons }] : [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO system_settings')) {
      storedCoupons = JSON.parse(params[1]);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  return {
    query: runQuery,
    async connect() {
      return {
        query: runQuery,
        release() {},
      };
    },
  };
}

test('couponService creates, validates percent and fixed discounts, respects min Rs 1 floor, toggles, increments usage, and deletes', async () => {
  const db = createMockDb([]);

  const pct = await createCoupon({
    code: 'WELCOME20',
    discountType: 'percent',
    discountValue: 20,
    applicablePlanId: 2,
    maxUses: 2,
    description: '20% off Professional',
  }, db);

  assert.equal(pct.code, 'WELCOME20');
  assert.equal(pct.isActive, true);
  assert.equal((await listCoupons(db)).length, 1);

  const proMonthlyPaise = getPricePaise(2, 'monthly');
  const validated = await validateCouponForPlan({ code: 'welcome20', planId: 2, billingCycle: 'monthly' }, db);
  assert.equal(validated.valid, true);
  assert.equal(validated.originalPaise, proMonthlyPaise);
  assert.equal(validated.discountPaise, Math.round(proMonthlyPaise * 0.2));
  assert.equal(validated.finalPaise, proMonthlyPaise - validated.discountPaise);

  // Plan restriction rejected for plan 3
  await assert.rejects(
    () => validateCouponForPlan({ code: 'WELCOME20', planId: 3, billingCycle: 'monthly' }, db),
    (err) => err.status === 400 && /Professional/i.test(err.message)
  );

  // Fixed coupon huge discount floors at 100 paise (Rs 1)
  await createCoupon({
    code: 'SUPEROFF',
    discountType: 'fixed',
    discountValue: 99999,
  }, db);
  const superCheck = await validateCouponForPlan({ code: 'SUPEROFF', planId: 2, billingCycle: 'monthly' }, db);
  assert.equal(superCheck.finalPaise, 100);
  assert.equal(superCheck.finalAmount, 1);

  // Increment usage up to maxUses = 2, then reject 3rd
  const client = await db.connect();
  await incrementCouponUsage(client, 'WELCOME20');
  await incrementCouponUsage(client, 'WELCOME20');
  await assert.rejects(
    () => validateCouponForPlan({ code: 'WELCOME20', planId: 2, billingCycle: 'monthly' }, db),
    (err) => err.status === 400 && /redemption limit/i.test(err.message)
  );

  // Toggle inactive rejects
  await toggleCoupon('SUPEROFF', false, db);
  await assert.rejects(
    () => validateCouponForPlan({ code: 'SUPEROFF', planId: 3, billingCycle: 'yearly' }, db),
    (err) => err.status === 400 && /inactive/i.test(err.message)
  );

  // Delete removes coupon
  const del = await deleteCoupon('SUPEROFF', db);
  assert.equal(del.deleted, true);
  assert.equal((await listCoupons(db)).length, 1);
});

test('couponService rejects expired coupons', async () => {
  const db = createMockDb([
    {
      code: 'OLD10',
      discountType: 'percent',
      discountValue: 10,
      applicablePlanId: null,
      maxUses: null,
      usedCount: 0,
      expiresAt: '2020-01-01T00:00:00.000Z',
      isActive: true,
    },
  ]);

  await assert.rejects(
    () => validateCouponForPlan({ code: 'OLD10', planId: 2, billingCycle: 'monthly' }, db),
    (err) => err.status === 400 && /expired/i.test(err.message)
  );
});
