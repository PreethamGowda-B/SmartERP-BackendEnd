'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET ||= 'unit-test-secret-0123456789abcdef';
process.env.JWT_REFRESH_SECRET ||= 'unit-test-refresh-secret-0123456789abcdef';
process.env.GOOGLE_CLIENT_ID ||= 'test-google-client-id';
process.env.GOOGLE_CLIENT_SECRET ||= 'test-google-client-secret';

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');

after(async () => {
  try { await require('../utils/redis').closeRedisConnections(); } catch (_) {}
  try { await require('../db').pool.end(); } catch (_) {}
});

async function invokeRouter(router, { method = 'GET', url = '/', body = undefined, user = null, headers = {} }) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/', router);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const reqHeaders = { ...headers };
  if (user) {
    const token = jwt.sign(user, process.env.JWT_SECRET, { expiresIn: '1h' });
    reqHeaders.authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    reqHeaders['content-type'] = 'application/json';
  }

  try {
    const resp = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return {
      status: resp.status,
      headers: Object.fromEntries(resp.headers.entries()),
      setCookies: typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [],
      body: parsed,
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function withActiveAuthPoolMock(customQuery) {
  const db = require('../db');
  const origQuery = db.pool.query;
  const origConnect = db.pool.connect;

  const handler = async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s.includes('FROM users u WHERE id = $1')) {
      return { rows: [{ is_active: true, status: 'active' }] };
    }
    if (s.includes('FROM companies c LEFT JOIN plans p')) {
      return {
        rows: [{
          company_record_id: 101,
          company_plan_id: 3,
          is_on_trial: false,
          trial_ends_at: null,
          plan_db_id: 3,
          name: 'Enterprise',
          employee_limit: null,
          max_inventory_items: null,
          max_material_requests: null,
          messages_history_days: 365,
          max_active_jobs: null,
          max_storage_bytes: null,
          features: { ai_assistant: true, payroll: true },
          subscription_expires_at: null,
        }],
      };
    }
    if (s.includes('FROM companies')) {
      return { rows: [{ id: 101, company_name: 'Acme', settings: { internal_flag: true }, is_active: true, status: 'active' }] };
    }
    if (customQuery) {
      return customQuery(s, params);
    }
    return { rows: [] };
  };

  db.pool.query = handler;
  db.pool.connect = async () => ({
    query: handler,
    release: () => {},
  });

  return () => {
    db.pool.query = origQuery;
    db.pool.connect = origConnect;
  };
}

