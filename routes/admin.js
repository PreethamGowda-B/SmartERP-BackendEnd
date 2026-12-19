const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { authenticateSuperAdmin } = require('../middleware/adminMiddleware');
const { getPlan } = require('../services/subscriptionCatalog');
const { redisClient } = require('../utils/redis');
const { reactivateStaffAccount } = require('../services/accountReactivation');

function requireAccountType(req, res, allowedTypes) {
  const accountType = req.query?.account_type || req.body?.account_type;
  if (!allowedTypes.includes(accountType)) {
    res.status(400).json({
      code: 'ACCOUNT_TYPE_REQUIRED',
      message: `account_type must be one of: ${allowedTypes.join(', ')}.`,
    });
    return null;
  }
  return accountType;
}

// All routes in this file require both a valid token AND super_admin privileges
router.use(authenticateToken);
router.use(authenticateSuperAdmin);

router.get('/access', (req, res) => {
  res.json({ authorized: true, role: req.user?.role || null });
});

// ─── GET /api/admin/dashboard ────────────────────────────────────────────────
// Aggregate platform-wide statistics for the Overview page
router.get('/dashboard', async (req, res) => {
  try {
    // 1. Basic Stats + MoM Growth
    const statsQuery = pool.query(`
      WITH monthly_stats AS (
        SELECT
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days') as new_companies_30d,
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '60 days' AND created_at <= NOW() - INTERVAL '30 days') as new_companies_prev_30d,
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days') as new_users_30d,
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '60 days' AND created_at <= NOW() - INTERVAL '30 days') as new_users_prev_30d
        FROM companies
      ),
      user_stats AS (
        SELECT
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days') as new_users_30d,
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '60 days' AND created_at <= NOW() - INTERVAL '30 days') as new_users_prev_30d
        FROM users
      )
      SELECT 
        (SELECT COUNT(*) FROM companies) as total_companies,
        (SELECT COUNT(*) FROM users) as total_users,
        (SELECT COUNT(*) FROM companies WHERE plan_id > 1 AND (subscription_expires_at > NOW() OR subscription_expires_at IS NULL)) as active_subs,
        (SELECT COUNT(*) FROM companies WHERE is_on_trial = TRUE) as trial_users,
        (SELECT COUNT(*) FROM activities WHERE created_at > NOW() - INTERVAL '24 hours') as activity_24h,
        (SELECT COUNT(DISTINCT user_id) FROM activities WHERE created_at > NOW() - INTERVAL '30 days') as active_users_30d,
        m.new_companies_30d,
        m.new_companies_prev_30d,
        u.new_users_30d,
        u.new_users_prev_30d
      FROM monthly_stats m, user_stats u
    `);
    
    // 2. Company Growth (Last 30 days)
    const growthQuery = pool.query(`
      SELECT 
        DATE(created_at) as date,
        COUNT(*) as count
      FROM companies
      WHERE created_at > NOW() - INTERVAL '30 days'
      GROUP BY DATE(created_at)
      ORDER BY DATE(created_at) ASC
    `);

    // 3. User Growth (Last 30 days)
    const userGrowthQuery = pool.query(`
      SELECT 
        DATE(created_at) as date,
        COUNT(*) as count
      FROM users
      WHERE created_at > NOW() - INTERVAL '30 days'
      GROUP BY DATE(created_at)
      ORDER BY DATE(created_at) ASC
    `);

    // 4. Subscription Distribution
    const distQuery = pool.query(`
      SELECT 
        p.id as plan_id,
        COUNT(c.id) as value
      FROM companies c
      LEFT JOIN plans p ON c.plan_id = p.id
      GROUP BY p.id
    `);

    // 5. Recent System Pulse (10 latest activities)
    const pulseQuery = pool.query(`
      SELECT 
        a.*, 
        u.name as user_name,
        c.company_name
      FROM activities a
      LEFT JOIN users u ON a.user_id = u.id
      LEFT JOIN companies c ON a.company_id = c.id
      ORDER BY a.created_at DESC
      LIMIT 10
    `);

    const [stats, growth, userGrowth, dist, pulse] = await Promise.all([
      statsQuery, growthQuery, userGrowthQuery, distQuery, pulseQuery
    ]);

    const s = stats.rows[0];
    
    // Calculate percentage growth safely
    const calcGrowth = (current, prev) => {
      if (prev === 0) return current > 0 ? 100 : 0;
      return Math.round(((current - prev) / prev) * 100);
    };

    res.json({
      stats: {
        totalCompanies: parseInt(s.total_companies),
        totalUsers: parseInt(s.total_users),
        activeSubscriptions: parseInt(s.active_subs),
        trialUsers: parseInt(s.trial_users),
        recentActivity24h: parseInt(s.activity_24h),
        activeUsers30d: parseInt(s.active_users_30d),
        companyGrowthMoM: calcGrowth(parseInt(s.new_companies_30d), parseInt(s.new_companies_prev_30d)),
        userGrowthMoM: calcGrowth(parseInt(s.new_users_30d), parseInt(s.new_users_prev_30d))
      },
      charts: {
        companyGrowth: growth.rows.map(r => ({ date: r.date.toISOString().split('T')[0], count: parseInt(r.count) })),
        userGrowth: userGrowth.rows.map(r => ({ date: r.date.toISOString().split('T')[0], count: parseInt(r.count) })),
        subscriptionDistribution: dist.rows.map(r => ({
          name: getPlan(r.plan_id)?.name || (r.plan_id == null ? 'Unmapped plan (missing)' : `Unmapped plan (${r.plan_id})`),
          value: parseInt(r.value)
        }))
      },
      pulse: pulse.rows,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('❌ Superadmin Dashboard Error:', err);
    res.status(500).json({ message: 'Server error fetching platform statistics' });
  }
});

// ─── GET /api/admin/companies ──────────────────────────────────────────────
// List all companies with owner info, subscription status, and grouped HR/Employee/Customer accounts
router.get('/companies', async (req, res) => {
  try {
    const [companiesRes, staffRes, customersRes] = await Promise.all([
      pool.query(`
        SELECT 
          c.*, 
          u.name as owner_name, 
          u.email as owner_email,
          p.name as plan_name
        FROM companies c
        LEFT JOIN users u ON c.owner_id = u.id
        LEFT JOIN plans p ON c.plan_id = p.id
        WHERE COALESCE(c.status, 'active') != 'deleted'
        ORDER BY c.created_at DESC
      `),
      pool.query(`
        SELECT id, company_id, name, email, phone, role, position, department,
               COALESCE(is_active, TRUE) AS is_active, created_at
        FROM users
        WHERE company_id IS NOT NULL
          AND (is_deleted IS NULL OR is_deleted = FALSE)
          AND role != 'super_admin'
        ORDER BY created_at DESC
      `),
      pool.query(`
        SELECT id, company_id, name, email, phone,
               COALESCE(is_verified, FALSE) AS is_verified, created_at
        FROM customers
        WHERE company_id IS NOT NULL
        ORDER BY created_at DESC
      `).catch(() => ({ rows: [] })),
    ]);

    const staffByCompany = new Map();
    for (const s of staffRes.rows) {
      const key = String(s.company_id);
      if (!staffByCompany.has(key)) staffByCompany.set(key, []);
      staffByCompany.get(key).push(s);
    }

    const customersByCompany = new Map();
    for (const cust of customersRes.rows) {
      const key = String(cust.company_id);
      if (!customersByCompany.has(key)) customersByCompany.set(key, []);
      customersByCompany.get(key).push(cust);
    }

    res.json(companiesRes.rows.map(row => {
      const key = String(row.id);
      const staff = staffByCompany.get(key) || [];
      const customers = customersByCompany.get(key) || [];
      const hrAccounts = staff.filter(u => String(u.role || '').toLowerCase() === 'hr');
      const employees = staff.filter(u => !['owner', 'hr', 'super_admin'].includes(String(u.role || '').toLowerCase()));
      return {
        ...row,
        plan_name: getPlan(row.plan_id)?.name || (row.plan_id == null ? null : `Unmapped plan (${row.plan_id})`),
        hr_accounts: hrAccounts,
        employees,
        customers,
        counts: {
          hr: hrAccounts.length,
          employees: employees.length,
          customers: customers.length,
        },
      };
    }));
  } catch (err) {
    console.error('❌ Error fetching companies:', err);
    res.status(500).json({ message: 'Server error fetching companies' });
  }
});

// ─── PATCH /api/admin/companies/:id/status ──────────────────────────────────
// Suspend or activate a company (Requires status column)
router.patch('/companies/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body; // 'active', 'suspended'

  if (!['active', 'suspended'].includes(status)) {
    return res.status(400).json({ message: 'Status must be active or suspended.' });
  }

  try {
    const result = await pool.query(
      'UPDATE companies SET status = $1 WHERE id = $2 RETURNING *',
      [status, id]
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'Company not found' });
    res.json(result.rows[0]);
  } catch (err) {
    if (err.message.includes('column "status" does not exist')) {
        // Safe fallback if column isn't migrated yet
        return res.status(400).json({ message: 'Status management not yet supported in schema' });
    }
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/users ───────────────────────────────────────────────────
// Platform-wide user list (UNION of Staff users and Customer accounts)
router.get('/users', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, parseInt(req.query.limit) || 50);
    const offset = (page - 1) * limit;

    const [result, countResult] = await Promise.all([
      pool.query(
        `SELECT u.id::text, u.name, u.email, 'staff' AS user_type, u.role, u.company_id, u.created_at, c.company_name,
                u.is_active,
                COALESCE(NULLIF(to_jsonb(u)->>'status', ''), 'active') AS account_status,
                suspension.reason AS last_suspension_reason,
                suspension.created_at::timestamp AS last_suspension_at,
                suspension.source AS last_suspension_source
         FROM users u
         LEFT JOIN companies c ON u.company_id = c.id
         LEFT JOIN LATERAL (
           SELECT sa.details->>'reason' AS reason, sa.created_at,
                  CASE WHEN sa.is_automated THEN 'Automated security policy' ELSE 'Security action approved by Super Admin' END AS source
           FROM security_actions sa
           WHERE sa.action_type = 'USER_SUSPEND'
             AND sa.approval_status = 'executed'
             AND sa.details->>'userId' = u.id::text
             AND sa.details->'executionDetails'->>'suspendedUserId' = u.id::text
           ORDER BY sa.created_at DESC LIMIT 1
         ) suspension ON TRUE
         UNION ALL
         SELECT cust.id::text, cust.name, cust.email, 'customer' AS user_type, 'customer' AS role, cust.company_id, cust.created_at, c.company_name,
                NULL::boolean AS is_active, NULL::text AS account_status,
                NULL::text AS last_suspension_reason, NULL::timestamp AS last_suspension_at, NULL::text AS last_suspension_source
         FROM customers cust
         LEFT JOIN companies c ON cust.company_id = c.id
         ORDER BY created_at DESC
         LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      pool.query(`SELECT ((SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM customers))::int as total`)
    ]);

    res.json({
      users: result.rows,
      pagination: {
        page,
        limit,
        total: parseInt(countResult.rows[0].total),
        pages: Math.ceil(countResult.rows[0].total / limit)
      }
    });
  } catch (err) {
    console.error('❌ Error fetching platform users:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── PATCH /api/admin/subscriptions/:companyId ──────────────────────────────
// Manually override a company's plan
router.patch('/subscriptions/:companyId', async (req, res) => {
  const { companyId } = req.params;
  const { plan_id, expires_at } = req.body;
  const planId = Number(plan_id);
  const plan = getPlan(planId);
  const expiresAt = expires_at == null || expires_at === '' ? null : new Date(expires_at);

  if (!plan || ![1, 2, 3].includes(planId)) return res.status(400).json({ message: 'Invalid subscription plan.' });
  if (planId > 1 && (expires_at == null || expires_at === '')) return res.status(400).json({ message: 'Paid plan overrides require an explicit expiry date.' });
  if (expires_at != null && expires_at !== '' && (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) {
    return res.status(400).json({ message: 'Subscription expiry must be a valid future date or empty.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('sub_upgrade_' || $1))", [String(companyId)]);
    const before = await client.query('SELECT id, plan_id FROM companies WHERE id = $1 FOR UPDATE', [companyId]);
    if (!before.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Company not found.' });
    }
    const result = await client.query(
      `UPDATE companies
       SET plan_id = $1, subscription_expires_at = $2, subscription_status = 'active', is_on_trial = FALSE, updated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [planId, expiresAt, companyId]
    );
    await client.query(
      `INSERT INTO subscription_events (company_id, event_type, old_plan_id, new_plan_id, metadata, created_at)
       VALUES ($1, 'admin_plan_override', $2, $3, $4, NOW())`,
      [companyId, before.rows[0].plan_id, planId, JSON.stringify({ actor_user_id: req.user?.id || null, expires_at: expiresAt?.toISOString() || null })]
    );
    await client.query('COMMIT');
    require('../middleware/planMiddleware').invalidatePlanCache(companyId);
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Admin subscription override] Failed:', err.message);
    res.status(500).json({ message: 'Server error' });
  } finally {
    client.release();
  }
});

// ─── POST /api/admin/announcements ──────────────────────────────────────────
// Broadcast message to all company owners
router.post('/announcements', async (req, res) => {
  const { title, message, priority = 'medium', idempotency_key: idempotencyKey } = req.body || {};
  if (typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ message: 'Announcement message is required' });
  }
  if (!['low', 'medium', 'high'].includes(priority)) {
    return res.status(400).json({ message: 'Priority must be low, medium, or high.' });
  }
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
    return res.status(400).json({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'A valid idempotency_key is required.' });
  }

  const noteTitle = typeof title === 'string' && title.trim() ? title.trim() : 'System Announcement';
  const noteMessage = message.trim();
  const fingerprint = crypto.createHash('sha256')
    .update(JSON.stringify({ title: noteTitle, message: noteMessage, priority }))
    .digest('hex');
  const keyPrefix = `superadmin-broadcast:${idempotencyKey}:`;
  let client;
  let transactionStarted = false;

  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [keyPrefix]);

    const previous = await client.query(
      `SELECT data->>'request_fingerprint' AS fingerprint
       FROM notifications
       WHERE left(idempotency_key, length($1)) = $1`,
      [keyPrefix]
    );
    if (previous.rows.length > 0) {
      if (previous.rows.some((row) => row.fingerprint !== fingerprint)) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({ code: 'IDEMPOTENCY_PAYLOAD_MISMATCH', message: 'This broadcast key was already used with different content.' });
      }
      await client.query('COMMIT');
      transactionStarted = false;
      return res.json({
        message: `Broadcast already recorded for ${previous.rows.length} active company owners`,
        sent: previous.rows.length,
        replayed: true,
      });
    }

    const owners = await client.query(
      "SELECT id, company_id FROM users WHERE role = 'owner' AND COALESCE(is_active, TRUE) = TRUE AND company_id IS NOT NULL"
    );
    if (owners.rows.length === 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.json({ message: 'No active company owners found to notify', sent: 0 });
    }

    const announcement = await client.query(
      `INSERT INTO announcements (title, content, priority, created_by)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [noteTitle, noteMessage, priority, req.user?.id || req.user?.userId || owners.rows[0].id]
    );

    for (const owner of owners.rows) {
      await client.query(
        `INSERT INTO notifications
           (user_id, company_id, type, title, message, priority, read, data, idempotency_key)
         VALUES ($1, $2, 'system_broadcast', $3, $4, $5, FALSE, $6::jsonb, $7)
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
        [owner.id, owner.company_id, noteTitle, noteMessage,
          JSON.stringify({ announcement_id: announcement.rows[0]?.id, request_fingerprint: fingerprint }),
          `${keyPrefix}${owner.id}`]
      );
    }

    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ message: `Broadcast sent to ${owners.rows.length} active company owners`, sent: owners.rows.length });
  } catch (err) {
    if (transactionStarted) await client.query('ROLLBACK').catch(() => {});
    console.error('❌ Announcement broadcast failed:', err.message);
    if (['42703', '42P01', '42P10'].includes(err.code)) {
      return res.status(503).json({ code: 'ANNOUNCEMENT_SCHEMA_NOT_READY', message: 'Broadcast schema or idempotency support is unavailable; no broadcast was committed.' });
    }
    return res.status(500).json({ message: 'Broadcast was not committed. Retry with the same idempotency key.' });
  } finally {
    client?.release();
  }
});

