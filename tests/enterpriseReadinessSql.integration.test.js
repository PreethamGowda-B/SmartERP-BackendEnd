'use strict';
// Optional isolated PostgreSQL-WASM test. Install @electric-sql/pglite outside
// this checkout and set SMARTERP_TEST_PGLITE_MODULE to the package directory.
// Never reads a database URL or connects to the application's database.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const express = require('express');

const modulePath = process.env.SMARTERP_TEST_PGLITE_MODULE;
test('real SQL against disposable two-tenant PostgreSQL fixtures', { skip: !modulePath }, async t => {
  const { PGlite } = require(modulePath);
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(
    "CREATE TABLE customers (id text PRIMARY KEY, company_id text, name text, email text, phone text, is_deleted boolean, created_at timestamp);" +
    "CREATE TABLE users (id text PRIMARY KEY, company_id text, name text, email text, role text, is_deleted boolean);" +
    "CREATE TABLE customer_machines (id text PRIMARY KEY, company_id text, machine_name text, serial_number text, make text, model text, controller_type text);" +
    "CREATE TABLE jobs (id text PRIMARY KEY, company_id text, title text, status text, source text, approval_status text, alarm_code text, description text, created_at timestamp, priority text, assigned_to text, assigned_employee_id text, accepted_by text);" +
    "CREATE TABLE service_quotations (id text PRIMARY KEY, company_id text, title text, quotation_number text, created_at timestamp);" +
    "CREATE TABLE invoices (id text PRIMARY KEY, company_id text, is_latest boolean, invoice_number text, customer_name text, created_at timestamp, status text, amount_due numeric, due_date date);" +
    "CREATE TABLE inventory_items (id text PRIMARY KEY, company_id text, name text, is_deleted boolean, quantity numeric, min_quantity numeric,reserved_quantity numeric NOT NULL DEFAULT 0);" +
    "INSERT INTO customers VALUES ('cust-a','A','Acme A','a@example.test','111',false,now()),('cust-b','B','Acme B','b@example.test','222',false,now()),('cust-deleted','A','Acme deleted','old@example.test','333',true,now()),('cust-literal','A','Acme %_ literal',null,null,false,now());" +
    "INSERT INTO users VALUES ('emp-a','A','Acme engineer','eng@example.test','employee',false),('emp-b','B','Acme engineer B','beng@example.test','employee',false),('emp-deleted','A','Acme deleted engineer',null,'employee',true);" +
    "INSERT INTO customer_machines VALUES ('machine-a','A','Acme machine','01','OEM','M1','Controller'),('machine-b','B','Acme machine B','02','OEM','M2','Controller');" +
    "INSERT INTO jobs VALUES ('job-a','A','Acme service','open',null,null,'A01','Repair',now(),'urgent',null,null,null),('job-assigned','A','Assigned Acme','in_progress',null,null,null,'Repair',now(),'medium','emp-a',null,null),('job-customer-pending','A','Acme pending','open','customer','pending',null,'Repair',now(),'high',null,null,null),('job-complete','A','Acme completed','completed',null,null,null,'Repair',now(),'critical',null,null,null),('job-b','B','Acme service B','open',null,null,null,'Repair',now(),'urgent',null,null,null);" +
    "INSERT INTO service_quotations VALUES ('quote-a','A','Acme quote','QA',now()),('quote-b','B','Acme quote B','QB',now());" +
    "INSERT INTO invoices VALUES ('invoice-a','A',true,'Acme INV-1','Acme A',now(),'issued',500,'2026-12-01'),('invoice-draft','A',true,'Acme draft','Acme A',now(),'draft',500,'2026-12-01'),('invoice-old','A',false,'Acme old version','Acme A',now(),'issued',500,'2026-12-01'),('invoice-paid','A',true,'Acme paid','Acme A',now(),'paid',0,'2026-12-01'),('invoice-today','A',true,'Acme today','Acme A',now(),'sent',200,'2026-12-24'),('invoice-b','B',true,'Acme INV-2','Acme B',now(),'issued',500,'2026-12-01');" +
    "INSERT INTO inventory_items VALUES ('stock-a','A','Part A',false,1,5),('stock-full','A','Part full',false,5,5),('stock-deleted','A','Old part',true,1,5),('stock-b','B','Part B',false,0,5);"
  );

  // Real SQL engine, mocked authentication only. Tests deliberately do not
  // install synthetic RLS policies: tenant filters must protect on their own.
  const pool = { query: (sql, params) => db.query(sql, params) };
  function route(name) {
    const filename = path.join(__dirname, '..', 'routes', name + '.js');
    delete require.cache[filename];
    const original = Module._load;
    Module._load = function(request, parent, isMain) {
      if (parent?.filename === filename) {
        if (request === '../db') return { pool };
        if (request === '../middleware/authMiddleware') return { authenticateToken(req, _res, next) { req.user = { role: 'owner', id: 'owner-1', companyId: req.get('x-fixture-tenant') }; next(); } };
        if (request === '../middleware/cache') return { cacheMiddleware: () => (_req, _res, next) => next() };
        if (request === '../services/attendancePolicyService') return { getCompanyPolicy: async () => ({ timezone: 'Asia/Kolkata' }), localDate: () => '2026-12-24' };
        if (request === '../utils/logger') return { error() {}, business() {} };
      }
      return original.call(this, request, parent, isMain);
    };
    try { return require(filename); } finally { Module._load = original; }
  }
  const app = express();
  app.use('/api/search', route('enterpriseSearch'));
  app.use('/api/customers', route('customers'));
  app.use('/api/dashboard', route('dashboard'));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function get(endpoint, tenant = 'A') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + endpoint, { headers: { 'x-fixture-tenant': tenant } });
    assert.equal(response.status, 200);
    return response.json();
  }
  const search = await get('/api/search/global?q=Acme');
  assert.deepEqual(search.unavailable, [], 'all six SQL categories execute successfully');
  assert.deepEqual([...new Set(search.results.map(r => r.category))].sort(), ['customer','employee','invoice','job','machine','quotation']);
  assert.ok(search.results.every(r => !['cust-b','emp-b','machine-b','job-b','quote-b','invoice-b','cust-deleted','emp-deleted','job-customer-pending','invoice-old'].includes(r.id)));
  const b = await get('/api/search/global?q=Acme', 'B');
  assert.equal(b.results.length, 6);
  assert.ok(b.results.every(r => r.id.endsWith('-b')));
  const wildcard = await get('/api/search/global?q=%25_');
  assert.deepEqual(wildcard.results.map(r => r.id), ['cust-literal']);
  const directory = await get('/api/customers/directory?q=Acme');
  assert.deepEqual(directory.customers.map(r => r.id).sort(), ['cust-a','cust-literal']);
  assert.deepEqual((await get('/api/customers/directory?id=cust-b')).customers, []);
  const action = await get('/api/dashboard/owner/action-center');
  assert.equal(action.groups.unassignedJobs.count, 1);
  assert.equal(action.groups.priorityJobs.count, 1);
  assert.equal(action.groups.lowStock.count, 1);
  assert.equal(action.groups.overdueInvoices.count, 1);
  assert.deepEqual(action.groups.overdueInvoices.records, [{ id: 'invoice-a', title: 'Acme INV-1' }]);
  const actionB = await get('/api/dashboard/owner/action-center', 'B');
  assert.equal(actionB.groups.overdueInvoices.records[0].id, 'invoice-b');
});
