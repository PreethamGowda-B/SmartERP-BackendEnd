'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '..');

function readFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// ── SEC-01: logout-all timestamp mismatch (seconds vs ms) ────────────────────
test('SEC-01: logout-all stores millisecond timestamp matching authAccountState comparison', async () => {
  const authSrc = readFile('routes/auth.js');
  assert.doesNotMatch(authSrc, /token_revoked:\$\{userId\}`,\s*String\(Math\.floor\(Date\.now\(\)\s*\/\s*1000\)\)/);
  assert.match(authSrc, /token_revoked:\$\{userId\}`,\s*Date\.now\(\)\.toString\(\)/);

  const { verifyAccessAccountState } = require('../middleware/authAccountState');
  const issuedAtSec = Math.floor(Date.now() / 1000) - 60;
  const revokedAtMs = String(Date.now());
  const mockRedis = {
    status: 'ready',
    async get(key) {
      if (key === 'token_revoked:u1') return revokedAtMs;
      return null;
    },
    async set() {},
  };
  const res = await verifyAccessAccountState({
    pool: { query: async () => ({ rows: [{ is_active: true, status: 'active' }] }) },
    redisClient: mockRedis,
    userId: 'u1',
    tokenIssuedAt: issuedAtSec,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.reason, 'session_revoked');
});

// ── SEC-02: /api/v1/auth/* and OTP/reset rate limiting + Redis fallback ─────
test('SEC-02: server.js mounts rate limiters on /api/auth/* and /api/v1/auth/* with relative skip paths', () => {
  const serverSrc = readFile('server.js');
  for (const endpoint of [
    '/api/v1/auth/login',
    '/api/v1/auth/signup',
    '/api/auth/send-otp',
    '/api/v1/auth/send-otp',
    '/api/auth/verify-otp',
    '/api/v1/auth/verify-otp',
    '/api/auth/forgot-password',
    '/api/v1/auth/forgot-password',
    '/api/auth/reset-password',
    '/api/v1/auth/reset-password',
    '/api/auth/check-email',
    '/api/v1/auth/check-email',
  ]) {
    assert.ok(serverSrc.includes(endpoint), `Expected rate limiter mount for ${endpoint}`);
  }
  assert.match(serverSrc, /p\.startsWith\('\/auth\/'\)/);
  assert.match(serverSrc, /p\.startsWith\('\/v1\/auth\/'\)/);

  const authSrc = readFile('routes/auth.js');
  assert.match(authSrc, /localOtpSendMap/);
  assert.match(authSrc, /localOtpVerifyMap/);
});

// ── SEC-03: Customer JWT revocation, suspension, and secret rotation ─────────
test('SEC-03: customerAuthMiddleware supports JWT_SECRET_OLD rotation and enforces revocation/suspension', () => {
  const oldSecret = process.env.JWT_SECRET_OLD;
  const curSecret = process.env.JWT_SECRET;
  try {
    process.env.JWT_SECRET = 'synthetic-current-secret-1234567890';
    process.env.JWT_SECRET_OLD = 'synthetic-old-secret-1234567890';
    const { verifyCustomerToken } = require('../middleware/customerAuthMiddleware');
    const oldToken = jwt.sign({ id: 'c1', role: 'customer', companyId: 10 }, process.env.JWT_SECRET_OLD);
    const decoded = verifyCustomerToken(oldToken);
    assert.equal(decoded.id, 'c1');
    assert.equal(decoded.role, 'customer');

    assert.throws(() => verifyCustomerToken(jwt.sign({ id: 'c1', role: 'customer' }, 'wrong-secret-00000000')));
  } finally {
    if (oldSecret === undefined) delete process.env.JWT_SECRET_OLD; else process.env.JWT_SECRET_OLD = oldSecret;
    if (curSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = curSecret;
  }

  const src = readFile('middleware/customerAuthMiddleware.js');
  assert.match(src, /revoked_sid:/);
  assert.match(src, /customer_token_revoked:/);
  assert.match(src, /verifyCurrentMembership/);
  assert.match(readFile("middleware/authCurrentMembership.js"), /company_suspended/);
});

// ── SEC-04: No hardcoded OAuth fallback secret ───────────────────────────────
test('SEC-04: routes/auth.js contains no hardcoded OAuth fallback secret', () => {
  const authSrc = readFile('routes/auth.js');
  assert.doesNotMatch(authSrc, /smarterp_oauth_fallback_secret/);
  assert.match(authSrc, /getOAuthStateSecret/);
});

// ── SEC-05 & SEC-10: Query tokens rejected & /api/v1/admin recognized ───────
test('SEC-05 & SEC-10: requestAuthToken ignores ?token= and recognizes /api/v1/admin', () => {
  const { isSuperAdminRoute, selectRequestAuthToken } = require('../middleware/requestAuthToken');
  assert.equal(isSuperAdminRoute('/api/admin/users'), true);
  assert.equal(isSuperAdminRoute('/api/v1/admin/users'), true);
  assert.equal(isSuperAdminRoute('/api/superadmin/security'), true);
  assert.equal(isSuperAdminRoute('/api/v1/superadmin/security'), true);
  assert.equal(isSuperAdminRoute('/api/v1/jobs'), false);

  const reqWithQueryToken = {
    originalUrl: '/api/v1/jobs?token=leaked-jwt-token',
    query: { token: 'leaked-jwt-token' },
    headers: {},
    cookies: {},
  };
  assert.equal(selectRequestAuthToken(reqWithQueryToken), null);

  const sseSrc = readFile('routes/customer/sse.js');
  assert.doesNotMatch(sseSrc, /req\.query\.token/);
});

// ── SEC-06: Cloudinary authenticated upload & signed URL download ────────────
test('SEC-06: employee documents upload as authenticated and serve via signed short-lived URL', () => {
  const docSrc = readFile('routes/documents.js');
  assert.match(docSrc, /type:\s*'authenticated'/);
  assert.match(docSrc, /sign_url:\s*true/);
  assert.match(docSrc, /expires_at:/);
  assert.match(docSrc, /Cache-Control.*no-store/);
});

// ── SEC-07: Payroll payout transaction + FOR UPDATE duplicate prevention ─────
test('SEC-07: POST /api/payments/pay wraps payout in transaction with FOR UPDATE and paid check', () => {
  const paySrc = readFile('routes/payments.js');
  assert.match(paySrc, /BEGIN/);
  assert.match(paySrc, /FOR UPDATE OF pe/);
  assert.match(paySrc, /already been paid/i);
  assert.match(paySrc, /COMMIT/);
  assert.match(paySrc, /ROLLBACK/);
});

// ── SEC-08: PostgreSQL TLS verification default ──────────────────────────────
test('SEC-08: db-base.js enforces rejectUnauthorized: true by default for Neon/Supabase', () => {
  const dbBaseSrc = readFile('db-base.js');
  assert.match(dbBaseSrc, /includes\('supabase'\).*includes\('neon'\)[\s\S]*rejectUnauthorized:\s*true/);
});

// ── SEC-09: Strict Super Admin role check & strong admin password reset ──────
test('SEC-09: adminMiddleware rejects non-super_admin role even if email matches SUPER_ADMIN_EMAIL', () => {
  const prevEmail = process.env.SUPER_ADMIN_EMAIL;
  try {
    process.env.SUPER_ADMIN_EMAIL = 'admin@example.test';
    const { authenticateSuperAdmin } = require('../middleware/adminMiddleware');
    let statusCode = null;
    let nextCalled = false;
    const req = {
      user: { id: 'u-test', email: 'admin@example.test', role: 'owner', companyId: 1 },
      headers: {},
      ip: '127.0.0.1',
      method: 'GET',
      path: '/companies',
      originalUrl: '/api/v1/admin/companies',
    };
    const res = {
      status(code) { statusCode = code; return this; },
      json() { return this; },
    };
    authenticateSuperAdmin(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 403);
  } finally {
    if (prevEmail === undefined) delete process.env.SUPER_ADMIN_EMAIL; else process.env.SUPER_ADMIN_EMAIL = prevEmail;
  }

  const adminSrc = readFile('routes/admin.js');
  assert.match(adminSrc, /new_password\.length < 10/);
  assert.match(adminSrc, /token_revoked:\$\{id\}/);
});

// ── SEC-11: Non-enumerating check-email endpoint ─────────────────────────────
test('SEC-11: routes/auth.js /check-email does not query users table or return exists boolean', () => {
  const authSrc = readFile('routes/auth.js');
  const match = authSrc.match(/router\.post\("\/check-email"[\s\S]*?\}\);/);
  assert.ok(match, 'Expected /check-email route');
  assert.doesNotMatch(match[0], /SELECT id FROM users/);
  assert.doesNotMatch(match[0], /exists:/);
});

// ── SEC-12: Default JSON/urlencoded body limit reduced from 50mb ─────────────
test('SEC-12: server.js sets default JSON body limit to 5mb', () => {
  const serverSrc = readFile('server.js');
  assert.match(serverSrc, /DEFAULT_JSON_BODY_LIMIT\s*=\s*process\.env\.JSON_BODY_LIMIT\s*\|\|\s*'5mb'/);
  assert.doesNotMatch(serverSrc, /limit:\s*'50mb'/);
});

// ── SEC-13: Strict CORS, sanitized errors, and tenantContext 403 mismatch ────
test('SEC-13: CORS removes wildcard subdomain, invoices/health sanitize errors, tenantContext blocks mismatch', () => {
  const serverSrc = readFile('server.js');
  assert.doesNotMatch(serverSrc, /cleanOrigin\.endsWith\(["']\.prozync\.in["']\)/);
  assert.match(serverSrc, /Database connectivity check failed\./);

  const invSrc = readFile('routes/invoices.js');
  assert.doesNotMatch(invSrc, /return res\.status\(500\)\.json\(\{\s*error:\s*err\.message\s*\}\)/);

  const { setTenantContext } = require('../middleware/tenantContext');
  let statusCode = null;
  let nextCalled = false;
  const req = {
    user: { id: 'emp-a', role: 'employee', companyId: 100 },
    headers: { 'x-company-id': '200' },
    query: {},
    ip: '127.0.0.1',
    method: 'GET',
    path: '/jobs',
    originalUrl: '/api/v1/jobs',
  };
  const res = {
    status(code) { statusCode = code; return this; },
    json() { return this; },
  };
  setTenantContext(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 403);
});

// ── SEC-09b: seedSuperAdmin.js & check-superadmin-db.js contain no hardcoded passwords ──
test('SEC-09b: Super Admin seed & diagnostic scripts contain no hardcoded passwords and fail safely', async () => {
  const seedSrc = readFile('scripts/seedSuperAdmin.js');
  const checkSrc = readFile('scripts/check-superadmin-db.js');
  assert.doesNotMatch(seedSrc, /SUPER_ADMIN_PASSWORD\s*\|\|\s*['"]/);
  assert.doesNotMatch(checkSrc, /SUPER_ADMIN_PASSWORD\s*\|\|\s*['"]/);
  assert.doesNotMatch(checkSrc, /console\.log\([^)]*,\s*process\.env\.SUPER_ADMIN_PASSWORD\s*\)/i);
  assert.match(checkSrc, /Boolean\(process\.env\.SUPER_ADMIN_PASSWORD\)/);

  const prevPwd = process.env.SUPER_ADMIN_PASSWORD;
  try {
    delete process.env.SUPER_ADMIN_PASSWORD;
    const { seedSuperAdmin, isStrongPassword } = require('../scripts/seedSuperAdmin');
    assert.equal(isStrongPassword('short'), false);
    assert.equal(isStrongPassword('alllowercase123!'), false);
    assert.equal(isStrongPassword('SyntheticStr0ng!Pass'), true);
    const result = await seedSuperAdmin();
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'missing_or_weak_password');
  } finally {
    if (prevPwd === undefined) delete process.env.SUPER_ADMIN_PASSWORD; else process.env.SUPER_ADMIN_PASSWORD = prevPwd;
  }
});

// ── SEC-03b & SEC-05b: Customer logout Redis revocation & messages/proofOfWork query tokens ──
test('SEC-03b & SEC-05b: customer logout sets Redis revocation keys; messages and proofOfWork drop ?token=', () => {
  const custAuthSrc = readFile('routes/customer/auth.js');
  assert.match(custAuthSrc, /const\s*\{\s*redisClient\s*\}\s*=\s*require\(['"]\.\.\/\.\.\/utils\/redis['"]\)/);
  assert.match(custAuthSrc, /customer_token_revoked:\$\{row\.customer_id\}/);
  assert.match(custAuthSrc, /revoked_sid:\$\{row\.token_family\}/);

  const msgSrc = readFile('routes/messages.js');
  assert.doesNotMatch(msgSrc, /authenticateMediaRequest[\s\S]{0,200}req\.query\?\.token/);

  const powSrc = readFile('routes/proofOfWork.js');
  assert.doesNotMatch(powSrc, /function resolveCaller[\s\S]{0,400}req\.query\?\.token/);
});

// ── RedisRateLimitStore: shared Redis + bounded fallback on outage ───────────
test('RedisRateLimitStore increments via Redis when ready and falls back safely when Redis is down', async () => {
  const { RedisRateLimitStore } = require('../utils/redisRateLimitStore');
  const backing = new Map();
  const mockRedis = {
    status: 'ready',
    async incr(k) {
      const next = (backing.get(k) || 0) + 1;
      backing.set(k, next);
      return next;
    },
    async pexpire() { return 1; },
    async pttl() { return 60000; },
    async decr(k) {
      const next = Math.max(0, (backing.get(k) || 0) - 1);
      backing.set(k, next);
      return next;
    },
    async del(k) { backing.delete(k); return 1; },
  };
  const store = new RedisRateLimitStore({ redisClient: mockRedis, prefix: 'rl:test:', maxLocalKeys: 2 });
  store.init({ windowMs: 60000 });
  const r1 = await store.increment('ip-1');
  const r2 = await store.increment('ip-1');
  assert.equal(r1.totalHits, 1);
  assert.equal(r2.totalHits, 2);
  await store.resetKey('ip-1');
  assert.equal(backing.size, 0);

  // Redis down → bounded local fallback still counts hits
  mockRedis.status = 'end';
  const f1 = await store.increment('ip-2');
  const f2 = await store.increment('ip-2');
  assert.equal(f1.totalHits, 1);
  assert.equal(f2.totalHits, 2);

  const serverSrc = readFile('server.js');
  assert.match(serverSrc, /RedisRateLimitStore/);
  assert.match(serverSrc, /createRateLimitStore\("rl:auth:"\)/);
  assert.match(serverSrc, /createRateLimitStore\("rl:otp:"\)/);
});

// ── Customer OAuth onboarding HttpOnly cookie (no ?token= in URL) ────────────
test('Customer OAuth onboarding uses HttpOnly cookie instead of URL query token', () => {
  const authSrc = readFile('routes/auth.js');
  assert.doesNotMatch(authSrc, /\/onboarding\?token=/);
  assert.match(authSrc, /customer_onboarding_token/);

  const custAuthSrc = readFile('routes/customer/auth.js');
  assert.match(custAuthSrc, /req\.cookies\?\.customer_onboarding_token/);
  assert.match(custAuthSrc, /clearCookie\('customer_onboarding_token'/);

  const frontendOnboarding = fs.readFileSync(
    path.resolve(ROOT, '..', 'SmartERP-Frontend', 'app', 'customer', 'onboarding', 'page.tsx'),
    'utf8'
  );
  assert.doesNotMatch(frontendOnboarding, /searchParams\.get\('token'\)/);
});

// ── Cloudinary authenticated migration URL parser ────────────────────────────
test('migrate_cloudinary_authenticated parses public image and raw URLs safely', () => {
  const { parsePublicUploadUrl } = require('../scripts/migrate_cloudinary_authenticated');
  const img = parsePublicUploadUrl('https://res.cloudinary.com/demo/image/upload/v123456/smarterp/documents/1/doc_abc.png');
  assert.deepEqual(img, {
    resourceType: 'image',
    publicId: 'smarterp/documents/1/doc_abc',
    publicIdWithExt: 'smarterp/documents/1/doc_abc.png',
  });
  const raw = parsePublicUploadUrl('https://res.cloudinary.com/demo/raw/upload/v999/smarterp/documents/1/doc_xyz.pdf');
  assert.deepEqual(raw, {
    resourceType: 'raw',
    publicId: 'smarterp/documents/1/doc_xyz.pdf',
    publicIdWithExt: 'smarterp/documents/1/doc_xyz.pdf',
  });
  assert.equal(parsePublicUploadUrl('https://res.cloudinary.com/demo/image/authenticated/v1/doc.png'), null);
});

// ── Invoice opaque hashed download credentials (no JWTs in URLs) ─────────────
test('invoiceDownloadToken stores only SHA-256 hash, binds tenant/invoice, revokes, and fails closed', async () => {
  const {
    createInvoiceDownloadToken,
    resolveInvoiceDownloadToken,
    verifyInvoiceDownloadToken,
    revokeInvoiceDownloadToken,
    hashDownloadToken,
  } = require('../utils/invoiceDownloadToken');

  const store = new Map();
  const mockRedis = {
    status: 'ready',
    async set(k, v) { store.set(k, v); return 'OK'; },
    async get(k) { return store.get(k) || null; },
    async del(k) { return store.delete(k) ? 1 : 0; },
  };

  const token = await createInvoiceDownloadToken({
    redisClient: mockRedis,
    invoiceId: 'inv-100',
    companyId: 42,
  });

  // Raw token is never stored as key or value
  const keys = [...store.keys()];
  const vals = [...store.values()];
  assert.equal(keys.length, 1);
  assert.ok(!keys[0].includes(token));
  assert.ok(!vals[0].includes(token));
  assert.equal(keys[0], `invoice_dl:${hashDownloadToken(token)}`);

  // Valid match
  assert.equal(
    await verifyInvoiceDownloadToken({ redisClient: mockRedis, rawToken: token, invoice: { id: 'inv-100', company_id: 42 } }),
    true
  );
  // Cross-tenant rejected
  assert.equal(
    await verifyInvoiceDownloadToken({ redisClient: mockRedis, rawToken: token, invoice: { id: 'inv-100', company_id: 99 } }),
    false
  );
  // Cross-invoice rejected
  assert.equal(
    await verifyInvoiceDownloadToken({ redisClient: mockRedis, rawToken: token, invoice: { id: 'inv-200', company_id: 42 } }),
    false
  );
  // Malformed token rejected
  assert.equal(
    await resolveInvoiceDownloadToken({ redisClient: mockRedis, rawToken: 'eyJhbGciOi.malformed.jwt' }),
    null
  );
  // Revocation works
  assert.equal(await revokeInvoiceDownloadToken({ redisClient: mockRedis, rawToken: token }), true);
  assert.equal(
    await verifyInvoiceDownloadToken({ redisClient: mockRedis, rawToken: token, invoice: { id: 'inv-100', company_id: 42 } }),
    false
  );
  // Redis unavailable fails closed
  mockRedis.status = 'end';
  await assert.rejects(
    () => createInvoiceDownloadToken({ redisClient: mockRedis, invoiceId: 'inv-100', companyId: 42 }),
    (err) => err.code === 'DOWNLOAD_TOKEN_STORE_UNAVAILABLE'
  );
  assert.equal(await resolveInvoiceDownloadToken({ redisClient: mockRedis, rawToken: token }), null);

  const invSrc = readFile('routes/invoices.js');
  assert.match(invSrc, /createInvoiceDownloadToken/);
  assert.match(invSrc, /resolveInvoiceDownloadToken/);
  assert.doesNotMatch(invSrc, /generateInvoiceToken\(invoice\.id,\s*invoice\.company_id,\s*'30d'\)/);
});

// ── REV-01..REV-05 regression tests ──────────────────────────────────────────
test('REV-01, REV-02 & REV-04: invoice PDF token scope, immediate ID check, reissue revocation, track actor derivation, and rotation helper', async () => {
  const {
    createInvoiceDownloadToken,
    verifyInvoiceDownloadToken,
    revokeAllInvoiceDownloadTokens,
  } = require('../utils/invoiceDownloadToken');

  const kv = new Map();
  const sets = new Map();
  const mockRedis = {
    status: 'ready',
    async set(k, v) { kv.set(k, v); return 'OK'; },
    async get(k) { return kv.get(k) || null; },
    async del(k) { return (kv.delete(k) || sets.delete(k)) ? 1 : 0; },
    async sadd(k, member) {
      if (!sets.has(k)) sets.set(k, new Set());
      sets.get(k).add(member);
      return 1;
    },
    async smembers(k) { return sets.has(k) ? [...sets.get(k)] : []; },
    async expire() { return 1; },
  };

  const t1 = await createInvoiceDownloadToken({ redisClient: mockRedis, invoiceId: 'inv-1', companyId: 7 });
  const t2 = await createInvoiceDownloadToken({ redisClient: mockRedis, invoiceId: 'inv-1', companyId: 7 });
  assert.equal(await verifyInvoiceDownloadToken({ redisClient: mockRedis, rawToken: t1, invoice: { id: 'inv-1', company_id: 7 } }), true);
  assert.equal(await verifyInvoiceDownloadToken({ redisClient: mockRedis, rawToken: t2, invoice: { id: 'inv-1', company_id: 7 } }), true);

  // Reissue revokes all active download tokens for the superseded invoice
  const revokedCount = await revokeAllInvoiceDownloadTokens({ redisClient: mockRedis, companyId: 7, invoiceId: 'inv-1' });
  assert.equal(revokedCount, 2);
  assert.equal(await verifyInvoiceDownloadToken({ redisClient: mockRedis, rawToken: t1, invoice: { id: 'inv-1', company_id: 7 } }), false);
  assert.equal(await verifyInvoiceDownloadToken({ redisClient: mockRedis, rawToken: t2, invoice: { id: 'inv-1', company_id: 7 } }), false);

  const invSrc = readFile('routes/invoices.js');
  // REV-01: PDF download grant restricted to GET /:id/pdf + no spoofed track actor
  assert.match(invSrc, /function isPdfDownloadRequest/);
  assert.match(invSrc, /if \(!isPdfDownloadRequest\(req\)\)[\s\S]{0,160}403/);
  assert.doesNotMatch(invSrc, /const \{ actionType, performedByType, performedById, performedByName \} = req\.body/);
  // REV-02: immediate invoice ID check + no legacy generateInvoiceToken + reissue revocation
  assert.match(invSrc, /String\(req\.params\.id\) !== grant\.invoiceId/);
  assert.doesNotMatch(invSrc, /function generateInvoiceToken/);
  assert.match(invSrc, /revokeAllInvoiceDownloadTokens\(\{ redisClient, companyId, invoiceId: parentInvoiceId \}\)/);
  // REV-04: secret-rotation helper used in employee production PDF guard
  assert.doesNotMatch(invSrc, /jwt\.verify\(sessionToken, process\.env\.JWT_SECRET\)/);
  assert.match(invSrc, /const session = sessionToken \? verifyAnyInvoiceToken\(sessionToken\) : null;/);
});

test('REV-03 & REV-05: customer access-cookie-only logout revokes in Redis; login uses hashed bounded fallback', () => {
  const custAuthSrc = readFile('routes/customer/auth.js');
  assert.match(custAuthSrc, /if \(!revokedCustomerId\)/);
  assert.match(custAuthSrc, /req\.cookies\['customer_access_token'\]/);
  assert.match(custAuthSrc, /clearCookie\('customer_onboarding_token'/);

  const authSrc = readFile('routes/auth.js');
  assert.match(authSrc, /accKeyHash = crypto\.createHash\('sha256'\)\.update\(identifier\)\.digest\('hex'\)/);
  assert.match(authSrc, /_localLoginThrottleMap/);
  assert.match(authSrc, /MAX_LOCAL_LOGIN_KEYS = 5000/);
  assert.match(authSrc, /NOT equivalent to shared distributed enforcement/);
});

// ── DB TLS CA configuration tests (SEC-08) ───────────────────────────────────
test('db-base resolveSsl enforces rejectUnauthorized: true and validates DB_SSL_CA / DB_SSL_CA_PATH', () => {
  const os = require('node:os');
  const { resolveSsl } = require('../db-base');
  const fakePem = '-----BEGIN CERTIFICATE-----\nMIIBFAKECERTDATA\n-----END CERTIFICATE-----';

  // Cloud default preserves rejectUnauthorized: true
  assert.deepEqual(
    resolveSsl({ DATABASE_URL: 'postgresql://u:p@pooler.supabase.com:6543/postgres' }),
    { rejectUnauthorized: true }
  );

  // Inline DB_SSL_CA supports escaped newlines and preserves rejectUnauthorized: true
  const inlineSsl = resolveSsl({
    DATABASE_URL: 'postgresql://u:p@pooler.supabase.com:6543/postgres',
    DB_SSL_CA: fakePem.replace(/\n/g, '\\n'),
  });
  assert.equal(inlineSsl.rejectUnauthorized, true);
  assert.equal(inlineSsl.ca, fakePem);

  // DB_SSL_CA_PATH loads PEM file and preserves rejectUnauthorized: true
  const tmpCaPath = path.join(os.tmpdir(), `smarterp-ca-test-${Date.now()}.pem`);
  fs.writeFileSync(tmpCaPath, fakePem, 'utf8');
  try {
    const fileSsl = resolveSsl({
      DATABASE_URL: 'postgresql://u:p@pooler.supabase.com:6543/postgres',
      DB_SSL_CA_PATH: tmpCaPath,
    });
    assert.equal(fileSsl.rejectUnauthorized, true);
    assert.equal(fileSsl.ca, fakePem);
  } finally {
    fs.unlinkSync(tmpCaPath);
  }

  // Invalid inline CA throws clear non-secret error
  assert.throws(
    () => resolveSsl({ DATABASE_URL: 'postgresql://u:p@pooler.supabase.com:6543/postgres', DB_SSL_CA: 'not-a-cert' }),
    /Invalid DB_SSL_CA configuration/
  );

  // Unreadable CA path throws clear non-secret error
  assert.throws(
    () => resolveSsl({ DATABASE_URL: 'postgresql://u:p@pooler.supabase.com:6543/postgres', DB_SSL_CA_PATH: path.join(os.tmpdir(), 'does-not-exist-ca.pem') }),
    /Invalid DB_SSL_CA_PATH configuration/
  );

  // Local dev without SSL stays supported
  assert.equal(resolveSsl({ DATABASE_URL: 'postgresql://u:p@localhost:5432/smarterp' }), false);
});