describe('P0/P1 Auth, RBAC & Multi-Tenant Security Remediation', () => {
  test('SEC-EMP-01: HR cannot escalate user role to owner via PATCH /api/employees/:id', async () => {
    const restore = withActiveAuthPoolMock(async (s) => {
      if (s.includes('SELECT id, role, company_id FROM users WHERE id = $1')) {
        return { rows: [{ id: 'emp-1', role: 'employee', company_id: 101 }] };
      }
      return { rows: [] };
    });

    try {
      const router = require('../routes/employees');
      const res = await invokeRouter(router, {
        method: 'PATCH',
        url: '/emp-1',
        body: { role: 'owner' },
        user: { id: 'hr-1', userId: 'hr-1', role: 'hr', companyId: 101 },
      });
      assert.equal(res.status, 403);
      assert.match(res.body.message, /owners or admins/i);
    } finally {
      restore();
    }
  });

  test('SEC-EMP-02: GET /api/employees/:id/performance blocks cross-tenant and peer IDOR', async () => {
    const restore = withActiveAuthPoolMock(async (s) => {
      if (s.includes('SELECT id FROM users WHERE id = $1 AND company_id = $2')) {
        return { rows: [] }; // target belongs to another company
      }
      return { rows: [] };
    });

    try {
      const router = require('../routes/employees');
      const resPeer = await invokeRouter(router, {
        method: 'GET',
        url: '/emp-2/performance',
        user: { id: 'emp-1', userId: 'emp-1', role: 'employee', companyId: 101 },
      });
      assert.equal(resPeer.status, 403);

      const resOther = await invokeRouter(router, {
        method: 'GET',
        url: '/emp-foreign/performance',
        user: { id: 'own-1', userId: 'own-1', role: 'owner', companyId: 101 },
      });
      assert.equal(resOther.status, 404);
    } finally {
      restore();
    }
  });

  test('SEC-EMP-03: employees.js no longer uses hardcoded Employee@123 default password', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'employees.js'), 'utf8');
    assert.equal(src.includes('Employee@123'), false);
    assert.match(src, /crypto\.randomBytes/);
  });

  test('SEC-MAT-01: Employee cannot PUT or DELETE inventory items in materials.js', async () => {
    const restore = withActiveAuthPoolMock();
    try {
      const router = require('../routes/materials');
      for (const method of ['PUT', 'DELETE']) {
        const res = await invokeRouter(router, {
          method,
          url: '/items/item-1',
          body: method === 'PUT' ? { name: 'Hack' } : undefined,
          user: { id: 'emp-1', userId: 'emp-1', role: 'employee', companyId: 101 },
        });
        assert.equal(res.status, 403);
      }
    } finally {
      restore();
    }
  });

  test('SEC-HR-01: Employees blocked from HR recruitment, asset creation, audit logs, and leave approval; requests scoped', async () => {
    const seenQueries = [];
    const restore = withActiveAuthPoolMock(async (s, params) => {
      seenQueries.push({ sql: s, params });
      return { rows: [] };
    });

    try {
      const router = require('../routes/hr');
      const blockedCases = [
        ['GET', '/recruitment', undefined],
        ['POST', '/recruitment', { name: 'Candidate' }],
        ['POST', '/assets', { asset_name: 'Laptop' }],
        ['GET', '/audit-logs', undefined],
        ['PATCH', '/leaves/leave-1/status', { status: 'approved' }],
      ];
      for (const [method, url, body] of blockedCases) {
        const res = await invokeRouter(router, {
          method,
          url,
          body,
          user: { id: 'emp-1', userId: 'emp-1', role: 'employee', companyId: 101 },
        });
        assert.equal(res.status, 403, `Expected 403 for employee ${method} ${url}`);
      }

      const resReq = await invokeRouter(router, {
        method: 'GET',
        url: '/requests?status=all',
        user: { id: 'emp-99', userId: 'emp-99', role: 'employee', companyId: 101 },
      });
      assert.equal(resReq.status, 200);
      assert.ok(seenQueries.some((q) => q.sql.includes('user_id::text =') && q.params.includes('emp-99')));
    } finally {
      restore();
    }
  });

  test('SEC-JOBS-01: Employees blocked from company-wide invoice listing & approval endpoints', async () => {
    const restore = withActiveAuthPoolMock();
    try {
      const router = require('../routes/jobs');
      const blocked = [
        ['GET', '/invoices/all', undefined],
        ['GET', '/approvals/field-actions', undefined],
        ['PATCH', '/actions/act-1/respond', { decision: 'approved' }],
        ['GET', '/action-requests', undefined],
        ['PATCH', '/action-requests/req-1', { status: 'approved' }],
      ];
      for (const [method, url, body] of blocked) {
        const res = await invokeRouter(router, {
          method,
          url,
          body,
          user: { id: 'emp-1', userId: 'emp-1', role: 'employee', companyId: 101 },
        });
        assert.equal(res.status, 403, `Expected 403 for employee ${method} ${url}`);
      }
    } finally {
      restore();
    }
  });

  test('SEC-MACH-QUOT-AUTO-01: Employees blocked from machine mutations, quotations, and automation mutations', async () => {
    const restore = withActiveAuthPoolMock();
    try {
      const machines = require('../routes/machines');
      const quotations = require('../routes/quotations');
      const automation = require('../routes/automationCenter');

      const cases = [
        [machines, 'POST', '/', { machine_name: 'CNC', serial_number: 'SN1' }],
        [machines, 'POST', '/1/subcomponents', { component_type: 'spindle', name: 'S1' }],
        [quotations, 'POST', '/', { customer_id: 'c1', title: 'Q1' }],
        [quotations, 'POST', '/1/revise', { title: 'Q1 v2' }],
        [quotations, 'POST', '/1/approve', {}],
        [automation, 'POST', '/', { rule_name: 'R', trigger_event: 'job_created', action_type: 'notify_owner' }],
        [automation, 'POST', '/evaluate', { trigger_event: 'job_created' }],
      ];

      for (const [router, method, url, body] of cases) {
        const res = await invokeRouter(router, {
          method,
          url,
          body,
          user: { id: 'emp-1', userId: 'emp-1', role: 'employee', companyId: 101 },
        });
        assert.equal(res.status, 403, `Expected 403 for employee on ${url}`);
      }
    } finally {
      restore();
    }
  });

  test('SEC-SETTINGS-PAYROLL-01: Settings password policy + JSONB allowlist + Payroll negative value rejection', async () => {
    const queries = [];
    const restore = withActiveAuthPoolMock(async (s, params) => {
      queries.push({ sql: s, params });
      if (s.includes('UPDATE companies')) {
        return { rows: [{ id: 101, company_name: 'Acme', settings: {} }] };
      }
      if (s.includes('FROM subscriptions') || s.includes('subscription_plans') || s.includes('FROM company_subscriptions')) {
        return { rows: [{ plan_tier: 'enterprise', status: 'active', features: { payroll: true }, limits: {} }] };
      }
      return { rows: [] };
    });

    try {
      const settingsRouter = require('../routes/settings');
      const resPwd = await invokeRouter(settingsRouter, {
        method: 'PUT',
        url: '/change-password',
        body: { currentPassword: 'oldpassword', newPassword: 'short' },
        user: { id: 'own-1', userId: 'own-1', role: 'owner', companyId: 101 },
      });
      assert.equal(resPwd.status, 400);

      // Mass assignment blocked on PUT /company
      const resComp = await invokeRouter(settingsRouter, {
        method: 'PUT',
        url: '/company',
        body: { name: 'Acme', settings: { injected_admin_override: true, legal_name: 'Acme Legal' } },
        user: { id: 'own-1', userId: 'own-1', role: 'owner', companyId: 101 },
      });
      assert.equal(resComp.status, 200);
      const updateCall = queries.find((q) => q.sql.includes('UPDATE companies'));
      assert.ok(updateCall, 'Expected UPDATE companies query');
      const savedSettings = JSON.parse(updateCall.params[4]);
      assert.equal(savedSettings.injected_admin_override, undefined);
      assert.equal(savedSettings.internal_flag, true);
      assert.equal(savedSettings.legal_name, 'Acme Legal');

      // Payroll rejects negative extra_amount when authenticated owner has payroll plan
      const payrollRouter = require('../routes/payroll');
      const resPay = await invokeRouter(payrollRouter, {
        method: 'POST',
        url: '/',
        body: {
          employee_email: 'emp@acme.com',
          payroll_month: 5,
          payroll_year: 2026,
          base_salary: 50000,
          extra_amount: -1000,
        },
        user: { id: 'own-1', userId: 'own-1', role: 'owner', companyId: 101 },
      });
      assert.ok([400, 403].includes(resPay.status), `Unexpected payroll status ${resPay.status}`);
      if (resPay.status === 400) {
        assert.match(resPay.body.message, /non-negative finite/i);
      }
    } finally {
      restore();
    }
  });

  test('SEC-AUTH-COOKIE-01: /set-cookie uses role cookie names and handles JWT_REFRESH_SECRET_OLD cleanly', async () => {
    const db = require('../db');
    const origQuery = db.pool.query;
    db.pool.query = async (sql) => {
      if (String(sql).includes('FROM users u WHERE id = $1')) {
        return { rows: [{ id: 'usr-1', role: 'owner', is_active: true, status: 'active' }] };
      }
      return { rows: [] };
    };
    try {
      const authRouter = require('../routes/auth');
      const accessToken = jwt.sign({ id: 'usr-1', userId: 'usr-1', role: 'owner' }, process.env.JWT_SECRET, { expiresIn: '1h' });
      const refreshToken = jwt.sign({ id: 'usr-1', userId: 'usr-1', role: 'owner' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '7d' });
      const res = await invokeRouter(authRouter, {
        method: 'POST',
        url: '/set-cookie',
        body: { accessToken, refreshToken },
      });
      assert.equal(res.status, 200);
      const cookieHeader = res.setCookies.join('; ');
      assert.match(cookieHeader, /user_access_token=/);
      assert.match(cookieHeader, /user_refresh_token=/);
      assert.equal(/(?:^|;\s*)access_token=/.test(cookieHeader), false);
    } finally {
      db.pool.query = origQuery;
    }
  });
});

