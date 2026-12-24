'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const express = require('express');

function route(name, pool) {
  const filename = path.join(__dirname, '..', 'routes', name + '.js');
  delete require.cache[filename];
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === filename) {
      if (request === '../db') return { pool };
      if (request === '../middleware/authMiddleware') return { authenticateToken(req, res, next) {
        const role = req.get('x-test-role');
        if (!role) return res.status(401).json({ message: 'Unauthorized' });
        req.user = { role, id: 'staff-1', companyId: req.get('x-test-company') };
        next();
      } };
      if (request === '../middleware/cache') return { cacheMiddleware: () => (_req, _res, next) => next() };
      if (request === '../services/attendancePolicyService') return {
        getCompanyPolicy: async () => ({ timezone: 'Asia/Kolkata' }),
        localDate: () => '2026-12-24',
      };
      if (request === '../utils/logger') return { error() {}, business() {} };
      if (request === '../helpers/evaluateAutomations') return { SUPPORTED_AUTOMATION_ACTIONS: [] };
      if (request === '../helpers/eventBus') return { emitSystemEvent: async () => {} };
    }
    return original.call(this, request, parent, isMain);
  };
  try { return require(filename); } finally { Module._load = original; }
}

async function fixture(t) {
  const calls = [];
  let fail = () => false;
  let returnRows = () => [];
  const pool = { async query(sql, params) {
    calls.push({ sql, params });
    if (fail(sql)) throw Object.assign(new Error('sensitive db error'), { code: 'TEST_QUERY_ERROR' });
    return { rows: returnRows(sql, params) };
  } };
  const app = express();
  app.use('/api/search', route('enterpriseSearch', pool));
  app.use('/api/customers', route('customers', pool));
  app.use('/api/dashboard', route('dashboard', pool));
  app.use('/api/automation-center', route('automationCenter', pool));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = async (endpoint, role = 'owner', company = 'tenant-A') => {
    const headers = {};
    if (role) headers['x-test-role'] = role;
    if (company) headers['x-test-company'] = company;
    const result = await fetch(base + endpoint, { headers });
    return { status: result.status, body: await result.json(), cache: result.headers.get('cache-control') };
  };
  return { calls, get, setFail(fn) { fail = fn; }, setRows(fn) { returnRows = fn; } };
}

test('owner-only business records and directory reject other roles before database access', async t => {
  const f = await fixture(t);
  for (const endpoint of ['/api/search/global?q=abc', '/api/customers/directory', '/api/dashboard/owner/action-center', '/api/dashboard/owner/recent-activity', '/api/automation-center']) {
    for (const role of ['employee', 'customer', 'hr']) assert.equal((await f.get(endpoint, role)).status, 403);
    assert.equal((await f.get(endpoint, 'owner', '')).status, 401);
    assert.equal((await f.get(endpoint, '')).status, 401);
  }
  assert.equal(f.calls.length, 0);
});

test('global search validates inputs; uses only authenticated tenant with literal, bounded query', async t => {
  const f = await fixture(t);
  assert.equal((await f.get('/api/search/global?q[x]=test')).status, 400);
  assert.equal((await f.get('/api/search/global?q=' + 'a'.repeat(101))).status, 400);
  assert.deepEqual((await f.get('/api/search/global?q=a')).body.results, []);
  assert.equal(f.calls.length, 0);
  f.setRows((sql, params) => [{ id: params[0] + '/1', title: 'Example', subtitle: 'Record' }]);
  const found = await f.get('/api/search/global?q=%25_', 'owner', 'tenant-A');
  assert.equal(found.status, 200);
  assert.match(found.cache, /no-store/);
  assert.equal(found.body.results.length, 6);
  assert.deepEqual(found.body.unavailable, []);
  assert.equal(f.calls.length, 6);
  for (const call of f.calls) {
    assert.match(call.sql, /company_id::text = \$1/);
    assert.match(call.sql, /LIMIT 5/);
    assert.deepEqual(call.params, ['tenant-A', '%\\%\\_%']);
  }
  const byCategory = Object.fromEntries(found.body.results.map(r => [r.category, r.url]));
  assert.equal(byCategory.job, '/owner/jobs/tenant-A%2F1');
  assert.equal(byCategory.customer, '/owner/customers?id=tenant-A%2F1');
  assert.equal(byCategory.invoice, '/owner/finance/invoices?tab=invoices&invoice=tenant-A%2F1');
  const second = await f.get('/api/search/global?q=abc', 'admin', 'tenant-B');
  assert.equal(second.status, 200);
  assert.ok(second.body.results.every(r => r.id.startsWith('tenant-B')));
  assert.ok(f.calls.slice(6).every(c => c.params[0] === 'tenant-B'));
});

