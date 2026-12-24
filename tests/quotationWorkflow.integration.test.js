'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');

const modulePath = process.env.SMARTERP_TEST_PGLITE_MODULE;
test('quotation acceptance and customer creation use real SQL across isolated tenants', { skip: !modulePath }, async t => {
  const { PGlite } = require(modulePath);
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(
    "CREATE TABLE customers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id text NOT NULL, name varchar(255), email varchar(255) UNIQUE NOT NULL, phone text, is_deleted boolean DEFAULT FALSE, created_at timestamptz DEFAULT now());" +
    "CREATE TABLE customer_machines (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id text, customer_id text, machine_name text, serial_number text, controller_type text);" +
    "CREATE TABLE service_quotations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id text NOT NULL, quotation_number text UNIQUE NOT NULL, customer_id text NOT NULL, machine_id text, title varchar(255) NOT NULL, labor_amount numeric(10,2), spares_amount numeric(10,2), travel_amount numeric(10,2), total_amount numeric(10,2), status text DEFAULT 'draft', job_id text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());" +
    "CREATE TABLE jobs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title varchar(255) NOT NULL, description text, customer_id uuid, company_id text, machine_id text, service_type text, priority text, status text, employee_status text, state text, source text, created_by text, owner_id text, visible_to_all boolean, data jsonb, estimated_cost numeric(15,2), approval_status text, approved_at timestamptz, created_at timestamptz DEFAULT now());" +
    "CREATE TABLE invoices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id text, job_id uuid, invoice_number text, status text, is_latest boolean, created_at timestamptz DEFAULT now());"
  );
  const migration = fs.readFileSync(path.join(__dirname, '../migrations/062_service_quotation_lifecycle.sql'), 'utf8');
  const { applyForwardMigration } = require('../migrations/forwardMigrationRunner');
  // PGlite requires exec() for multi-statement SQL, while pg sends plain SQL
  // through its simple-query protocol. All verification queries use real SQL.
  const migrationClient = { query: async (sql, params) => {
    if (sql.includes('ALTER TABLE service_quotations') && sql.includes('CREATE UNIQUE INDEX')) { await db.exec(sql); return { rows: [] }; }
    return db.query(sql, params);
  } };
  const firstMigration = await applyForwardMigration(migrationClient, { migrationId: '062_service_quotation_lifecycle', sql: migration });
  assert.equal(firstMigration.status, 'applied');
  const secondMigration = await applyForwardMigration(migrationClient, { migrationId: '062_service_quotation_lifecycle', sql: migration });
  assert.match(secondMigration.status, /already|applied/);
  const a = (await db.query("INSERT INTO customers (company_id,name,email) VALUES ('A','Acme A','a@test.example') RETURNING id")).rows[0].id;
  const b = (await db.query("INSERT INTO customers (company_id,name,email) VALUES ('B','Acme B','b@test.example') RETURNING id")).rows[0].id;
  const otherA = (await db.query("INSERT INTO customers (company_id,name,email) VALUES ('A','Other A','other@test.example') RETURNING id")).rows[0].id;
  const deleted = (await db.query("INSERT INTO customers (company_id,name,email,is_deleted) VALUES ('A','Deleted A','deleted@test.example',TRUE) RETURNING id")).rows[0].id;
  const machine = (await db.query("INSERT INTO customer_machines (company_id,customer_id,machine_name) VALUES ('A',$1,'Machine A') RETURNING id",[a])).rows[0].id;
  const otherMachine = (await db.query("INSERT INTO customer_machines (company_id,customer_id,machine_name) VALUES ('A',$1,'Wrong customer machine') RETURNING id",[otherA])).rows[0].id;

  // Single in-memory PostgreSQL engine; serialize physical clients as it has
  // one connection. The production route uses a real row lock and transaction.
  let tail = Promise.resolve();
  let failUpdate = false;
  let quotaCalls = 0;
  let quotaDenied = false;
  let invalidateCalls = 0;
  const pool = {
    async connect() {
      let unlock;
      const previous = tail;
      tail = new Promise(resolve => { unlock = resolve; });
      await previous;
      return {
        async query(sql, params) {
          if (failUpdate && /UPDATE service_quotations SET status='converted_to_job'/.test(sql)) throw new Error('simulated failure after insert');
          return db.query(sql, params);
        },
        release() { unlock(); },
      };
    },
    async query(sql, params) {
      const client = await this.connect();
      try { return await client.query(sql, params); } finally { client.release(); }
    }
  };
  function load(name) {
    const filename = path.join(__dirname, '..', 'routes', name + '.js');
    delete require.cache[filename];
    const original = Module._load;
    Module._load = function(request, parent, isMain) {
      if (parent?.filename === filename) {
        if (request === '../db') return { pool };
        if (request === '../middleware/authMiddleware') return { authenticateToken(req, res, next) {
          const role = req.get('x-fixture-role');
          if (!role) return res.status(401).json({ message: 'Unauthorized' });
          req.user = { role, id: 'owner-1', companyId: req.get('x-fixture-tenant') };
          next();
        } };
        if (request === '../middleware/planMiddleware') return {
          loadPlan: (_req, _res, next) => next(),
          checkPlanLimit: () => (_req, res, next) => { quotaCalls++; if (quotaDenied) return res.status(403).json({ message: 'Quota exceeded.' }); next(); },
        };
        if (request === '../middleware/cache') return { invalidateHttpCache() { invalidateCalls++; } };
        if (request === '../utils/logger') return { business() {}, error() {} };
      }
      return original.call(this, request, parent, isMain);
    };
    try { return require(filename); } finally { Module._load = original; }
  }
  const app = express();
  app.use(express.json());
  app.use('/api/quotations', load('quotations'));
  app.use('/api/customers', load('customers'));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function request(endpoint, method = 'GET', body, tenant = 'A', role = 'owner') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + endpoint, {
      method, headers: { 'Content-Type': 'application/json', 'x-fixture-role': role, 'x-fixture-tenant': tenant },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  }

  const template = { title: 'CNC service', customer_id: a, machine_id: machine, labor_amount: '10.10', spares_amount: '20.20', travel_amount: '0.01', client_request_id: 'fixture-create-key-0001' };
  assert.equal((await request('/api/customers','POST',{name:'Blocked'},'A','employee')).status,403);
  assert.equal((await request('/api/customers','POST',{name:'Invalid',email:'invalid'})).status,400);
  const createdCustomer = await request('/api/customers','POST',{name:'No email customer',phone:'+91 1234567890'});
  assert.equal(createdCustomer.status,201);
  assert.equal(createdCustomer.body.customer.email,null);
  assert.equal((await request('/api/customers','POST',{name:'Duplicate',email:'b@test.example'})).status,409);
  assert.equal((await request('/api/quotations','GET',undefined,'A','employee')).status,403);
  assert.equal((await request('/api/quotations','POST',{...template,customer_id:b,machine_id:null})).status,400);
  assert.equal((await request('/api/quotations','POST',{...template,customer_id:deleted,machine_id:null})).status,400);
  assert.equal((await request('/api/quotations','POST',{...template,machine_id:otherMachine})).status,400);
  for (const amount of ['-1','100000000.00','1.001','1e3','NaN']) assert.equal((await request('/api/quotations','POST',{...template,labor_amount:amount})).status,400);
  const draft = await request('/api/quotations','POST',template);
  assert.equal(draft.status,201);
  assert.equal(draft.body.quotation.status,'draft');
  assert.equal(draft.body.quotation.total_amount,'30.31');
  const id = draft.body.quotation.id;
  const replayedDraft = await request('/api/quotations','POST',template);
  assert.equal(replayedDraft.status,200);
  assert.equal(replayedDraft.body.quotation.id,id);
  assert.equal(replayedDraft.body.replayed,true);
  assert.equal((await request('/api/quotations','POST',{...template,title:'Different intent'})).status,409);
  const route = '/api/quotations/' + id;
  assert.equal((await request(route+'/approve','POST',{})).status,409);
  assert.equal(quotaCalls,0);
  assert.equal((await request(route+'/mark-sent','POST',{expected_version:1},'B')).status,404);
  assert.equal((await request(route+'/history','GET',undefined,'B')).status,404);
  assert.deepEqual((await request('/api/quotations','GET',undefined,'B')).body.quotations,[]);
  const sent = await request(route+'/mark-sent','POST',{expected_version:1});
  assert.equal(sent.body.quotation.status,'sent');
  assert.ok(sent.body.quotation.sent_at);
  const revised = await request(route+'/revise','POST',{expected_version:1,labor_amount:'12.50',revision_notes:'Additional labor'});
  assert.equal(revised.body.quotation.status,'draft');
  assert.equal(revised.body.quotation.version_number,2);
  assert.equal(revised.body.quotation.sent_at,null);
  assert.equal(revised.body.quotation.total_amount,'32.71');
  assert.equal(revised.body.quotation.revision_history[0].total_amount,'30.31');
  assert.equal((await request(route+'/mark-sent','POST',{expected_version:1})).status,409);
  assert.equal((await request(route+'/revise','POST',{expected_version:1,title:'Stale'})).status,409);
  assert.equal((await request(route+'/mark-sent','POST',{expected_version:2})).status,200);
  assert.equal((await request(route+'/reject','POST',{expected_version:2})).status,200);
  assert.equal((await request(route+'/approve','POST',{expected_version:2})).status,409);
  assert.equal((await request(route+'/revise','POST',{expected_version:2,title:'Updated CNC service'})).status,200);
  assert.equal((await request(route+'/mark-sent','POST',{expected_version:3})).status,200);

  quotaDenied = true;
  assert.equal((await request(route+'/approve','POST',{expected_version:3})).status,403);
  quotaDenied = false;
  failUpdate = true;
  assert.equal((await request(route+'/approve','POST',{expected_version:3})).status,500);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM jobs')).rows[0].count,0,'failed conversion rolled back the job');
  assert.equal((await db.query('SELECT status FROM service_quotations WHERE id=$1',[id])).rows[0].status,'sent');
  failUpdate = false;
  const concurrent = await Promise.all([request(route+'/approve','POST',{expected_version:3}),request(route+'/approve','POST',{expected_version:3})]);
  assert.ok(concurrent.every(r => r.status===200));
  assert.equal(concurrent[0].body.job.id,concurrent[1].body.job.id);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM jobs')).rows[0].count,1);
  const job = concurrent[0].body.job;
  assert.equal(job.estimated_cost,'32.71');
  assert.equal(job.state,'open');
  assert.equal(job.data.quotation_id,id);
  assert.equal(job.data.quotation_version,3);
  assert.equal(job.company_id,'A');
  assert.equal(job.customer_id,a);
  assert.equal(job.visible_to_all,false);
  assert.equal(job.approval_status,'approved');
  assert.doesNotMatch(JSON.stringify(job.data), /labor_amount|total_amount|quotation_estimate/);
  assert.doesNotMatch(job.description, /INR|32.71/);
  assert.ok(invalidateCalls>=1);
  quotaDenied = true; const before = quotaCalls;
  const replay = await request(route+'/approve','POST',{expected_version:3});
  assert.equal(replay.status,200); assert.equal(replay.body.alreadyConverted,true); assert.equal(quotaCalls,before);
  assert.equal((await request(route+'/revise','POST',{expected_version:3,title:'Illegal change'})).status,409);
  assert.equal((await request(route+'/approve','POST',{},'B')).status,404);

  await db.query("INSERT INTO invoices (company_id,job_id,invoice_number,status,is_latest) VALUES ('B',$1,'B-sensitive','issued',TRUE),('A',$1,'A-old','draft',FALSE),('A',$1,'A-current','partially_paid',TRUE)",[job.id]);
  const list = await request('/api/quotations?customer_id='+a);
  assert.equal(list.status,200);
  assert.equal(list.body.quotations[0].job_status,'open');
  assert.equal(list.body.quotations[0].invoice_number,'A-current');
  assert.equal(list.body.quotations[0].invoice_status,'partially_paid');
  assert.doesNotMatch(JSON.stringify(list.body),/B-sensitive|A-old/);
  const history = await request(route+'/history');
  assert.equal(history.body.history.length,2);
  assert.equal(history.body.quotation.version_number,3);
});

test('quotation schema is controlled, never in automatic startup migrations', () => {
  const { FORWARD_MIGRATIONS, STARTUP_MIGRATIONS } = require('../migrations/forwardMigrationRunner');
  assert.ok(FORWARD_MIGRATIONS.some(m => m.id === '062_service_quotation_lifecycle'));
  assert.ok(!STARTUP_MIGRATIONS.some(m => m.id === '062_service_quotation_lifecycle'));
});
