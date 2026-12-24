'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const express = require('express');
const cookieParser = require('cookie-parser');
const { writeFieldProgress, lockJob } = require('../services/jobCloseoutService');

const modulePath = process.env.SMARTERP_TEST_PGLITE_MODULE;
test('real SQL: secure service closeout, retry-safe proof and versioned customer sign-off', { skip: !modulePath }, async t => {
  const { PGlite } = require(modulePath);
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(
    "CREATE TABLE users (id text PRIMARY KEY, company_id text, role text, is_active boolean, is_deleted boolean);" +
    "CREATE TABLE customers (id text PRIMARY KEY, company_id text, is_deleted boolean DEFAULT FALSE, is_active boolean DEFAULT TRUE,status text DEFAULT 'active');" +
    "CREATE TABLE jobs (id text PRIMARY KEY, company_id text, customer_id text,title text,assigned_to text,assigned_employee_id text,accepted_by text,current_worker_id text,employee_status text,status text,state text,progress integer,source text,approval_status text,completed_at timestamptz,completed_by text,machine_id text);" +
    "CREATE TABLE job_proof_of_work (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),job_id text,company_id text,uploaded_by_id text,uploaded_by_name text,photo_url text,notes text,gps_latitude numeric,gps_longitude numeric,stage text,client_submission_id text,customer_signature_url text,signed_at timestamptz,created_at timestamptz DEFAULT NOW());" +
    "CREATE UNIQUE INDEX proof_request ON job_proof_of_work(company_id,client_submission_id) WHERE client_submission_id IS NOT NULL;" +
    "CREATE TABLE company_storage_usage (company_id text,storage_key text,file_size_bytes bigint,source_type text,PRIMARY KEY(company_id,storage_key));" +
    "CREATE TABLE employee_profiles(user_id text,company_id text,active_job_count integer);" +
    "INSERT INTO users VALUES ('tech-a','A','employee',TRUE,FALSE),('other-a','A','employee',TRUE,FALSE),('owner-a','A','owner',TRUE,FALSE),('tech-b','B','employee',TRUE,FALSE),('old-a','A','employee',FALSE,FALSE);" +
    "INSERT INTO customers(id,company_id) VALUES ('customer-a','A'),('other-customer-a','A'),('customer-b','B');" +
    "INSERT INTO jobs VALUES ('job-a','A','customer-a','CNC service','tech-a','tech-a','tech-a','tech-a','accepted','in_progress','in_progress',50,'owner','approved',NULL,NULL,NULL),('job-b','B','customer-b','Foreign job','tech-b','tech-b','tech-b','tech-b','accepted','in_progress','in_progress',50,'owner','approved',NULL,NULL,NULL),('pending-a','A','customer-a','Pending approval','tech-a','tech-a','tech-a','tech-a','accepted','in_progress','in_progress',10,'customer','pending_approval',NULL,NULL,NULL);" +
    "INSERT INTO employee_profiles VALUES ('tech-a','A',2),('tech-b','B',3);"
  );
  const migration = fs.readFileSync(path.join(__dirname,'../migrations/063_job_closeout_integrity.sql'),'utf8');
  const { applyForwardMigration, STARTUP_MIGRATIONS } = require('../migrations/forwardMigrationRunner');
  assert.ok(!STARTUP_MIGRATIONS.some(m=>m.id==='063_job_closeout_integrity'));
  const migrationClient = { query: async(sql,params)=> {
    if (sql.includes('ALTER TABLE jobs ADD COLUMN') && sql.includes('CREATE TRIGGER')) {await db.exec(sql);return {rows:[]};}
    return db.query(sql,params);
  } };
  assert.equal((await applyForwardMigration(migrationClient,{migrationId:'063_job_closeout_integrity',sql:migration})).status,'applied');
  await applyForwardMigration(migrationClient,{migrationId:'063_job_closeout_integrity',sql:migration});
  await db.exec('ALTER TABLE jobs ADD COLUMN accepted_at timestamptz, ADD COLUMN is_override boolean, ADD COLUMN override_reason text, ADD COLUMN override_by text, ADD COLUMN override_at timestamptz; CREATE TABLE invoices(id text,company_id text,job_id text,status text);');
  let tail = Promise.resolve(), failProof = false, quotaDenied = false;
  const notices = [];
  const pool = {
    async connect() {
      let release; const prior = tail; tail = new Promise(resolve=>{release=resolve}); await prior;
      return { async query(sql,params) {
        if (failProof && sql.includes('INSERT INTO job_proof_of_work')) throw new Error('simulated persistence failure');
        return db.query(sql,params);
      }, release };
    },
    async query(sql,params) { const c=await this.connect();try{return await c.query(sql,params)}finally{c.release()} },
  };
  const filename = path.join(__dirname,'../routes/proofOfWork.js');
  delete require.cache[filename];
  const realLoad = Module._load;
  Module._load = function(request,parent,isMain) {
    if (parent?.filename===filename) {
      if (request==='../db') return {pool};
      if (request==='../middleware/authMiddleware' || request==='../middleware/customerAuthMiddleware') {
        function validate(customer) { return (req,res,next)=> {
          try {
            const token=req.headers.authorization?.slice(7);
            const actor=jwt.verify(token,'fixture-secret');
            if ((actor.role==='customer')!==customer) return res.status(403).json({message:'wrong portal'});
            if(customer) req.customer=actor; else req.user=actor;
            return next();
          } catch (_) {return res.status(401).json({message:'invalid fixture credential'});}
        }; }
        return {authenticateToken:validate(false),authenticateCustomer:validate(true)};
      }
      if (request==='../middleware/attendanceGatekeeperMiddleware') return {requireClockIn:(_req,_res,next)=>next()};
      if (request==='../middleware/planMiddleware') return {loadPlan:(_req,_res,next)=>next(),checkPlanLimit:()=> (_req,res,next)=>quotaDenied ? res.status(403).json({message:'quota exceeded'}) : next()};
      if (request==='../utils/notificationHelpers') return {createNotificationForOwners:async n=>{notices.push(n)},createCustomerPortalNotification:async n=>{notices.push(n)}};
      if (request==='../services/eventMessagingService') return {onProofUploaded:async()=>{}};
      if (request==='../utils/outboundBandwidth') return {measureDatabaseFileParameter:async ({run})=>run()};
      if (request==='../middleware/cache') return {invalidateHttpCache(){}};
      if (request==='../services/companyStorage') return {recordCompanyStorageUsage:async (company,key,bytes,type,client)=>client.query('INSERT INTO company_storage_usage VALUES ($1,$2,$3,$4)',[company,key,bytes,type])};
    }
    return realLoad.call(this,request,parent,isMain);
  };
  let router; try {router=require(filename)} finally {Module._load=realLoad;}
  const app=express();app.use(express.json({limit:'8mb'}));app.use(cookieParser());app.use('/api/jobs',router);
  app.use('/api/customer/jobs',(req,res,next)=>{try{req.customer=jwt.verify(req.cookies.customer_access_token,'fixture-secret');if(req.customer.role!=='customer')return res.status(403).json({message:'customer only'});next();}catch(_){return res.status(401).json({message:'invalid customer'});}},router.customerRouter);
  // Exercise the actual jobs router, with its external notification/queue
  // integrations stubbed so only fixture SQL can run.
  const jobsPath=path.join(__dirname,'../routes/jobs.js');
  delete require.cache[jobsPath];
  Module._load=function(request,parent,isMain) {
    if (parent?.filename===jobsPath) {
      if(request==='../db')return {pool};
      if(request==='../middleware/authMiddleware')return {authenticateToken(req,res,next){try{req.user=jwt.verify(req.headers.authorization.slice(7),'fixture-secret');next()}catch(_){res.status(401).json({message:'invalid fixture token'})}}};
      if(request==='../utils/logger')return {business(){},info(){},warn(){},error(){}};
      if(request==='../utils/notificationHelpers')return {createNotification:async()=>{},createNotificationForCompany:async()=>{},createNotificationForOwners:async()=>{},createCustomerPortalNotification:async()=>{}};
      if(request==='../services/emailNotificationService')return {sendJobAssignedEmail:async()=>{},sendJobCompletedEmail:async()=>{}};
      if(request==='../utils/auditLogger')return {logJobAudit(){}};
      if(request==='../middleware/attendanceGatekeeperMiddleware')return {requireClockIn:(_req,_res,next)=>next()};
      if(request==='../utils/redis')return {redisClient:null};
      if(request==='../middleware/planMiddleware')return {loadPlan:(_req,_res,next)=>next(),checkPlanLimit:()=> (_req,_res,next)=>next()};
      if(request==='../services/eventMessagingService')return {};
      if(request==='../middleware/cache')return {cacheMiddleware:()=> (_req,_res,next)=>next(),invalidateHttpCache(){}};
      if(request==='../utils/queue')return {enqueueNotification:async()=>{},enqueueCompanyNotification:async()=>{},enqueueAudit:async()=>{}};
    }
    return realLoad.call(this,request,parent,isMain);
  };
  let jobsRouter;try{jobsRouter=require(jobsPath)}finally{Module._load=realLoad}
  app.use('/api/workflow-jobs',jobsRouter);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  function token(id,companyId='A',role='employee'){return jwt.sign({id,companyId,role},'fixture-secret',{expiresIn:'1h'})}
  const tech=token('tech-a'),owner=token('owner-a','A','owner'),other=token('other-a'),foreign=token('tech-b','B'),customer=token('customer-a','A','customer'),wrongCustomer=token('other-customer-a','A','customer');
  async function req(id,endpoint,auth,body,cookie) {
    const headers={'Content-Type':'application/json'};if(auth)headers.Authorization='Bearer '+auth;if(cookie)headers.Cookie=cookie;
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/jobs/'+id+'/'+endpoint,{method:body===undefined?'GET':'POST',headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  }
  assert.equal((await req('job-a','proof-of-work','invalid')).status,401);
  assert.equal((await req('job-a','proof-of-work',token('old-a'))).status,403);
  assert.equal((await req('job-a','proof-of-work',other)).status,403);
  assert.equal((await req('job-a','proof-of-work',foreign)).status,404);
  assert.equal((await req('job-a','proof-of-work',wrongCustomer)).status,403);
  assert.equal((await req('job-a','proof-of-work',tech,undefined,'customer_access_token='+customer)).status,200);
  assert.equal((await req('job-a','proof-of-work',null,undefined,'user_access_token='+tech+'; customer_access_token='+customer)).status,401);

  async function workflow(endpoint,auth,body) {
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/workflow-jobs/job-a/'+endpoint,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+auth},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  }
  assert.equal((await workflow('progress',other,{progress:60})).status,403);
  assert.equal((await workflow('progress',tech,{progress:60})).status,200);
  const evidence={notes:'Field progress evidence',stage:'in_progress',client_submission_id:'progress-a-001'};
  assert.equal((await req('job-a','proof-of-work',tech,{...evidence,gps_latitude:'12.9',gps_longitude:77})).status,400);
  assert.equal((await req('job-a','proof-of-work',tech,{...evidence,gps_latitude:12.9})).status,400);
  const first=await req('job-a','proof-of-work',tech,evidence);
  assert.equal(first.status,201);
  assert.equal(first.body.proof.gps_latitude,null);
  quotaDenied=true;
  const same=await req('job-a','proof-of-work',tech,evidence);
  quotaDenied=false;
  assert.equal(same.status,200);assert.equal(same.body.proof.id,first.body.proof.id);
  assert.equal((await req('job-a','proof-of-work',tech,{...evidence,notes:'Different evidence'})).status,409);
  assert.equal((await req('job-a','proof-of-work',other,{...evidence,client_submission_id:'unauthorized'})).status,403);
  assert.equal((await req('pending-a','proof-of-work',tech,{...evidence,stage:'completed',client_submission_id:'pending-close'})).status,409);

  const completed={notes:'Service finished',stage:'completed',client_submission_id:'completed-a-001',expected_completion_version:0};
  failProof=true;
  assert.equal((await req('job-a','proof-of-work',tech,completed)).status,500);
  const rolledBack=(await db.query("SELECT status,completion_version,progress FROM jobs WHERE id='job-a'")).rows[0];
  assert.deepEqual(rolledBack,{status:'in_progress',completion_version:0,progress:60});
  failProof=false;
  const closed=await req('job-a','proof-of-work',tech,completed);
  assert.equal(closed.status,201);assert.equal(closed.body.completionVersion,1);assert.equal(closed.body.completedNow,true);
  const row=(await db.query("SELECT * FROM jobs WHERE id='job-a'")).rows[0];
  assert.equal(row.status,'completed');assert.equal(row.state,'completed');assert.equal(row.completed_by,'tech-a');assert.ok(row.completed_at);
  const replay=await req('job-a','proof-of-work',tech,completed);
  assert.equal(replay.body.duplicate,true);assert.equal(replay.body.completionVersion,1);
  assert.equal(notices.filter(n=>n.type==='customer_job_completed').length,1);
  assert.match(notices.find(n=>n.type==='customer_job_completed').message,/after company review and issuance/);

  const signature='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG1kAAAAASUVORK5CYII=';
  const ack={signature_url:signature,customer_notes:'Fixture acknowledgment',expected_completion_version:1};
  assert.equal((await req('job-a','customer-signoff',wrongCustomer,ack)).status,403);
  assert.equal((await req('job-a','customer-signoff',customer,{...ack,signature_url:'data:image/png;base64,AAA='})).status,400);
  assert.equal((await req('job-a','customer-signoff',customer,{...ack,expected_completion_version:0})).status,409);
  assert.equal((await req('job-a','customer-signoff',customer,{...ack,expected_completion_version:undefined})).status,400);
  const signed=await req('job-a','customer-signoff',customer,ack);
  assert.equal(signed.status,200);assert.equal(signed.body.completionVersion,1);
  quotaDenied=true;
  assert.equal((await req('job-a','customer-signoff',customer,ack)).body.duplicate,true);
  quotaDenied=false;
  assert.equal((await req('job-a','customer-signoff',customer,{...ack,customer_notes:'Changed'})).status,409);
  const stored=(await db.query("SELECT * FROM job_proof_of_work WHERE signoff_completion_version=1")).rows;
  assert.equal(stored.length,1);assert.equal(stored[0].signoff_actor_role,'customer');
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM company_storage_usage WHERE source_type='job_customer_signature'")).rows[0].count,1);
  assert.equal((await req('job-a','proof-of-work',owner)).body.closeout.currentSignoffRecorded,true);
  const customerStatus=await fetch('http://127.0.0.1:'+server.address().port+'/api/customer/jobs/job-a/signoff-status',{headers:{cookie:'customer_access_token='+customer+'; user_access_token='+tech}});
  assert.equal(customerStatus.status,200);const statusBody=await customerStatus.json();assert.equal(statusBody.closeout.currentSignoffRecorded,true);assert.equal(Object.hasOwn(statusBody,'proofs'),false);
  const otherStatus=await fetch('http://127.0.0.1:'+server.address().port+'/api/customer/jobs/job-a/signoff-status',{headers:{cookie:'customer_access_token='+wrongCustomer}});assert.equal(otherStatus.status,403);
  const customerReplay=await fetch('http://127.0.0.1:'+server.address().port+'/api/customer/jobs/job-a/customer-signoff',{method:'POST',headers:{'Content-Type':'application/json',cookie:'customer_access_token='+customer},body:JSON.stringify(ack)});assert.equal(customerReplay.status,200);assert.equal((await customerReplay.json()).duplicate,true);
  const customerRead=await req('job-a','proof-of-work',customer);
  assert.equal(customerRead.status,200);
  assert.ok(customerRead.body.proofs.every(p=>!Object.hasOwn(p,'gps_latitude') && !Object.hasOwn(p,'customer_signature_url') && !Object.hasOwn(p,'uploaded_by_id')));
  assert.equal((await db.query("SELECT state FROM jobs WHERE id='job-a'")).rows[0].state,'completed','acknowledgment must not change job verification state');

  // Simulate an independently authorised reopen in this disposable fixture.
  await db.query("UPDATE jobs SET status='in_progress',state='in_progress',progress=75,employee_status='accepted' WHERE id='job-a'");
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const existing=await lockJob(client,'A','job-a');
    const second=await writeFieldProgress(client,existing,{role:'employee',id:'tech-a',companyId:'A'},100);
    assert.equal(second.job.completion_version,2);
    await client.query('COMMIT');
  } finally {client.release()}
  assert.equal((await req('job-a','proof-of-work',owner)).body.closeout.currentSignoffRecorded,false);
  assert.equal((await req('job-a','customer-signoff',customer,ack)).status,409);
  assert.equal((await req('job-a','proof-of-work',tech,completed)).body.completionVersion,1,'old evidence replay must not grant current version');
  assert.equal((await workflow('progress',tech,{progress:100})).status,200);
  assert.equal((await db.query("SELECT completion_version FROM jobs WHERE id='job-a'")).rows[0].completion_version,2);
  assert.equal((await workflow('override',owner,{action_type:'reassign',new_employee_id:'tech-b',reason:'Need backup technician'})).status,400);
  assert.equal((await workflow('override',owner,{action_type:'force_complete',reason:'Already complete'})).status,200);
  const reassigned=await workflow('override',owner,{action_type:'reassign',new_employee_id:'other-a',reason:'Approved new technician'});
  assert.equal(reassigned.status,200);assert.equal(reassigned.body.job.status,'open');assert.equal(reassigned.body.job.accepted_by,null);assert.equal(reassigned.body.job.progress,0);
  const overrideCompleted=await workflow('override',owner,{action_type:'force_complete',reason:'Verified completion in fixture'});
  assert.equal(overrideCompleted.status,200);assert.equal(overrideCompleted.body.job.completion_version,3);
  await db.query("INSERT INTO invoices VALUES ('invoice-a','A','job-a','issued')");
  assert.equal((await workflow('override',owner,{action_type:'return_to_assigned',reason:'Reopen after invoice'})).status,409);
  assert.equal((await db.query("SELECT status FROM jobs WHERE id='job-a'")).rows[0].status,'completed');
});

test('invoice request replays must match the original fingerprint and operation', async () => {
  const filename=path.join(__dirname,'../services/invoiceService.js');
  const body={idempotency_key:'fixture-replay-key',labour_hours:2,labour_rate:100};
  const correct=crypto.createHash('sha256').update(JSON.stringify({companyId:'A',jobId:'job-1',productionOrderId:null,invoiceData:body})).digest('hex');
  let fingerprint=correct;
  const queries=[];
  const pool={async connect(){return {query:async(sql)=>{queries.push(sql);if(sql.includes('idempotency_key = $2 FOR UPDATE'))return {rows:[{id:'invoice-a',request_fingerprint:fingerprint}]};return {rows:[]}},release(){}}}};
  const original=Module._load;
  Module._load=function(request,parent,isMain){if(parent?.filename===filename){if(request==='../db')return {pool};if(request==='./pdfInvoiceService'||request==='./auditService')return {}}return original.call(this,request,parent,isMain)};
  delete require.cache[filename]; let service;try{service=require(filename)}finally{Module._load=original}
  const replay=await service.finalizeInvoice({companyId:'A',jobId:'job-1',userId:'owner-a',invoiceData:body});
  assert.equal(replay.reason,'idempotent_replay');
  await assert.rejects(service.finalizeInvoice({companyId:'A',jobId:'job-1',userId:'owner-a',invoiceData:{...body,labour_hours:3}}),err=>err.statusCode===409);
  await assert.rejects(service.finalizeInvoice({companyId:'A',jobId:'job-2',userId:'owner-a',invoiceData:body}),err=>err.statusCode===409);
  await assert.rejects(service.reissueInvoice({companyId:'A',parentInvoiceId:'invoice-a',userId:'owner-a',updateData:body}),err=>err.statusCode===409);
  assert.ok(!queries.some(sql=>/INSERT INTO invoices|UPDATE invoices/.test(sql)));
});