// ─── GET /api/admin/companies/:id ────────────────────────────────────────────
// Get full detail for a specific company (for drilldown view)
router.get('/companies/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const [companyRes, usersRes, customersRes, planRes] = await Promise.all([
      pool.query(`
        SELECT c.*, u.name as owner_name, u.email as owner_email, u.phone as owner_phone,
               p.name as plan_name
        FROM companies c
        LEFT JOIN users u ON c.owner_id = u.id
        LEFT JOIN plans p ON c.plan_id = p.id
        WHERE c.id = $1
      `, [id]),
      pool.query(`
        SELECT id, name, email, phone, role, position, department, COALESCE(is_active, TRUE) AS is_active, created_at
        FROM users
        WHERE company_id::text = $1::text
          AND (is_deleted IS NULL OR is_deleted = FALSE)
        ORDER BY created_at DESC
      `, [String(id)]),
      pool.query(`
        SELECT id, name, email, phone, COALESCE(is_verified, FALSE) AS is_verified, created_at
        FROM customers
        WHERE company_id::text = $1::text
        ORDER BY created_at DESC
      `, [String(id)]).catch(() => ({ rows: [] })),
      pool.query(`SELECT * FROM plans ORDER BY id`)
    ]);

    if (companyRes.rows.length === 0) return res.status(404).json({ message: 'Company not found' });

    const company = companyRes.rows[0];
    company.plan_name = getPlan(company.plan_id)?.name || (company.plan_id == null ? null : `Unmapped plan (${company.plan_id})`);
    const plans = planRes.rows.map(plan => ({
      ...plan,
      name: getPlan(plan.id)?.name || `Unmapped plan (${plan.id})`
    }));

    res.json({
      company,
      users: usersRes.rows,
      customers: customersRes.rows,
      plans
    });
  } catch (err) {
    console.error('❌ Company detail error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/revenue ──────────────────────────────────────────────────
// Platform revenue analytics (MRR, ARR, plan breakdown)
router.get('/revenue', async (req, res) => {
  try {
    const [planDist, recentUpgrades, churnData, monthlyRevenue] = await Promise.all([
      // Active subscriptions by plan
      pool.query(`
        SELECT p.id as plan_id, p.name as plan_name, COUNT(c.id) as company_count
        FROM companies c
        JOIN plans p ON c.plan_id = p.id
        WHERE (c.status != 'suspended' OR c.status IS NULL)
          AND c.plan_id > 1 AND COALESCE(c.is_on_trial, FALSE) = FALSE
          AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > NOW())
        GROUP BY p.id, p.name
        ORDER BY p.id
      `),
      // Recent upgrades (last 30 days)
      pool.query(`
        SELECT c.company_name, p.id as plan_id, p.name as plan_name, c.updated_at
        FROM companies c
        JOIN plans p ON c.plan_id = p.id
        JOIN subscription_events se ON se.company_id = c.id AND se.event_type = 'upgrade'
        WHERE c.plan_id > 1 AND se.created_at > NOW() - INTERVAL '30 days'
        ORDER BY se.created_at DESC
        LIMIT 10
      `),
      // Churned (expired subscriptions)
      pool.query(`
        SELECT COUNT(*) as churned
        FROM companies
        WHERE subscription_expires_at < NOW() AND plan_id > 1
      `),
      // Monthly revenue trend (last 6 months by company creation date as proxy)
      pool.query(`
        SELECT 
          TO_CHAR(DATE_TRUNC('month', created_at), 'Mon YYYY') as month,
          COUNT(*) FILTER (WHERE new_plan_id = 2) as professional_count,
          COUNT(*) FILTER (WHERE new_plan_id = 3) as enterprise_count
        FROM subscription_events
        WHERE event_type = 'upgrade' AND metadata ? 'razorpay_payment_id'
          AND created_at > NOW() - INTERVAL '6 months'
        GROUP BY DATE_TRUNC('month', created_at)
        ORDER BY DATE_TRUNC('month', created_at) ASC
      `)
    ]);

    // Calculate MRR
    let mrr = 0;
    const planBreakdown = planDist.rows.map(row => {
      const plan = getPlan(row.plan_id);
      const price = plan?.priceMonthly ?? 0;
      const revenue = price * parseInt(row.company_count);
      mrr += revenue;
      return {
        plan: plan?.name || row.plan_name,
        count: parseInt(row.company_count),
        price,
        revenue
      };
    });

    res.json({
      mrr,
      arr: mrr * 12,
      revenue_basis: 'estimated_active_subscription_value; billing cycle and collected settlement amounts are not fully reconciled',
      collected_revenue: null,
      planBreakdown,
      recentUpgrades: recentUpgrades.rows.map(row => ({
        ...row,
        plan_name: getPlan(row.plan_id)?.name || `Unmapped plan (${row.plan_id})`
      })),
      churned: parseInt(churnData.rows[0]?.churned || 0),
      monthlyTrend: monthlyRevenue.rows.map(r => ({
        month: r.month,
        basicRevenue: parseInt(r.professional_count) * (getPlan(2)?.priceMonthly || 0),
        proRevenue: parseInt(r.enterprise_count) * (getPlan(3)?.priceMonthly || 0),
        professionalRevenue: parseInt(r.professional_count) * (getPlan(2)?.priceMonthly || 0),
        enterpriseRevenue: parseInt(r.enterprise_count) * (getPlan(3)?.priceMonthly || 0),
        total: parseInt(r.professional_count) * (getPlan(2)?.priceMonthly || 0) + parseInt(r.enterprise_count) * (getPlan(3)?.priceMonthly || 0),
        basis: 'purchase-event count multiplied by current monthly list price; not a settlement ledger'
      }))
    });
  } catch (err) {
    console.error('❌ Revenue analytics error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/health ───────────────────────────────────────────────────
// Detailed platform health & system integration diagnostics
router.get('/health', async (req, res) => {
  try {
    const start = Date.now();
    
    // 1. Database Health Check
    const dbCheck = await pool.query('SELECT NOW() as db_time').then(r => ({ ok: true, time: r.rows[0].db_time })).catch(e => ({ ok: false, error: e.message }));
    const dbLatencyMs = Date.now() - start;

    // 2. Auxiliary Metrics
    const [activeCompanies, activeUsers, recentErrors, suspendedCount] = await Promise.all([
      pool.query("SELECT COUNT(*) as count FROM companies WHERE status != 'suspended' OR status IS NULL"),
      pool.query("SELECT COUNT(DISTINCT user_id) as count FROM activities WHERE created_at > NOW() - INTERVAL '24 hours'"),
      pool.query("SELECT COUNT(*) as count FROM feedback WHERE created_at > NOW() - INTERVAL '24 hours' AND type = 'bug'"),
      pool.query("SELECT COUNT(*) as count FROM companies WHERE status = 'suspended'")
    ]);

    // 3. Integration Diagnostic Checks
    const integrations = {
      database: {
        status: dbCheck.ok ? 'operational' : 'degraded',
        latencyMs: dbLatencyMs,
        dbTime: dbCheck.time || null
      },
      redis: {
        status: process.env.REDIS_URL ? 'configured' : 'fallback_memory',
        description: process.env.REDIS_URL ? 'Redis cluster connected' : 'In-memory rate limiter & session store fallback'
      },
      cloudinary: {
        status: (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY) ? 'configured' : 'not_configured',
        cloudName: process.env.CLOUDINARY_CLOUD_NAME || null
      },
      firebase: {
        status: (process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_CONFIG) ? 'configured' : 'not_configured',
        fcm: 'Push notification engine ready'
      },
      razorpay: {
        status: (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) ? 'configured' : 'not_configured',
        mode: process.env.RAZORPAY_KEY_ID?.startsWith('rzp_live') ? 'live' : 'test'
      },
      email_service: {
        status: process.env.RESEND_API_KEY ? 'configured' : 'smtp_fallback',
        provider: process.env.RESEND_API_KEY ? 'Resend API' : 'SMTP Transport'
      },
      storage: {
        status: 'operational',
        provider: process.env.CLOUDINARY_CLOUD_NAME ? 'Cloudinary + Local' : 'Local Disk'
      },
      workers: {
        status: 'operational',
        poller: 'Active background task runner'
      }
    };

    const overallStatus = dbCheck.ok ? 'operational' : 'degraded';

    res.json({
      status: overallStatus,
      dbLatencyMs,
      dbTime: dbCheck.time,
      activeCompanies: parseInt(activeCompanies.rows[0].count),
      activeUsersLast24h: parseInt(activeUsers.rows[0].count),
      bugReportsLast24h: parseInt(recentErrors.rows[0].count),
      suspendedCompanies: parseInt(suspendedCount.rows[0].count),
      integrations,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({
      status: 'degraded',
      error: err.message,
      timestamp: new Date().toISOString()
    });
  }
});

// ─── GET /api/admin/users (extended with search) ─────────────────────────────
// Enhanced platform-wide user list with search and role filter

// ─── GET /api/admin/users/search ─────────────────────────────────────────────
router.get('/users/search', async (req, res) => {
  try {
    const { q, role, company } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, parseInt(req.query.limit) || 50);
    const offset = (page - 1) * limit;

    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIdx = 1;

    if (q) {
      whereClause += ` AND (u.name ILIKE $${paramIdx} OR u.email ILIKE $${paramIdx})`;
      params.push(`%${q}%`);
      paramIdx++;
    }
    if (role && role !== 'all') {
      whereClause += ` AND u.role = $${paramIdx}`;
      params.push(role);
      paramIdx++;
    }
    if (company) {
      whereClause += ` AND c.company_name ILIKE $${paramIdx}`;
      params.push(`%${company}%`);
      paramIdx++;
    }

    const [result, countResult] = await Promise.all([
      pool.query(
        `SELECT u.id, u.name, u.email, u.role, u.created_at, c.company_name, c.id as company_id
         FROM users u
         LEFT JOIN companies c ON u.company_id = c.id
         ${whereClause}
         ORDER BY u.created_at DESC
         LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`,
        [...params, limit, offset]
      ),
      pool.query(
        `SELECT COUNT(*) as total FROM users u LEFT JOIN companies c ON u.company_id = c.id ${whereClause}`,
        params
      )
    ]);

    res.json({
      users: result.rows,
      pagination: {
        page,
        limit,
        total: parseInt(countResult.rows[0].total),
        pages: Math.ceil(countResult.rows[0].total / limit)
      }
    });
  } catch (err) {
    console.error('❌ User search error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/audit-trail ──────────────────────────────────────────────
// Platform-wide admin action audit trail
router.get('/audit-trail', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, parseInt(req.query.limit) || 30);
    const offset = (page - 1) * limit;

    const result = await pool.query(`
      SELECT 
        a.id, a.action, a.created_at,
        u.name as user_name, u.email, u.role,
        c.company_name
      FROM activities a
      LEFT JOIN users u ON a.user_id = u.id
      LEFT JOIN companies c ON a.company_id = c.id
      ORDER BY a.created_at DESC
      LIMIT $1 OFFSET $2
    `, [limit, offset]);

    const countResult = await pool.query('SELECT COUNT(*) as total FROM activities');

    res.json({
      activities: result.rows,
      pagination: {
        page, limit,
        total: parseInt(countResult.rows[0].total),
        pages: Math.ceil(countResult.rows[0].total / limit)
      }
    });
  } catch (err) {
    console.error('❌ Audit trail error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── PATCH /api/admin/companies/:id/plan ─────────────────────────────────────
// Quick plan override (alternative to /subscriptions/:companyId, takes company.id not companyId)
router.patch('/companies/:id/plan', async (req, res) => {
  const { id } = req.params;
  const { plan_id, expires_at, note } = req.body;
  const planId = Number(plan_id);
  const plan = getPlan(planId);
  const expiresAt = expires_at == null || expires_at === '' ? null : new Date(expires_at);
  if (!plan || ![1, 2, 3].includes(planId)) return res.status(400).json({ message: 'Invalid subscription plan.' });
  if (planId > 1 && !expiresAt) return res.status(400).json({ message: 'Paid plan overrides require an explicit expiry date.' });
  if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) {
    return res.status(400).json({ message: 'Subscription expiry must be a valid future date or empty.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('sub_upgrade_' || $1))", [String(id)]);
    const before = await client.query('SELECT id, plan_id FROM companies WHERE id = $1 FOR UPDATE', [id]);
    if (!before.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Company not found.' });
    }
    const result = await client.query(
      `UPDATE companies 
       SET plan_id = $1, subscription_expires_at = $2, is_on_trial = FALSE,
           subscription_status = 'active', updated_at = NOW()
       WHERE id = $3 RETURNING id, company_name, plan_id`,
      [planId, expiresAt, id]
    );
    await client.query(
      `INSERT INTO subscription_events (company_id, event_type, old_plan_id, new_plan_id, metadata, created_at)
       VALUES ($1, 'admin_plan_override', $2, $3, $4, NOW())`,
      [id, before.rows[0].plan_id, planId, JSON.stringify({ actor_user_id: req.user?.id || null, note: note || null, expires_at: expiresAt?.toISOString() || null })]
    );
    await client.query('COMMIT');
    require('../middleware/planMiddleware').invalidatePlanCache(id);
    console.log(`🛡️ SuperAdmin plan override: company ${id} → plan ${planId}${note ? ` (${note})` : ''}`);
    res.json({ ok: true, company: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('❌ Plan override error:', err);
    res.status(500).json({ message: 'Server error' });
  } finally {
    client.release();
  }
});

// ─── PATCH /api/admin/companies/:id ──────────────────────────────────────────
// Edit company details (name, address, contact_email, phone)
router.patch('/companies/:id', async (req, res) => {
  const { id } = req.params;
  const { company_name, address, contact_email, phone } = req.body;

  const updates = [];
  const values = [];
  let idx = 1;

  if (company_name) { updates.push(`company_name = $${idx++}`); values.push(company_name.trim()); }
  if (address !== undefined) { updates.push(`address = $${idx++}`); values.push(address); }
  if (contact_email !== undefined) { updates.push(`contact_email = $${idx++}`); values.push(contact_email); }
  if (phone !== undefined) { updates.push(`phone = $${idx++}`); values.push(phone); }

  if (updates.length === 0) return res.status(400).json({ message: 'No fields provided to update' });

  updates.push(`updated_at = NOW()`);
  values.push(id);

  try {
    const result = await pool.query(
      `UPDATE companies SET ${updates.join(', ')} WHERE id = $${idx} RETURNING id, company_name, address, contact_email, updated_at`,
      values
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'Company not found' });
    res.json({ ok: true, company: result.rows[0] });
  } catch (err) {
    console.error('❌ Company edit error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── DELETE /api/admin/companies/:id ─────────────────────────────────────────
// Deactivate a company and anonymize all associated staff accounts (retains statutory records)
router.delete('/companies/:id', async (req, res) => {
  const { id } = req.params;
  if (!id || !/^\d+$/.test(String(id))) {
    return res.status(400).json({ message: 'Valid numeric company id is required.' });
  }

  let client;
  let transactionOpen = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionOpen = true;

    const compRes = await client.query(
      'SELECT id, company_id, company_name, status FROM companies WHERE id = $1 FOR UPDATE',
      [Number(id)]
    );
    if (!compRes.rows.length) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(404).json({ message: 'Company not found.' });
    }
    const company = compRes.rows[0];
    if (company.status === 'deleted') {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(409).json({ message: 'Company is already deleted.' });
    }

    await client.query(
      `DELETE FROM refresh_tokens
        WHERE user_id IN (SELECT id FROM users WHERE company_id::text = $1::text)`,
      [String(company.id)]
    ).catch(() => {});

    const userUpdate = await client.query(
      `UPDATE users
          SET name = 'Former User [Deleted]',
              email = 'deleted_user_' || id::text || '@anonymized.invalid',
              phone = NULL,
              password_hash = NULL,
              google_id = NULL,
              is_active = FALSE,
              is_deleted = TRUE,
              deleted_at = NOW(),
              deletion_reason = 'Company deleted by Super Admin'
        WHERE company_id::text = $1::text
          AND (is_deleted IS NULL OR is_deleted = FALSE)
        RETURNING id`,
      [String(company.id)]
    );

    await client.query(
      `UPDATE companies
          SET status = 'deleted',
              subscription_status = 'cancelled',
              is_on_trial = FALSE,
              company_name = LEFT(company_name, 200) || ' [Deleted]',
              contact_email = NULL,
              phone = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [company.id]
    );

    await client.query('COMMIT');
    transactionOpen = false;

    return res.json({
      ok: true,
      success: true,
      companyId: company.id,
      deactivatedUsers: userUpdate.rows.length,
      message: `Company "${company.company_name}" and ${userUpdate.rows.length} user account(s) have been deactivated and anonymized.`,
    });
  } catch (err) {
    if (transactionOpen && client) await client.query('ROLLBACK').catch(() => {});
    console.error('❌ Superadmin company delete error:', err.message);
    return res.status(500).json({ message: 'Failed to delete company.' });
  } finally {
    client?.release();
  }
});

// ─── GET /api/admin/companies/:id/usage ──────────────────────────────────────
// Per-company usage statistics
router.get('/companies/:id/usage', async (req, res) => {
  const { id } = req.params;
  try {
    const [employees, jobs, inventory, activities7d, messages] = await Promise.all([
      pool.query("SELECT COUNT(*) as count FROM users WHERE company_id = $1 AND role = 'employee'", [id]),
      pool.query("SELECT COUNT(*) as count FROM jobs WHERE company_id = $1", [id]).catch(() => ({ rows: [{ count: 0 }] })),
      pool.query("SELECT COUNT(*) as count FROM inventory WHERE company_id = $1", [id]).catch(() => ({ rows: [{ count: 0 }] })),
      pool.query("SELECT COUNT(*) as count FROM activities WHERE company_id = $1 AND created_at > NOW() - INTERVAL '7 days'", [id]),
      pool.query("SELECT COUNT(*) as count FROM messages WHERE company_id = $1", [id]).catch(() => ({ rows: [{ count: 0 }] })),
    ]);

    res.json({
      employees: parseInt(employees.rows[0].count),
      jobs: parseInt(jobs.rows[0].count),
      inventory: parseInt(inventory.rows[0].count),
      activities7d: parseInt(activities7d.rows[0].count),
      messages: parseInt(messages.rows[0].count),
    });
  } catch (err) {
    console.error('❌ Company usage error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/users/:id ─────────────────────────────────────────────────
// Get a specific user's details
router.get('/users/:id', async (req, res) => {
  const { id } = req.params;
  const requestedType = req.query.account_type;
  if (requestedType && !['staff', 'customer'].includes(requestedType)) {
    return res.status(400).json({ code: 'INVALID_ACCOUNT_TYPE', message: 'account_type must be staff or customer.' });
  }
  try {
    const staffQuery = pool.query(
      `SELECT u.id, u.name, u.email, u.role, u.phone, u.position, u.department,
              u.created_at, u.is_active, c.company_name, c.id as company_id, 'staff' AS user_type
       FROM users u
       LEFT JOIN companies c ON u.company_id::text = c.id::text
       WHERE u.id::text = $1::text`,
      [id]
    );
    const customerQuery = pool.query(
      `SELECT c.id, c.name, c.email, 'customer' AS role, c.phone, NULL AS position, NULL AS department,
              c.created_at, TRUE AS is_active, comp.company_name, comp.id AS company_id, 'customer' AS user_type
       FROM customers c
       LEFT JOIN companies comp ON c.company_id::text = comp.id::text
       WHERE c.id::text = $1::text`,
      [id]
    );
    const [staff, customer] = await Promise.all([staffQuery, customerQuery]);
    const matches = requestedType === 'staff'
      ? staff.rows
      : requestedType === 'customer'
        ? customer.rows
        : [...staff.rows, ...customer.rows];
    if (matches.length > 1) {
      return res.status(409).json({ code: 'ACCOUNT_ID_COLLISION', message: 'Specify account_type to identify the account safely.' });
    }
    if (matches.length === 1) return res.json(matches[0]);

    return res.status(404).json({ message: 'User not found' });
  } catch (err) {
    console.error('GET /api/admin/users/:id error:', err.message);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── PATCH /api/admin/users/:id ──────────────────────────────────────────────
// Edit user details (name, role, is_active)
router.patch('/users/:id', async (req, res) => {
  if (!requireAccountType(req, res, ['staff'])) return;
  const { id } = req.params;
  const { name, role, is_active, phone, position, department } = req.body;

  const validRoles = ['owner', 'hr', 'employee', 'admin'];
  if (role !== undefined && !validRoles.includes(role)) {
    return res.status(400).json({ message: `Invalid role. Must be one of: ${validRoles.join(', ')}` });
  }
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
    return res.status(400).json({ message: 'name must be a non-empty string.' });
  }
  if (is_active !== undefined && typeof is_active !== 'boolean') {
    return res.status(400).json({ message: 'is_active must be a boolean.' });
  }
  if (is_active === true) {
    return res.status(409).json({ code: 'USE_ACCOUNT_RESTORE', message: 'Use the audited account restore action to reactivate a staff account.' });
  }

  const updates = [];
  const values = [];
  let idx = 1;

  if (name) { updates.push(`name = $${idx++}`); values.push(name.trim()); }
  if (role) { updates.push(`role = $${idx++}`); values.push(role); }
  if (is_active !== undefined) { updates.push(`is_active = $${idx++}`); values.push(Boolean(is_active)); }
  if (phone !== undefined) { updates.push(`phone = $${idx++}`); values.push(phone); }
  if (position !== undefined) { updates.push(`position = $${idx++}`); values.push(position); }
  if (department !== undefined) { updates.push(`department = $${idx++}`); values.push(department); }

  if (updates.length === 0) return res.status(400).json({ message: 'No fields provided to update' });
  values.push(id);

  try {
    const result = await pool.query(
      `UPDATE users SET ${updates.join(', ')} WHERE id = $${idx} RETURNING id, name, email, role, is_active`,
      values
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'User not found' });
    if (is_active === false) {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.set(`user_suspended:${id}`, '1', 'EX', 86400 * 7);
        await redisClient.set(`token_revoked:${id}`, Date.now().toString(), 'EX', 86400);
        await redisClient.del(`user_active:${id}`);
      }
      await pool.query('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = $1::uuid AND revoked = FALSE', [id]).catch(() => {});
    } else if (is_active === true) {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(`user_suspended:${id}`);
        await redisClient.set(`user_active:${id}`, '1', 'EX', 60);
      }
    }
    res.json({ ok: true, user: result.rows[0] });
  } catch (err) {
    console.error('❌ User edit error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── DELETE /api/admin/users/:id ─────────────────────────────────────────────
// Soft delete (deactivate) or hard delete a user
router.delete('/users/:id', async (req, res) => {
  if (!requireAccountType(req, res, ['staff'])) return;
  const { id } = req.params;
  const { hard_delete } = req.body;

  if (hard_delete !== undefined && typeof hard_delete !== 'boolean') {
    return res.status(400).json({ message: 'hard_delete must be a boolean.' });
  }

  if (hard_delete === true) {
    return res.status(409).json({
      code: 'USER_RETENTION_POLICY_REQUIRED',
      message: 'Permanent account deletion is disabled until account-history and retention rules are approved. Deactivate the staff account instead.',
    });
  }

  try {
    const result = await pool.query(
      'UPDATE users SET is_active = FALSE WHERE id = $1 RETURNING id, name, email, is_active',
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'User not found' });
    if (redisClient && redisClient.status === 'ready') {
      await redisClient.set(`user_suspended:${id}`, '1', 'EX', 86400 * 7);
      await redisClient.set(`token_revoked:${id}`, Date.now().toString(), 'EX', 86400);
      await redisClient.del(`user_active:${id}`);
    }
    await pool.query('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = $1::uuid AND revoked = FALSE', [id]).catch(() => {});
    res.json({ ok: true, user: result.rows[0], message: 'User deactivated (soft delete)' });
  } catch (err) {
    console.error('❌ User delete error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/admin/users/:id/reset-password ────────────────────────────────
// Admin-initiated password reset for any user
router.post('/users/:id/reset-password', async (req, res) => {
  if (!requireAccountType(req, res, ['staff'])) return;
  const { id } = req.params;
  const { new_password } = req.body;

  if (
    typeof new_password !== 'string' ||
    new_password.length < 10 ||
    !/[A-Z]/.test(new_password) ||
    !/[0-9]/.test(new_password) ||
    !/[^A-Za-z0-9]/.test(new_password)
  ) {
    return res.status(400).json({
      message: 'new_password must be at least 10 characters and include an uppercase letter, a number, and a special character.',
    });
  }

  try {
    const bcrypt = require('bcrypt');
    const hash = await bcrypt.hash(new_password, 12);

    const result = await pool.query(
      'UPDATE users SET password_hash = $1, password_set = TRUE WHERE id = $2 RETURNING id, name, email',
      [hash, id]
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'User not found' });

    // Revoke all refresh tokens and immediately invalidate existing access tokens
    if (redisClient && redisClient.status === 'ready') {
      await redisClient.set(`token_revoked:${id}`, Date.now().toString(), 'EX', 86400).catch(() => {});
      await redisClient.del(`user_active:${id}`).catch(() => {});
    }
    await pool.query('UPDATE refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE user_id = $1 AND revoked = FALSE', [id]).catch(() => {});

    console.log(`🛡️ SuperAdmin reset password for user id=${result.rows[0].id}`);
    res.json({ ok: true, message: `Password reset for ${result.rows[0].name}` });
  } catch (err) {
    console.error('❌ Password reset error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/announcements ────────────────────────────────────────────
// List all stored announcements (uses the announcements table)
router.get('/announcements', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(50, parseInt(req.query.limit) || 20);
  const offset = (page - 1) * limit;

  try {
    const [result, count] = await Promise.all([
      pool.query(`
        SELECT a.*, u.name as created_by_name, u.email as created_by_email
        FROM announcements a
        LEFT JOIN users u ON a.created_by = u.id
        ORDER BY a.created_at DESC
        LIMIT $1 OFFSET $2
      `, [limit, offset]),
      pool.query('SELECT COUNT(*) as total FROM announcements')
    ]);

    res.json({
      announcements: result.rows,
      pagination: { page, limit, total: parseInt(count.rows[0].total), pages: Math.ceil(count.rows[0].total / limit) }
    });
  } catch (err) {
    console.error('❌ Announcements list error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── DELETE /api/admin/announcements/:id ─────────────────────────────────────
router.delete('/announcements/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query('DELETE FROM announcements WHERE id = $1 RETURNING id, title', [id]);
    if (result.rows.length === 0) return res.status(404).json({ message: 'Announcement not found' });
    res.json({
      ok: true,
      deleted: result.rows[0],
      notifications_recalled: false,
      message: 'Announcement history entry removed. Previously sent notifications remain in recipient accounts.',
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/subscriptions/history ────────────────────────────────────
// Subscription history across all companies (payment history proxy)
router.get('/subscriptions/history', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, parseInt(req.query.limit) || 30);
  const offset = (page - 1) * limit;

  try {
    const [result, count] = await Promise.all([
      pool.query(`
        SELECT s.*, c.company_name, p.name as plan_name
        FROM subscriptions s
        JOIN companies c ON s.company_id = c.id
        JOIN plans p ON s.plan_id = p.id
        ORDER BY s.created_at DESC
        LIMIT $1 OFFSET $2
      `, [limit, offset]),
      pool.query('SELECT COUNT(*) as total FROM subscriptions')
    ]);

    res.json({
      history: result.rows.map(row => ({
        ...row,
        plan_name: getPlan(row.plan_id)?.name || `Unmapped plan (${row.plan_id})`
      })),
      pagination: { page, limit, total: parseInt(count.rows[0].total), pages: Math.ceil(count.rows[0].total / limit) }
    });
  } catch (err) {
    console.error('❌ Subscription history error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/system/status ─────────────────────────────────────────────
// Get current system maintenance & platform status
router.get('/system/status', async (req, res) => {
  try {
    const r = await pool.query(
      "SELECT value FROM system_settings WHERE key = 'maintenance_mode'"
    );

    const setting = r.rows[0]?.value || {
      mode: 'disabled', // 'disabled' (normal live), 'enabled' (maintenance), 'read_only', 'emergency'
      message: 'Platform is operating normally.',
      updated_at: new Date().toISOString()
    };

    res.json(setting);
  } catch (err) {
    if (err.code === '42P01' || err.code === '42703') {
      return res.status(503).json({
        code: 'MAINTENANCE_SCHEMA_NOT_READY',
        message: 'Maintenance settings are unavailable because the supported system_settings schema is not installed.',
      });
    }
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/admin/system/maintenance ──────────────────────────────────────
// Update system maintenance mode
router.post('/system/maintenance', async (req, res) => {
  const { mode, message } = req.body;
  const validModes = ['disabled', 'enabled', 'read_only', 'emergency'];

  if (!mode || !validModes.includes(mode)) {
    return res.status(400).json({ message: `Invalid mode. Must be one of: ${validModes.join(', ')}` });
  }

  try {
    const value = {
      mode,
      message: message || (mode === 'disabled' ? 'Platform is operating normally.' : 'System maintenance is in progress.'),
      updated_at: new Date().toISOString(),
      updated_by: req.user?.email || 'admin@prozync.in'
    };

    await pool.query(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES ('maintenance_mode', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [value]
    );

    console.log(`🛡️ SuperAdmin updated Maintenance Mode: ${mode} ("${value.message}")`);
    res.json({ ok: true, maintenance: value });
  } catch (err) {
    console.error('❌ Maintenance mode error:', err);
    if (err.code === '42P01' || err.code === '42703') {
      return res.status(503).json({
        code: 'MAINTENANCE_SCHEMA_NOT_READY',
        message: 'Maintenance mode was not changed because the supported system_settings schema is not installed.',
      });
    }
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/logs/error ────────────────────────────────────────────────
// Retrieve error logs from error_logs table or activity fallback
router.get('/logs/error', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, parseInt(req.query.limit) || 30);
  const offset = (page - 1) * limit;

  try {
    const [result, count] = await Promise.all([
      pool.query(`
        SELECT * FROM error_logs 
        ORDER BY created_at DESC 
        LIMIT $1 OFFSET $2
      `, [limit, offset]).catch(() => ({ rows: [] })),
      pool.query('SELECT COUNT(*) as total FROM error_logs').catch(() => ({ rows: [{ total: 0 }] }))
    ]);

    res.json({
      logs: result.rows,
      pagination: { page, limit, total: parseInt(count.rows[0].total), pages: Math.ceil(count.rows[0].total / limit) }
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/logs/login ────────────────────────────────────────────────
// Retrieve user & customer login logs from activities
router.get('/logs/login', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, parseInt(req.query.limit) || 30);
  const offset = (page - 1) * limit;

  try {
    const [result, count] = await Promise.all([
      pool.query(`
        SELECT a.id, a.action, a.created_at, a.ip_address, u.name as user_name, u.email, u.role, c.company_name
        FROM activities a
        LEFT JOIN users u ON a.user_id = u.id
        LEFT JOIN companies c ON a.company_id = c.id
        WHERE a.action IN ('login', 'login_google', 'customer_login', 'customer_login_success', 'logout', 'customer_logout')
        ORDER BY a.created_at DESC
        LIMIT $1 OFFSET $2
      `, [limit, offset]),
      pool.query(`
        SELECT COUNT(*) as total FROM activities 
        WHERE action IN ('login', 'login_google', 'customer_login', 'customer_login_success', 'logout', 'customer_logout')
      `)
    ]);

    res.json({
      logs: result.rows,
      pagination: { page, limit, total: parseInt(count.rows[0].total), pages: Math.ceil(count.rows[0].total / limit) }
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/admin/users/:id/force-logout ──────────────────────────────────
// Force logout user by revoking all refresh tokens
router.post('/users/:id/force-logout', async (req, res) => {
  const accountType = requireAccountType(req, res, ['staff', 'customer']);
  if (!accountType) return;
  const { id } = req.params;
  try {
    if (accountType === 'staff' && (!redisClient || redisClient.status !== 'ready')) {
      return res.status(503).json({ message: 'Access-session revocation is unavailable. Please retry.' });
    }
    const tokenTable = accountType === 'customer' ? 'customer_refresh_tokens' : 'refresh_tokens';
    const idColumn = accountType === 'customer' ? 'customer_id' : 'user_id';
    const tokens = await pool.query(
      `UPDATE ${tokenTable} SET revoked = TRUE WHERE ${idColumn} = $1 RETURNING id`,
      [id]
    );
    const count = tokens.rows.length;
    if (accountType === 'staff') {
      await redisClient.set(`token_revoked:${id}`, Date.now().toString(), 'EX', 86400);
    }
    console.log(`🛡️ SuperAdmin forced logout for user ${id}: ${count} token(s) revoked`);
    res.json({ ok: true, revokedCount: count, message: `Forced logout: ${count} active session(s) revoked` });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/admin/users/:id/restore ───────────────────────────────────────
// Restore (re-enable) a deactivated user
router.post('/users/:id/restore', async (req, res) => {
  if (!requireAccountType(req, res, ['staff'])) return;
  const { id } = req.params;
  const actorId = String(req.user?.userId || req.user?.id || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return res.status(400).json({ code: 'ACCOUNT_ID_INVALID', message: 'A valid staff account ID is required.' });
  }
  const { reason } = req.body || {};
  if (typeof reason !== 'string' || reason.trim().length < 8 || reason.trim().length > 500) {
    return res.status(400).json({ code: 'REASON_REQUIRED', message: 'Enter a reactivation reason between 8 and 500 characters.' });
  }
  if (actorId.toLowerCase() === id.toLowerCase()) {
    return res.status(409).json({ code: 'SELF_REACTIVATION_FORBIDDEN', message: 'You cannot reactivate your own Super Admin account.' });
  }
  try {
    const outcome = await reactivateStaffAccount({ pool, redisClient, userId: id, actorId, reason: reason.trim() });
    if (!outcome.ok) {
      const messages = {
        ACCOUNT_NOT_FOUND: 'User account was not found.',
        SELF_REACTIVATION_FORBIDDEN: 'You cannot reactivate your own Super Admin account.',
        SESSION_STORE_UNAVAILABLE: 'Session revocation storage is unavailable. No account change was applied; retry later.',
        ACCOUNT_REACTIVATED_CACHE_REFRESH_REQUIRED: 'The account was reactivated, but access-cache refresh failed. Retry this action before the user signs in.',
        ACCOUNT_ID_INVALID: 'The staff account ID is invalid.',
        REASON_REQUIRED: 'Enter a reactivation reason between 8 and 500 characters.',
      };
      return res.status(outcome.status).json({ code: outcome.code, message: messages[outcome.code] || 'Account could not be reactivated.' });
    }
    res.json({ ok: true, user: outcome.account, message: 'Account reactivated. Previous sessions remain revoked; the user must sign in again.' });
  } catch (err) {
    console.error('[Admin account reactivation] Failed:', err.message);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/users/:id/login-history ──────────────────────────────────
// Get login history for a specific user
router.get('/users/:id/login-history', async (req, res) => {
  if (!requireAccountType(req, res, ['staff'])) return;
  const { id } = req.params;
  try {
    const result = await pool.query(`
      SELECT action, created_at, ip_address 
      FROM activities 
      WHERE user_id = $1 AND action IN ('login', 'login_google', 'logout')
      ORDER BY created_at DESC 
      LIMIT 20
    `, [id]);
    res.json({ history: result.rows });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/admin/companies/:id/restore ───────────────────────────────────
// Restore a suspended company
router.post('/companies/:id/restore', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query(
      "UPDATE companies SET status = 'active', updated_at = NOW() WHERE id = $1 RETURNING id, company_name, status",
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'Company not found' });
    res.json({ ok: true, company: result.rows[0], message: 'Company restored to active status' });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/admin/payments ──────────────────────────────────────────────────
// Payment transactions list
router.get('/payments', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, parseInt(req.query.limit) || 30);
  const offset = (page - 1) * limit;

  try {
    const [result, count] = await Promise.all([
      pool.query(`
        SELECT s.id, s.company_id, s.plan_id, s.start_date, s.end_date, s.status, s.created_at,
               c.company_name, p.name as plan_name
        FROM subscriptions s
        LEFT JOIN companies c ON s.company_id = c.id
        LEFT JOIN plans p ON s.plan_id = p.id
        ORDER BY s.created_at DESC
        LIMIT $1 OFFSET $2
      `, [limit, offset]),
      pool.query('SELECT COUNT(*) as total FROM subscriptions')
    ]);

    res.json({
      payments: result.rows,
      pagination: { page, limit, total: parseInt(count.rows[0].total), pages: Math.ceil(count.rows[0].total / limit) }
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/admin/payments/:id/refund ─────────────────────────────────────
// Record payment refund
router.post('/payments/:id/refund', async (req, res) => {
  return res.status(409).json({
    code: 'PAYMENT_REFERENCE_REQUIRED',
    message: 'No refund was issued. This subscription record has no verified Razorpay payment reference to refund safely.'
  });
});

// ─── Subscription Coupon Management (Super Admin) ────────────────────────────
const couponService = require('../services/couponService');

router.get('/coupons', async (req, res) => {
  try {
    const coupons = await couponService.listCoupons(pool);
    return res.json({ success: true, coupons });
  } catch (err) {
    console.error('[Admin coupons] List failed:', err.message);
    return res.status(err.status || 500).json({ message: err.message || 'Failed to load coupons.' });
  }
});

router.post('/coupons', async (req, res) => {
  try {
    const coupon = await couponService.createCoupon({
      ...req.body,
      createdBy: req.user?.email || req.user?.id || 'super_admin',
    }, pool);
    return res.status(201).json({ success: true, coupon });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Failed to create coupon.' });
  }
});

router.patch('/coupons/:code/toggle', async (req, res) => {
  try {
    const coupon = await couponService.toggleCoupon(req.params.code, req.body?.isActive, pool);
    return res.json({ success: true, coupon });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Failed to update coupon.' });
  }
});

router.delete('/coupons/:code', async (req, res) => {
  try {
    const result = await couponService.deleteCoupon(req.params.code, pool);
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Failed to delete coupon.' });
  }
});

module.exports = router;



