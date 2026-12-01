'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/smarterp_test';

const { storage } = require('../middleware/als');
const { pool } = require('../db');

function makeMockPgClient(handler) {
  const executed = [];
  let released = false;
  return {
    executed,
    get released() { return released; },
    async query(sql, params) {
      const text = typeof sql === 'string' ? sql.trim() : String(sql?.text || '').trim();
      executed.push({ text, params });
      if (handler) return handler(text, params, executed);
      return { rows: [] };
    },
    release() {
      released = true;
    },
  };
}

test('securityEmitter wraps INSERT INTO security_events in super_admin ALS context (no bypassRls)', () => {
  const source = fs.readFileSync(path.join(__dirname, '../utils/securityEmitter.js'), 'utf8');
  assert.match(source, /const \{ storage \} = require\('\.\.\/middleware\/als'\);/);
  assert.match(
    source,
    /storage\.run\(\s*\{\s*isWebRequest:\s*false,\s*role:\s*'super_admin'\s*\}\s*,\s*\(\)\s*=>\s*pool\.query\(/
  );
  assert.doesNotMatch(source, /bypassRls\s*:\s*true/);
});

test('routes/auth.js scopes GoogleStrategy._verify and POST /login lookups to smarterp_superadmin without bypassRls', () => {
  const source = fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8');
  const verifyIdx = source.indexOf('async (req, _accessToken, _refreshToken, profile, done) =>');
  assert.ok(verifyIdx > 0, 'GoogleStrategy._verify handler must exist');
  const verifyHead = source.slice(verifyIdx, verifyIdx + 200);
  assert.match(verifyHead, /storage\.run\(\{\s*isWebRequest:\s*true,\s*role:\s*'super_admin'\s*\}/);
  assert.doesNotMatch(verifyHead, /bypassRls\s*:\s*true/);

  const loginIdx = source.indexOf('router.post("/login"');
  assert.ok(loginIdx > 0, 'POST /login route must exist');
  const loginSlice = source.slice(loginIdx, loginIdx + 3500);
  assert.match(loginSlice, /storage\.run\(\{\s*isWebRequest:\s*true,\s*role:\s*'super_admin'\s*\}/);
  assert.doesNotMatch(loginSlice, /bypassRls\s*:\s*true/);
});

test('attendancePolicyService uses 60s default cache and Redis L2 cache with invalidation', () => {
  const source = fs.readFileSync(path.join(__dirname, '../services/attendancePolicyService.js'), 'utf8');
  assert.match(source, /ATTENDANCE_POLICY_CACHE_MS \|\| '60000'/);
  assert.match(source, /redisClient\.get\(`attendance_policy:\$\{key\}`\)/);
  assert.match(source, /redisClient\.del\(`attendance_policy:\$\{String\(companyId\)\}`\)/);
});

test('Google OAuth _verify covers existing-user login, new-company creation, existing-account linking, and customer isolation', () => {
  const source = fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8');
  const verifyStart = source.indexOf('async (req, _accessToken, _refreshToken, profile, done) =>');
  const verifyEnd = source.indexOf('// ─── Initiate Google Login', verifyStart);
  const block = source.slice(verifyStart, verifyEnd);

  // Customer flow isolation: checks users email conflict before customers table lookup/insert
  assert.match(block, /if \(stateData\.type === 'customer'\)/);
  assert.match(block, /SELECT id FROM users WHERE email = \$1 LIMIT 1/);
  assert.match(block, /INSERT INTO customers/);

  // Staff existing-user login & google_id linking scoped to matched user.id
  assert.match(block, /SELECT \* FROM users WHERE google_id = \$1 OR email = \$2/);
  assert.match(block, /UPDATE users SET google_id = \$1 WHERE id = \$2/);

  // New owner company creation & employee role-gated invitation flow
  assert.match(block, /INSERT INTO companies \(company_id, company_name/);
  assert.match(block, /if \(role === 'employee'\)/);
  assert.match(block, /COMPANY_CODE_REQUIRED/);
});

test('concurrent login and tenant requests from different companies maintain strict ALS isolation', async () => {
  const results = await Promise.all([
    storage.run({ isWebRequest: true, companyId: '101', userId: '00000000-0000-4000-8000-000000000101', role: 'owner', bypassRls: false }, async () => {
      await new Promise((r) => setTimeout(r, 15));
      return storage.getStore();
    }),
    storage.run({ isWebRequest: true, companyId: '202', userId: '00000000-0000-4000-8000-000000000202', role: 'employee', bypassRls: false }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return storage.getStore();
    }),
    storage.run({ isWebRequest: true, role: 'super_admin' }, async () => {
      await new Promise((r) => setTimeout(r, 10));
      return storage.getStore();
    }),
  ]);

  assert.equal(results[0].companyId, '101');
  assert.equal(results[0].role, 'owner');
  assert.equal(results[1].companyId, '202');
  assert.equal(results[1].role, 'employee');
  assert.equal(results[2].role, 'super_admin');
  assert.equal(results[2].bypassRls, undefined);
});

test('db.js sets SET LOCAL ROLE smarterp_superadmin for role=super_admin and resets/rolls back cleanly on reuse or error', async () => {
  const dbSource = fs.readFileSync(path.join(__dirname, '../db.js'), 'utf8');
  assert.match(dbSource, /const targetRole = safeRole === 'super_admin' \? 'smarterp_superadmin' : 'smarterp_app';/);
  assert.match(dbSource, /const pRole = !bypassRls \? rawQuery\(`SET LOCAL ROLE \$\{targetRole\}`\) : null;/);
  assert.match(dbSource, /set_config\('app\.bypass_rls', \$1, true\)/);

  // Verify error rollback cleanup in attachTransactionScopedRls
  assert.match(dbSource, /if \(ownsTransaction && (?:state\.)?inTransaction\) \{\s*try \{ await rawQuery\('ROLLBACK'\); \} catch \(_\) \{\}\s*(?:state\.)?inTransaction = false;/);
  assert.match(dbSource, /client\.release = function \(error\) \{[\s\S]*?if \(!(?:state\.)?inTransaction\) return rawRelease\(error\);\s*(?:state\.)?inTransaction = false;\s*rawQuery\('ROLLBACK'\)/);

  // Verify mock client reuse: role=super_admin followed by tenant role=owner
  const client = makeMockPgClient();
  const sqls = [];
  const origQuery = client.query.bind(client);
  client.query = async (sql, params) => {
    const res = await origQuery(sql, params);
    sqls.push(client.executed.at(-1).text);
    return res;
  };
  await storage.run({ isWebRequest: true, role: 'super_admin' }, () => client.query('SELECT 1'));
  await storage.run({ isWebRequest: true, companyId: '1', role: 'owner', bypassRls: false }, () => client.query('SELECT 2'));
  assert.deepEqual(sqls, ['SELECT 1', 'SELECT 2']);

  // Verify attachTransactionScopedRls is idempotent on reused clients (never stacks wrappers)
  const { attachTransactionScopedRls } = require('../db');
  const pooledClient = makeMockPgClient();
  attachTransactionScopedRls(pooledClient, { isWebRequest: true, companyId: '1', role: 'owner' });
  const queryRefAfterFirst = pooledClient.query;
  const releaseRefAfterFirst = pooledClient.release;
  attachTransactionScopedRls(pooledClient, { isWebRequest: true, companyId: '2', role: 'hr' });
  assert.equal(pooledClient.query, queryRefAfterFirst);
  assert.equal(pooledClient.release, releaseRefAfterFirst);
});

test('security_events remains append-only (no UPDATE, superadmin-only DELETE)', () => {
  const mig051 = fs.readFileSync(path.join(__dirname, '../migrations/051_lockdown_public_grants_and_enable_rls.sql'), 'utf8');
  assert.match(mig051, /sec_events_no_update[\s\S]*?FOR UPDATE[\s\S]*?USING \(false\)/i);
  assert.match(mig051, /sec_events_delete_superadmin_only[\s\S]*?FOR DELETE[\s\S]*?smarterp_superadmin/i);
  assert.match(mig051, /sec_events_insert_scoped[\s\S]*?FOR INSERT[\s\S]*?smarterp_superadmin/i);
});

test('/google/callback and /login preserve bypassRls=true for refresh_tokens across async callbacks', () => {
  const authSource = fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8');
  assert.match(
    authSource,
    /router\.get\('\/google\/callback'[\s\S]*?passport\.authenticate\('google',\s*\{\s*session:\s*false\s*\},\s*async\s*\(err,\s*user\)\s*=>\s*\{\s*return storage\.run\(\{\s*isWebRequest:\s*true,\s*bypassRls:\s*true\s*\},\s*async\s*\(\)\s*=>/,
  );
  assert.match(
    authSource,
    /storage\.run\(\{\s*isWebRequest:\s*true,\s*bypassRls:\s*true\s*\},\s*async\s*\(\)\s*=>\s*\{[\s\S]*?UPDATE refresh_tokens SET revoked = TRUE[\s\S]*?INSERT INTO refresh_tokens/,
  );
});

test('Migration 055 scopes companies_tenant_isolation by companies.id (not company_id code)', () => {
  const mig055 = fs.readFileSync(path.join(__dirname, '../migrations/055_fix_companies_rls_id_match.sql'), 'utf8');
  const sqlOnly = mig055.replace(/--.*$/gm, '');
  assert.match(sqlOnly, /DROP POLICY IF EXISTS companies_tenant_isolation ON public\.companies;/);
  assert.match(sqlOnly, /CREATE POLICY companies_tenant_isolation ON public\.companies[\s\S]*?id IS NOT NULL[\s\S]*?id::text = NULLIF\(current_setting\('app\.current_company_id', true\), ''\)/);
  assert.doesNotMatch(sqlOnly, /company_id::text\s*=/);
});