describe('Performance, Cache, Messaging & AI Credit Hardening', () => {
  test('PERF-CACHE-01: invalidateHttpCache uses non-blocking SCAN instead of KEYS', async () => {
    const cachePath = require.resolve('../middleware/cache');
    const redisPath = require.resolve('../utils/redis');
    const origCacheEntry = require.cache[cachePath];
    const origRedisEntry = require.cache[redisPath];

    let keysCalled = false;
    let scanCalled = false;
    const mockRedis = {
      status: 'ready',
      keys: async () => { keysCalled = true; return []; },
      scan: async () => { scanCalled = true; return ['0', ['cache:55:owner:u1:/api/jobs']]; },
      del: async () => 1,
      publish: async () => 1,
    };

    delete require.cache[cachePath];
    require.cache[redisPath] = {
      id: redisPath,
      filename: redisPath,
      loaded: true,
      exports: { redisClient: mockRedis, getSharedSubscriber: () => null },
    };

    try {
      const { invalidateHttpCache } = require('../middleware/cache');
      invalidateHttpCache(55);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(keysCalled, false);
      assert.equal(scanCalled, true);
    } finally {
      delete require.cache[cachePath];
      if (origCacheEntry) require.cache[cachePath] = origCacheEntry;
      if (origRedisEntry) require.cache[redisPath] = origRedisEntry;
      else delete require.cache[redisPath];
    }
  });

  test('PERF-MSG-01: messages.js imports ALS storage, uses LATERAL & UNNEST batching', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'messages.js'), 'utf8');
    assert.match(src, /const \{ storage \} = require\(['"]\.\.\/middleware\/als['"]\)/);
    assert.match(src, /const \{ redisClient \} = require\(['"]\.\.\/utils\/redis['"]\)/);
    assert.match(src, /FROM UNNEST\(\$1::UUID\[\]\)/);
    assert.match(src, /LEFT JOIN LATERAL \(/);
    assert.equal(src.includes('Math.random()'), false);
  });

  test('AI-CREDITS-01: reserveCredits enforces company-wide daily_limit', async () => {
    const { reserveCredits } = require('../services/aiCredits');
    const mockDb = {
      connect: async () => ({
        query: async (sql) => {
          const s = String(sql).replace(/\s+/g, ' ').trim();
          if (s === 'BEGIN' || s === 'ROLLBACK' || s === 'COMMIT') return { rows: [] };
          if (s.includes('FROM public.ai_runtime_config')) return { rows: [] };
          if (s.includes('FROM public.ai_credit_ledger WHERE company_id = $1 AND request_key = $2')) return { rows: [] };
          if (s.startsWith('INSERT INTO public.ai_credit_balances')) return { rows: [] };
          if (s.includes('FROM public.ai_credit_balances WHERE company_id = $1 FOR UPDATE')) {
            return {
              rows: [{
                company_id: 'comp-9',
                plan_tier: 'starter',
                monthly_allocation: 20,
                credits_used: 5,
                daily_limit: 5,
                per_user_daily_limit: null,
                period_start: new Date().toISOString(),
                period_end: new Date(Date.now() + 86400000).toISOString(),
              }],
            };
          }
          if (s.includes('COALESCE(SUM(credits_delta), 0)::int AS used_today')) {
            return { rows: [{ used_today: 5 }] };
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    };

    const result = await reserveCredits({
      companyId: 'comp-9',
      userId: 'user-1',
      planTier: 'starter',
      operationType: 'simple_question',
      requestKey: 'req-daily-limit-test',
      db: mockDb,
    });

    assert.equal(result.reserved, false);
    assert.equal(result.code, 'AI_COMPANY_DAILY_LIMIT_REACHED');
  });

  test('FE-AUDIT-01: Tracking XSS escaped, HR messages migrated to MessagingProvider, FeedbackFAB uses useAuth', () => {
    const tracking = fs.readFileSync(path.join(__dirname, '..', '..', 'SmartERP-Frontend', 'app', 'owner', 'tracking', 'page.tsx'), 'utf8');
    assert.match(tracking, /function escapeHtml/);
    assert.match(tracking, /escapeHtml\(emp\.name\)/);
    assert.match(tracking, /if \(!hasLocationTracking\)/);

    const hrMsg = fs.readFileSync(path.join(__dirname, '..', '..', 'SmartERP-Frontend', 'app', 'hr', 'messages', 'page.tsx'), 'utf8');
    assert.match(hrMsg, /MessagingProvider/);
    assert.equal(hrMsg.includes('selectedContact?.id'), false);

    const fab = fs.readFileSync(path.join(__dirname, '..', '..', 'SmartERP-Frontend', 'components', 'feedback-fab.tsx'), 'utf8');
    assert.match(fab, /useAuth/);
    assert.equal(fab.includes('localStorage.getItem'), false);
    assert.equal(fab.includes('sessionStorage.getItem'), false);

    const navLink = fs.readFileSync(path.join(__dirname, '..', '..', 'SmartERP-Frontend', 'components', 'nav-link.tsx'), 'utf8');
    assert.match(navLink, /prefetch=\{false\}/);

    const machinesPage = fs.readFileSync(path.join(__dirname, '..', '..', 'SmartERP-Frontend', 'app', 'owner', 'machines', 'page.tsx'), 'utf8');
    assert.match(machinesPage, /<DialogDescription>/);
  });

  test('MACH-REG-01: POST /api/machines succeeds on legacy schema without warranty_expiry column', async () => {
    const executedInserts = [];
    const restore = withActiveAuthPoolMock(async (s, params) => {
      if (s.includes('information_schema.columns')) {
        return {
          rows: [
            'id', 'company_id', 'customer_id', 'plant_id', 'production_line', 'area_location',
            'machine_name', 'make', 'model', 'serial_number', 'controller_type',
            'year_of_manufacture', 'spindle_hours', 'installation_date',
            'warranty_start_date', 'warranty_end_date', 'health_score', 'status',
          ].map((column_name) => ({ column_name })),
        };
      }
      if (s.includes('SELECT id FROM customers')) {
        return { rows: [{ id: 'cust-1' }] };
      }
      if (s.includes('INSERT INTO customer_machines')) {
        executedInserts.push({ s, params });
        return { rows: [{ id: 'mach-1', machine_name: 'VMC 850', warranty_end_date: '2027-01-01' }] };
      }
      return { rows: [] };
    });

    try {
      const router = require('../routes/machines');
      const res = await invokeRouter(router, {
        method: 'POST',
        url: '/',
        body: {
          customer_id: 'cust-1',
          machine_name: 'VMC 850',
          serial_number: 'SN-850',
          warranty_expiry: '2027-01-01',
        },
        user: { id: 'own-1', userId: 'own-1', role: 'owner', companyId: 101 },
      });
      assert.equal(res.status, 201);
      assert.equal(res.body.success, true);
      assert.equal(executedInserts.length, 1);
      assert.equal(executedInserts[0].s.includes('warranty_expiry'), false);
      assert.ok(executedInserts[0].s.includes('warranty_end_date'));
    } finally {
      restore();
    }
  });

  test('AI-CHAT-01: POST /api/ai/agent/stream resolves completed jobs and low-stock inventory via deterministic fast path', async () => {
    const restore = withActiveAuthPoolMock(async (s) => {
      if (s.includes('FROM subscriptions') || s.includes('subscription_plans') || s.includes('FROM company_subscriptions')) {
        return { rows: [{ plan_tier: 'enterprise', status: 'active', features: { ai_assistant: true }, limits: {} }] };
      }
      if (s.includes('FROM jobs') && s.includes('GROUP BY LOWER')) {
        return { rows: [{ status: 'completed', count: 4 }, { status: 'open', count: 2 }] };
      }
      if (s.includes('FROM inventory_items') && s.includes('low_stock_count')) {
        return { rows: [{ low_stock_count: 3 }] };
      }
      return { rows: [] };
    });

    try {
      const aiRouter = require('../routes/ai.routes');
      const resJobs = await invokeRouter(aiRouter, {
        method: 'POST',
        url: '/agent/stream',
        body: { message: 'How many jobs are completed?' },
        user: { id: 'own-1', userId: 'own-1', role: 'owner', companyId: 101 },
      });
      assert.equal(resJobs.status, 200);
      assert.match(String(resJobs.body), /4\*\* out of \*\*6\*\* total jobs are currently completed/);

      const resInv = await invokeRouter(aiRouter, {
        method: 'POST',
        url: '/agent/stream',
        body: { message: 'Check low-stock inventory' },
        user: { id: 'own-1', userId: 'own-1', role: 'owner', companyId: 101 },
      });
      assert.equal(resInv.status, 200);
      assert.match(String(resInv.body), /3\*\* inventory item\(s\) are below/);
    } finally {
      restore();
    }
  });

  test('SCHEMA-JOBS-ACT-01: JobService omits missing jobs.updated_at and emitSystemEvent includes company_id for activities RLS', async () => {
    const db = require('../db');
    const origQuery = db.pool.query;
    const seen = [];
    db.pool.query = async (sql, params) => {
      seen.push({ sql: String(sql), params });
      return { rows: [] };
    };

    try {
      const JobService = require('../services/jobService');
      await JobService.getJobs({ companyId: 101, status: 'completed' });
      const jobSelect = seen.find((q) => q.sql.includes('FROM jobs'));
      assert.ok(jobSelect);
      assert.equal(jobSelect.sql.includes('updated_at'), false);

      const { emitSystemEvent } = require('../helpers/eventBus');
      await emitSystemEvent('JOB_ACCEPTED', {
        companyId: 101,
        userId: '11111111-1111-4111-8111-111111111111',
        action: 'Accepted job',
      });
      const actInsert = seen.find((q) => q.sql.includes('INSERT INTO activities'));
      assert.ok(actInsert);
      assert.ok(actInsert.sql.includes('company_id'));
      assert.equal(actInsert.params[1], 101);
    } finally {
      db.pool.query = origQuery;
    }
  });
});