test('search surfaces partial outages and fails when every category is unavailable', async t => {
  const f = await fixture(t);
  f.setFail(sql => sql.includes('FROM invoices'));
  let response = await f.get('/api/search/global?q=abc');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.unavailable, ['invoice']);
  f.setFail(() => true);
  response = await f.get('/api/search/global?q=abc');
  assert.equal(response.status, 503);
  assert.doesNotMatch(JSON.stringify(response.body), /sensitive db error/);
});

test('customer directory paginates rather than silently truncating and filters exact tenant record', async t => {
  const f = await fixture(t);
  assert.equal((await f.get('/api/customers/directory?page=0')).status, 400);
  assert.equal((await f.get('/api/customers/directory?q[x]=abc')).status, 400);
  assert.equal(f.calls.length, 0);
  f.setRows(() => Array.from({ length: 26 }, (_, id) => ({ id })));
  const response = await f.get('/api/customers/directory?page=2&q=abc');
  assert.equal(response.status, 200);
  assert.equal(response.body.customers.length, 25);
  assert.equal(response.body.hasMore, true);
  assert.deepEqual(f.calls[0].params, ['tenant-A', '%abc%', 26, 25]);
  f.setRows(() => []);
  const exact = await f.get('/api/customers/directory?id=record-B', 'owner', 'tenant-A');
  assert.deepEqual(exact.body.customers, []);
  assert.match(f.calls[1].sql, /company_id::text = \$1 AND is_deleted IS NOT TRUE AND id::text = \$2/);
  assert.deepEqual(f.calls[1].params, ['tenant-A', 'record-B', 26, 0]);
});

test('action center distinguishes zero from unavailable and counts real eligible records', async t => {
  const f = await fixture(t);
  f.setFail(sql => sql.includes('FROM inventory_items'));
  f.setRows(sql => sql.includes('FROM invoices') ? [{ id: 'invoice-1', title: 'INV-1', total: 9 }] : []);
  const response = await f.get('/api/dashboard/owner/action-center');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.groups.unassignedJobs, { count: 0, records: [] });
  assert.deepEqual(response.body.groups.lowStock, { count: null, records: [] });
  assert.deepEqual(response.body.groups.overdueInvoices, { count: 9, records: [{ id: 'invoice-1', title: 'INV-1' }] });
  assert.ok(f.calls.every(c => c.params[0] === 'tenant-A'));
  const invoice = f.calls.find(c => c.sql.includes('FROM invoices'));
  assert.match(invoice.sql, /is_latest = TRUE/);
  assert.match(invoice.sql, /amount_due > 0 AND due_date < \$2::date/);
  assert.deepEqual(invoice.params, ['tenant-A', '2026-12-24']);
});

test('owner activity requires both account and company scope for notifications', async t => {
  const f = await fixture(t);
  f.setRows(() => [{ id: 'event', title: 'Event', message: 'test' }]);
  const response = await f.get('/api/dashboard/owner/recent-activity');
  assert.equal(response.status, 200);
  assert.match(f.calls[0].sql, /company_id::text = \$2::text AND \(user_id = \$1 OR user_id IS NULL\)/);
  assert.deepEqual(f.calls[0].params, ['staff-1', 'tenant-A']);
});
test('search rate limit is bounded per authenticated tenant/account', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 60; i++) {
    assert.equal((await f.get('/api/search/global?q=x')).status, 200);
  }
  assert.equal((await f.get('/api/search/global?q=x')).status, 429);
  assert.equal((await f.get('/api/search/global?q=x', 'owner', 'tenant-B')).status, 200);
  assert.equal(f.calls.length, 0);
});
