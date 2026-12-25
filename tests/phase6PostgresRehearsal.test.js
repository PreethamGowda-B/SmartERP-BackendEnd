'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),{randomUUID}=require('node:crypto');
const enabled=process.env.SMARTERP_PHASE6_MARKER==='disposable-loopback-cluster';
const browserFixture=enabled&&process.env.SMARTERP_PHASE7_BROWSER_FIXTURE==='1';
const legacyTypes=enabled&&process.env.SMARTERP_REHEARSAL_LEGACY_TYPES==='1';
test('Phase 6 real PostgreSQL: JWT/RLS isolation, concurrent quotation-to-payment and cost-review rehearsal',{skip:!enabled,timeout:browserFixture?720000:120000},async t=>{
 const {Pool}=require('pg'),port=Number(process.env.SMARTERP_PHASE6_PORT);
 assert.ok(port>1024&&port<=65535&&process.env.SMARTERP_PHASE6_PASSWORD?.length>=32);
 // NEVER use DATABASE_URL or a default PostgreSQL instance.
 const config={host:'127.0.0.1',port,user:'phase6_rehearsal',password:process.env.SMARTERP_PHASE6_PASSWORD,database:'phase6_rehearsal',ssl:false,max:12,statement_timeout:10000};
 const admin=new Pool(config);t.after(()=>admin.end());
 const identity=(await admin.query('SELECT current_database() AS db,current_user AS usr,inet_server_addr()::text AS address,inet_server_port() AS port,version() AS version')).rows[0];
 assert.equal(identity.db,'phase6_rehearsal');assert.equal(identity.usr,'phase6_rehearsal');assert.equal(identity.address,'127.0.0.1/32');assert.equal(identity.port,port);
 console.log('Verified isolated server:',identity.version.split(',')[0]);
 const tenantType=legacyTypes?"integer":"uuid",externalType=legacyTypes?"text":"uuid",stockType=legacyTypes?"integer":"numeric";
 const A=legacyTypes?"101":randomUUID(),B=legacyTypes?"202":randomUUID(),ownerA=randomUUID(),ownerB=randomUUID(),tech=randomUUID(),customerA=randomUUID(),customerB=randomUUID(),otherJob=randomUUID(),platform=randomUUID();
 // Synthetic production-compatible baseline. No customer data copied.
 await admin.query(`
 CREATE ROLE smarterp_app NOLOGIN NOBYPASSRLS;
 CREATE ROLE smarterp_superadmin NOLOGIN NOBYPASSRLS;
 CREATE TABLE companies(id ${tenantType} PRIMARY KEY,company_id text UNIQUE,company_name text,status text,settings jsonb DEFAULT '{}');
 CREATE TABLE users(id uuid PRIMARY KEY,company_id ${tenantType},role text,email text,is_active boolean,is_deleted boolean DEFAULT FALSE,status text DEFAULT 'active');
 CREATE TABLE customers(id uuid PRIMARY KEY,company_id ${tenantType},name text,email text,phone text,is_deleted boolean DEFAULT FALSE,is_active boolean DEFAULT TRUE,status text DEFAULT 'active',created_at timestamptz DEFAULT NOW());
 CREATE TABLE customer_machines(id uuid PRIMARY KEY,company_id ${externalType},customer_id ${externalType},machine_name text,serial_number text,controller_type text);
 CREATE TABLE service_quotations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id ${externalType} NOT NULL,quotation_number text UNIQUE NOT NULL,customer_id ${externalType} NOT NULL,machine_id ${externalType},title text NOT NULL,labor_amount numeric(10,2),spares_amount numeric(10,2),travel_amount numeric(10,2),total_amount numeric(10,2),status text DEFAULT 'draft',job_id ${externalType},created_at timestamptz DEFAULT NOW(),updated_at timestamptz DEFAULT NOW());
 CREATE TABLE jobs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id ${tenantType},title text,description text,customer_id uuid,machine_id ${externalType},service_type text,priority text,status text,state text,employee_status text,source text,created_by uuid,owner_id uuid,visible_to_all boolean,data jsonb,estimated_cost numeric(15,2),approval_status text,approved_at timestamptz,created_at timestamptz DEFAULT NOW(),assigned_to uuid,assigned_employee_id uuid,accepted_by uuid,current_worker_id uuid,progress int DEFAULT 0,completed_at timestamptz,completed_by uuid,is_billable boolean DEFAULT TRUE);
 CREATE TABLE job_proof_of_work(id ${legacyTypes?"serial PRIMARY KEY":"uuid PRIMARY KEY DEFAULT gen_random_uuid()"},job_id ${externalType},company_id ${externalType},uploaded_by_id ${externalType},uploaded_by_name text,photo_url text,notes text,gps_latitude numeric,gps_longitude numeric,stage text,customer_signature_url text,signed_at timestamptz,created_at timestamptz DEFAULT NOW());
 CREATE TABLE employee_profiles(user_id uuid,company_id ${tenantType},active_job_count int);
 CREATE TABLE inventory_items(id serial PRIMARY KEY,company_id ${tenantType},name text,quantity ${stockType},unit text,is_deleted boolean DEFAULT FALSE,updated_at timestamptz,updated_by uuid);
 CREATE TABLE material_requests(id serial PRIMARY KEY,company_id ${externalType},job_id uuid,item_name text,quantity ${stockType},unit text,status text,purchase_status text,created_at timestamptz DEFAULT NOW());
 CREATE TABLE inventory_stock_transactions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id text,inventory_item_id int,transaction_type text,source_type text,source_reference text,quantity numeric,unit text,performed_by uuid);
 CREATE TABLE company_storage_usage(company_id ${externalType},storage_key text,file_size_bytes bigint,source_type text,PRIMARY KEY(company_id,storage_key));
 CREATE TABLE invoices(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id ${externalType} NOT NULL,job_id uuid,customer_id uuid,customer_name text,customer_email text,customer_phone text,invoice_number text,version_number int DEFAULT 1,is_latest boolean DEFAULT TRUE,status text,labour_hours numeric,labour_rate numeric,labour_cost numeric,materials_cost numeric,equipment_charges numeric,transport_charges numeric,additional_charges numeric,discount_amount numeric,subtotal numeric(15,2),is_inter_state boolean,gst_rate numeric,cgst numeric(15,2),sgst numeric(15,2),igst numeric(15,2),total_tax numeric(15,2),total_amount numeric(15,2),amount_paid numeric(15,2),amount_due numeric(15,2),due_date date,payment_terms text,customer_notes text,internal_notes text,idempotency_key text,pdf_url text,edited_count int DEFAULT 0,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),UNIQUE(company_id,invoice_number,version_number));
 ALTER TABLE invoices ADD COLUMN customer_address text,ADD COLUMN customer_gstin text,ADD COLUMN invoice_type text,ADD COLUMN payment_method text;
 CREATE TABLE invoice_activity_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),invoice_id uuid,company_id ${tenantType},action_type text,performed_by_type text,performed_by_id uuid,performed_by_name text,created_at timestamptz);
 CREATE TABLE invoice_items(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),invoice_id uuid,company_id ${tenantType},item_type text,description text,hsn_code text,quantity numeric,unit_price numeric,total_amount numeric);
 CREATE TABLE invoice_payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),invoice_id uuid,company_id ${tenantType},payment_method text,transaction_reference text,amount numeric(15,2),notes text,recorded_by uuid,payment_date timestamptz);
 CREATE TABLE ar_collection_schedules(company_id ${tenantType},invoice_id uuid,customer_id uuid,customer_name text,customer_phone text,customer_email text,invoice_amount numeric(15,2),amount_outstanding numeric(15,2),due_date date,current_stage text,is_paused boolean,updated_at timestamptz DEFAULT now(),PRIMARY KEY(company_id,invoice_id));
 INSERT INTO companies VALUES('${A}','TENANT-A','Synthetic A','active','{}'),('${B}','TENANT-B','Synthetic B','active','{}');
 INSERT INTO users(id,company_id,role,email,is_active) VALUES('${ownerA}','${A}','owner','owner-a@example.test',TRUE),('${ownerB}','${B}','owner','owner-b@example.test',TRUE),('${tech}','${A}','employee','tech-a@example.test',TRUE),('${platform}',NULL,'super_admin','platform@example.test',TRUE);
 INSERT INTO customers(id,company_id,name,email) VALUES('${customerA}','${A}','Customer A','a@example.test'),('${customerB}','${B}','Customer B','b@example.test');
 INSERT INTO jobs(id,company_id,title,status,state,source,approval_status) VALUES('${otherJob}','${A}','Concurrent stock job','open','open','owner','approved');
 INSERT INTO inventory_items(company_id,name,quantity,unit) VALUES('${A}','Bearing',10,'pieces'),('${B}','Private stock',20,'pieces');
 INSERT INTO employee_profiles VALUES('${tech}','${A}',1);
 GRANT USAGE ON SCHEMA public TO smarterp_app,smarterp_superadmin;
 GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO smarterp_app;
 GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO smarterp_app;
 `);
 // Model existing company-isolation policy on baseline entities; the new four
 // migrations install and verify their own actual constraints/privileges.
 for(const table of ['companies','users','customers','customer_machines','service_quotations','jobs','job_proof_of_work','employee_profiles','inventory_items','material_requests','inventory_stock_transactions','company_storage_usage','invoices','invoice_activity_logs','invoice_items','invoice_payments','ar_collection_schedules']){
  const column=table==='companies'?'id':'company_id';
  await admin.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY; CREATE POLICY fixture_company ON ${table} USING(${column}::text=NULLIF(current_setting('app.current_company_id',true),'')) WITH CHECK(${column}::text=NULLIF(current_setting('app.current_company_id',true),''));`);
 }
 const {applyForwardMigration,STARTUP_MIGRATIONS}=require('../migrations/forwardMigrationRunner');
 const migrationClient=await admin.connect();try{
  for(const id of ['039_invoice_payment_idempotency','062_service_quotation_lifecycle','063_job_closeout_integrity','064_job_material_allocations','065_job_actual_costs']){
   assert.ok(!STARTUP_MIGRATIONS.some(m=>m.id===id));
   const sql=fs.readFileSync(path.join(__dirname,'../migrations',id+'.sql'),'utf8');
   assert.equal((await applyForwardMigration(migrationClient,{migrationId:id,sql})).status,'applied');
   assert.match((await applyForwardMigration(migrationClient,{migrationId:id,sql})).status,/already|applied/);
  }
  await migrationClient.query(fs.readFileSync(path.join(__dirname,'../migrations/040_direct_invoice_idempotency_fingerprint.sql'),'utf8'));
 }finally{migrationClient.release()}
 // Real db.js transaction-scoped role/ALS implementation using an explicitly
 // configured local pool. External integrations and quota/clock gates are
 // stubbed; JWT verification and current account checks are NOT mocked.
 const raw=new Pool(config),original=Module._load;const notifications=[];
 const redis={status:'end'};
 const pass=(_req,_res,next)=>next();
 Module._load=function(request,parent,...rest){
  if(parent?.filename?.endsWith(path.sep+'db.js')&&request==='./db-base')return {pool:raw};
  if(request==='../utils/redis')return {redisClient:redis,getSharedSubscriber:()=>null};
  if(request==='../utils/securityEmitter')return {emitSecurityEvent:()=>{},SECURITY_EVENT_TYPES:new Proxy({},{get:(_,k)=>k})};
  if(request==='../services/sessionLifecycleService')return {recordSessionActivity:()=>{}};
  if(request==='../middleware/planMiddleware')return {loadPlan:pass,checkPlanLimit:()=>pass};
  if(request==='../middleware/attendanceGatekeeperMiddleware')return {requireClockIn:pass};
  if(request==='../middleware/cache')return {invalidateHttpCache:()=>{}};
  if(request==='../utils/notificationHelpers')return {createNotificationForOwners:async n=>{notifications.push(n)},createCustomerPortalNotification:async()=>{}};
  if(request==='../services/eventMessagingService')return {onProofUploaded:async()=>{}};
  if(request==='./auditService')return {log:async()=>{}};
  if(request==='../services/companyStorage')return {recordCompanyStorageUsage:async(...args)=>{ /* quota integration intentionally stubbed */ }};
  return original.call(this,request,parent,...rest);
 };
 t.after(()=>{Module._load=original;return raw.end()});
 const {pool}=require('../db'),{storage}=require('../middleware/als'),jwt=require('jsonwebtoken'),express=require('express'),cookieParser=require('cookie-parser');
 const {authenticateToken}=require('../middleware/authMiddleware'),{authenticateCustomer}=require('../middleware/customerAuthMiddleware');
 const proof=require('../routes/proofOfWork'),cost=require('../routes/jobActualCosts'),invoiceSvc=require('../services/invoiceService');
 const signed=(id,companyId,role,extra={})=>jwt.sign({id,companyId,role,...extra},process.env.JWT_SECRET,{expiresIn:'15m'});
 const ownerToken=signed(ownerA,A,'owner'),foreignToken=signed(ownerB,B,'owner'),techToken=signed(tech,A,'employee'),custToken=signed(customerA,A,'customer'),custBToken=signed(customerB,B,'customer'),platformToken=signed(platform,null,'super_admin');
 const app=express();app.use(express.json({limit:'2mb'}));app.use(cookieParser());
 let fixtureJob=null;
 if(browserFixture){
  const {randomBytes}=require('node:crypto');
  const fixtureRefresh=new Map();
  const fixtureProfiles=[
   {id:ownerA,userId:ownerA,companyId:A,company_id:A,role:'owner',email:'owner-a@example.test',name:'Synthetic Owner A',company_name:'Synthetic Company A',is_active:true},
   {id:ownerB,userId:ownerB,companyId:B,company_id:B,role:'owner',email:'owner-b@example.test',name:'Synthetic Owner B',company_name:'Synthetic Company B',is_active:true},
   {id:tech,userId:tech,companyId:A,company_id:A,role:'employee',email:'tech-a@example.test',name:'Synthetic Technician',is_active:true},
   {id:customerA,customerId:customerA,companyId:A,company_id:A,role:'customer',email:'a@example.test',name:'Synthetic Customer A',is_active:true},
  ];
  const profile=id=>fixtureProfiles.find(x=>x.id===id);
  // Exact loopback origin only. No real credentials or external integrations.
  app.use((req,res,next)=>{
   if(req.headers.origin==='http://127.0.0.1:3001'){res.set('Access-Control-Allow-Origin',req.headers.origin);res.set('Access-Control-Allow-Credentials','true');res.set('Access-Control-Allow-Headers','Authorization,Content-Type,x-company-id,x-request-id');res.set('Access-Control-Allow-Methods','GET,POST,PATCH,PUT,DELETE,OPTIONS');res.set('Vary','Origin')}
   if(req.method==='OPTIONS')return res.sendStatus(204);next();
  });
  function authenticateFixture(req,res,customer=false){
   const person=fixtureProfiles.find(p=>p.email===req.body?.email&&(p.role==='customer')===customer);
   if(!person||req.body?.password!=='SyntheticTest!2026')return res.status(401).json({message:'Invalid synthetic fixture credentials'});
   const token=signed(person.id,person.companyId,person.role),refresh=randomBytes(24).toString('hex');
   fixtureRefresh.set(refresh,person.id);
   const prefix=customer?'customer':'user';
   res.cookie(prefix+'_access_token',token,{httpOnly:true,sameSite:'lax',path:'/'});
   res.cookie(prefix+'_refresh_token',refresh,{httpOnly:true,sameSite:'lax',path:'/'});
   return res.json({success:true,user:person,customer:person,accessToken:token,refreshToken:refresh,token});
  }
  app.post('/api/auth/login',(req,res)=>authenticateFixture(req,res));
  app.post('/api/customer/auth/login',(req,res)=>authenticateFixture(req,res,true));
  app.post('/api/auth/refresh',(req,res)=>{
   const old=req.cookies.user_refresh_token||req.body?.refreshToken,person=profile(fixtureRefresh.get(old));
   if(!person||person.role==='customer')return res.status(401).json({message:'Synthetic session unavailable'});
   const accessToken=signed(person.id,person.companyId,person.role);
   res.cookie('user_access_token',accessToken,{httpOnly:true,sameSite:'lax',path:'/'});
   return res.json({success:true,accessToken,refreshToken:old,user:person});
  });
  app.post('/api/auth/logout',(req,res)=>{fixtureRefresh.delete(req.cookies.user_refresh_token);res.clearCookie('user_access_token');res.clearCookie('user_refresh_token');res.json({success:true})});
  app.get('/api/auth/me',authenticateToken,(req,res)=>res.json(profile(req.user.id)));
  app.get('/api/settings/profile',authenticateToken,(req,res)=>res.json({user:profile(req.user.id)}));
  app.get('/api/settings/company',authenticateToken,(req,res)=>res.json({name:'Synthetic Company '+(req.user.companyId===A?'A':'B')}));
  app.get('/api/subscription/status',authenticateToken,(req,res)=>res.json({success:true,plan:{id:'starter',name:'Starter'},status:'active',is_on_trial:false,subscription_status:'active',features:{},limits:{}}));
  app.get('/api/jobs/:id',authenticateToken,async(req,res)=>{
   const result=await pool.query('SELECT j.*,c.name AS customer_name,i.id AS invoice_id,i.status AS invoice_status,i.invoice_number FROM jobs j LEFT JOIN customers c ON c.id::text=j.customer_id::text AND c.company_id::text=j.company_id::text LEFT JOIN invoices i ON i.job_id::text=j.id::text AND i.company_id::text=j.company_id::text WHERE j.id::text=$1 AND j.company_id::text=$2 LIMIT 1',[req.params.id,req.user.companyId]);
   const j=result.rows[0];if(!j)return res.status(404).json({message:'Job not found.'});return res.json({job:j});
  });
  app.get('/api/customers',authenticateToken,async(req,res)=>{const rows=(await pool.query('SELECT id,name,email,phone FROM customers WHERE company_id::text=$1 AND NOT is_deleted ORDER BY name',[req.user.companyId])).rows;return res.json({customers:rows,page:1,total:rows.length})});
  app.get('/fixture/status',(_req,res)=>res.json({fixture:true,ready:fixtureJob!==null,jobId:fixtureJob,otherJobId:otherJob,frontend:'http://127.0.0.1:3001',notice:'Synthetic local fixture only; no real services.'}));
 }

 app.get('/staff',authenticateToken,async(req,res)=>{const rows=(await pool.query('SELECT id::text FROM jobs ORDER BY id')).rows;res.json({role:req.user.role,companyId:req.user.companyId,rows})});
 app.get('/customer',authenticateCustomer,(req,res)=>res.json({id:req.customer.id,companyId:req.customer.companyId}));
 app.use('/api/quotations',require('../routes/quotations'));
 app.use('/api/jobs/:jobId/materials',require('../routes/jobMaterials'));
 app.use('/api/jobs/:jobId/actual-costs',cost.jobRouter);
 app.use('/api/finance/job-profitability',cost.reportRouter);
 app.use('/api/jobs',proof);
 app.use('/api/customer/jobs',authenticateCustomer,proof.customerRouter);
 // Invoice service is invoked through a local authenticated adapter so the
 // test exercises real financial transactions without network integrations.
 app.post('/invoice/:jobId',authenticateToken,async(req,res)=>{if(req.user.role!=='owner')return res.sendStatus(403);try{res.json(await invoiceSvc.finalizeInvoice({companyId:req.user.companyId,jobId:req.params.jobId,userId:req.user.id,invoiceData:req.body}))}catch(e){res.status(e.statusCode||500).json({message:e.message})}});
 app.post('/payment/:invoiceId',authenticateToken,async(req,res)=>{if(req.user.role!=='owner')return res.sendStatus(403);try{res.json(await invoiceSvc.recordPayment({...req.body,companyId:req.user.companyId,invoiceId:req.params.invoiceId,recordedBy:req.user.id}))}catch(e){res.status(e.statusCode||500).json({message:e.message})}});
 const server=await new Promise((resolve,reject)=>{const s=app.listen(browserFixture?3999:0,'127.0.0.1',()=>resolve(s));s.once('error',reject)});t.after(()=>new Promise(resolve=>server.close(resolve)));
 const base='http://127.0.0.1:'+server.address().port;
 async function req(endpoint,token=ownerToken,body,headers={}){
  const r=await fetch(base+endpoint,{method:body===undefined?'GET':'POST',headers:{...(token?{Authorization:'Bearer '+token}:{}),'Content-Type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  let result;try{result=await r.json()}catch{result={}};return {status:r.status,body:result};
 }
 const ok=(r,status=200)=>assert.equal(r.status,status,JSON.stringify(r.body));
 ok(await req('/staff'));ok(await req('/staff',foreignToken));assert.equal((await req('/staff',ownerToken,undefined,{'x-company-id':B})).status,403);
 assert.equal((await req('/staff',signed(ownerA,B,'owner'))).status,401);
 assert.equal((await req('/staff',signed(tech,A,'owner'))).status,401);
 assert.equal((await req('/staff',signed(ownerA,A,'owner',{purpose:'onboarding'}))).status,401);
 assert.equal((await req('/staff',signed(ownerA,A,'owner',{company_id:B}))).status,401);
 assert.equal((await req('/customer',signed(customerA,B,'customer'))).status,401);
 assert.equal((await req('/customer',custToken,undefined,{Cookie:'customer_access_token='+custBToken})).body.id,customerA);
 assert.equal((await req('/staff',null,undefined,{Cookie:'superadmin_access_token='+platformToken+'; user_access_token='+ownerToken})).body.role,'owner');
 await admin.query("UPDATE users SET role='employee' WHERE id=$1",[ownerA]);assert.equal((await req('/staff')).status,401);await admin.query("UPDATE users SET role='owner' WHERE id=$1",[ownerA]);
 await admin.query("UPDATE users SET company_id=$1 WHERE id=$2",[B,ownerA]);assert.equal((await req('/staff')).status,401);await admin.query("UPDATE users SET company_id=$1 WHERE id=$2",[A,ownerA]);
 await admin.query("UPDATE companies SET status='suspended' WHERE id=$1",[A]);assert.equal((await req('/staff')).status,403);assert.equal((await req('/customer',custToken)).status,403);await admin.query("UPDATE companies SET status='active' WHERE id=$1",[A]);
 await admin.query("UPDATE customers SET is_deleted=TRUE WHERE id=$1",[customerA]);assert.equal((await req('/customer',custToken)).status,403);await admin.query("UPDATE customers SET is_deleted=FALSE WHERE id=$1",[customerA]);
 // Prove PostgreSQL backend processes are truly concurrent and app role is
 // non-bypass. No-context and following pooled queries must not bleed tenants.
 const actor={id:ownerA,companyId:A,role:'owner'};
 const asA=fn=>storage.run({companyId:A,userId:ownerA,role:'owner',isWebRequest:true},fn);
 const asB=fn=>storage.run({companyId:B,userId:ownerB,role:'owner',isWebRequest:true},fn);
 const concurrent=await Promise.all([asA(async()=>{const c=await pool.connect();try{await c.query('BEGIN');const r=await c.query("SELECT pg_backend_pid() AS pid,current_user AS role,pg_sleep(0.1)");await c.query('COMMIT');return r.rows[0]}finally{c.release()}}),asB(async()=>{const r=await pool.query("SELECT pg_backend_pid() AS pid,current_user AS role,pg_sleep(0.1)");return r.rows[0]})]);
 assert.notEqual(concurrent[0].pid,concurrent[1].pid);assert.equal(concurrent[0].role,'smarterp_app');assert.equal(concurrent[1].role,'smarterp_app');
 assert.equal((await pool.query('SELECT * FROM jobs')).rows.length,0);
 assert.equal((await asB(()=>pool.query('SELECT * FROM jobs'))).rows.length,0);
 assert.equal((await asA(()=>pool.query('SELECT * FROM jobs'))).rows.length,1);
 // Phase 2: idempotent quote and concurrent conversion.
 const draft=await req('/api/quotations',ownerToken,{title:'Integrated service',customer_id:customerA,labor_amount:'1000',spares_amount:'0',travel_amount:'0',client_request_id:'phase6-quote-0001'});ok(draft,201);
 const q=draft.body.quotation.id,qp='/api/quotations/'+q;
 ok(await req(qp+'/mark-sent',ownerToken,{expected_version:1}));
 const conversions=await Promise.all([req(qp+'/approve',ownerToken,{expected_version:1}),req(qp+'/approve',ownerToken,{expected_version:1})]);conversions.forEach(r=>ok(r));const job=conversions[0].body.job.id;assert.equal(conversions[1].body.job.id,job);
 assert.equal((await req(qp+'/approve',foreignToken,{})).status,404);
 const jobPath='/api/jobs/'+job;
 // Phase 4: concurrent reservations across competing jobs.
 const reserve={request_id:randomUUID(),inventory_item_id:'1',quantity:'6'};
 const rival={request_id:randomUUID(),inventory_item_id:'1',quantity:'6'};
 const held=await Promise.all([req(jobPath+'/materials',ownerToken,reserve),req('/api/jobs/'+otherJob+'/materials',ownerToken,rival)]);
 assert.deepEqual(held.map(r=>r.status).sort(),[200,409]);
 if(held[0].status!==200){ok(await req('/api/jobs/'+otherJob+'/materials/'+rival.request_id+'/settle',ownerToken,{consumed_quantity:'0'}));ok(await req(jobPath+'/materials',ownerToken,reserve))}
 const settle={consumed_quantity:'4',actual_cost:'250.50',cost_reference:'Synthetic supplier bill'};
 const settled=await Promise.all([req(jobPath+'/materials/'+reserve.request_id+'/settle',ownerToken,settle),req(jobPath+'/materials/'+reserve.request_id+'/settle',ownerToken,settle)]);settled.forEach(r=>ok(r));
 assert.equal((await admin.query("SELECT count(*)::int n FROM inventory_stock_transactions WHERE company_id=$1",[A])).rows[0].n,1);
 assert.deepEqual((await admin.query("SELECT quantity::text,reserved_quantity::text FROM inventory_items WHERE id=1")).rows[0],{quantity:legacyTypes?'6':'6.000',reserved_quantity:'0.000'});
 // Phase 3: accept a synthetic technician assignment then complete through
 // the real proof route twice and obtain current-version customer sign-off.
 await admin.query("UPDATE jobs SET assigned_to=$1,assigned_employee_id=$1,accepted_by=$1,current_worker_id=$1,employee_status='accepted',status='in_progress',state='in_progress' WHERE id=$2",[tech,job]);
 const proofBody={stage:'completed',notes:'Synthetic site work finished',client_submission_id:'phase6-proof-0001'};
 const proofs=await Promise.all([req(jobPath+'/proof-of-work',techToken,proofBody),req(jobPath+'/proof-of-work',techToken,proofBody)]);
 assert.deepEqual(proofs.map(r=>r.status).sort(),[200,201],JSON.stringify(proofs));assert.equal((await admin.query('SELECT completion_version FROM jobs WHERE id=$1',[job])).rows[0].completion_version,1);
 const signature='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG1kAAAAASUVORK5CYII=';
 const ack={signature_url:signature,customer_notes:'Synthetic acknowledgment',expected_completion_version:1};
 assert.equal((await req('/api/customer/jobs/'+job+'/customer-signoff',custBToken,ack)).status,404);
 const acks=await Promise.all([req('/api/customer/jobs/'+job+'/customer-signoff',custToken,ack),req('/api/customer/jobs/'+job+'/customer-signoff',custToken,ack)]);
 assert.ok(acks.every(r=>[200,201].includes(r.status)),JSON.stringify(acks));assert.equal((await admin.query('SELECT count(*)::int n FROM job_proof_of_work WHERE job_id=$1 AND signoff_completion_version=1',[job])).rows[0].n,1);
 // Real invoice service: same-key simultaneous finalization, partial/full payment.
 const invBody={idempotency_key:'phase6-invoice-0001',lineItems:[{item_type:'service',description:'Synthetic service',quantity:1,unit_price:1000}],gst_rate:0};
 const issued=await Promise.all([req('/invoice/'+job,ownerToken,invBody),req('/invoice/'+job,ownerToken,invBody)]);issued.forEach(r=>ok(r));
 const invoice=issued[0].body.invoice.id;assert.equal(issued[1].body.invoice.id,invoice);assert.equal(issued[0].body.invoice.total_amount,'1000.00');assert.equal(issued[0].body.invoice.gst_rate,'0');
 assert.equal((await admin.query('SELECT count(*)::int n FROM invoices WHERE job_id=$1',[job])).rows[0].n,1);
 const payment={paymentMethod:'cash',amount:400,idempotencyKey:'phase6-pay-0001',transactionReference:'SYNTHETIC'};
 const firstPay=await Promise.all([req('/payment/'+invoice,ownerToken,payment),req('/payment/'+invoice,ownerToken,payment)]);firstPay.forEach(r=>ok(r));assert.equal(firstPay[0].body.amountDue,600);
 const paid=await req('/payment/'+invoice,ownerToken,{...payment,amount:600,idempotencyKey:'phase6-pay-0002'});ok(paid);assert.equal(paid.body.amountDue,0);
 assert.equal((await admin.query('SELECT count(*)::int n FROM invoice_payments WHERE invoice_id=$1',[invoice])).rows[0].n,2);
 // Phase 5: actual-cost retry, reviewed contribution, then reversal invalidates.
 const labor={request_id:randomUUID(),category:'labor',amount:'300.25',incurred_on:'2026-01-01',evidence_reference:'Synthetic payroll allocation',description:'Actual service labor'};
 const costs=await Promise.all([req(jobPath+'/actual-costs',ownerToken,labor),req(jobPath+'/actual-costs',ownerToken,labor)]);costs.forEach(r=>ok(r));
 const initial=(await req(jobPath+'/actual-costs')).body.summary;assert.equal(initial.recorded_total_cost,'550.75');assert.equal(initial.reviewed_contribution,null);
 ok(await req(jobPath+'/actual-costs/review',ownerToken,{request_id:randomUUID(),snapshot:initial.snapshot,confirm_all_costs:true,review_reference:'Synthetic full cost reconciliation'}));
 assert.equal((await req(jobPath+'/actual-costs')).body.summary.reviewed_contribution,'449.25');
 assert.equal((await req('/api/finance/job-profitability',foreignToken)).body.total,0);
 ok(await req(jobPath+'/actual-costs/'+labor.request_id+'/reverse',ownerToken,{request_id:randomUUID(),evidence_reference:'Synthetic correction',description:'Correct duplicate labor'}));
 assert.equal((await req(jobPath+'/actual-costs')).body.summary.reviewed_contribution,null);
 assert.equal((await asB(()=>pool.query('SELECT * FROM job_actual_cost_entries'))).rows.length,0);
 assert.equal((await pool.query('SELECT * FROM job_actual_cost_entries')).rows.length,0);
 // A swallowed SQL error must never masquerade as a committed operation.
 await asA(async()=>{const c=await pool.connect();try{await c.query('BEGIN');await c.query('SELECT nonexistent_column FROM jobs').catch(()=>{});await assert.rejects(c.query('COMMIT'),e=>e.code==='TRANSACTION_ABORTED')}finally{c.release()}});
 // Counter invoice cannot consume stock held for another job. Verify exact
 // snake_case extra charges, discount and interstate GST in real SQL.
 const hold={request_id:randomUUID(),inventory_item_id:'1',quantity:'4'};
 ok(await req('/api/jobs/'+otherJob+'/materials',ownerToken,hold));
 const direct={idempotency_key:'phase6-counter-0001',customer_name:'Synthetic counter sale',lineItems:[{item_type:'material',description:'Bearing',quantity:2,unit_price:100,inventory_item_id:1}],gst_rate:12,is_inter_state:true,equipment_charges:50,transport_charges:20,additional_charges:10,discount_amount:30};
 await assert.rejects(asA(()=>invoiceSvc.createDirectInvoice({companyId:A,userId:ownerA,invoiceData:{...direct,idempotency_key:'phase6-counter-blocked',lineItems:[{...direct.lineItems[0],quantity:3}]}})),e=>e.statusCode===409);
 if(legacyTypes)await assert.rejects(asA(()=>invoiceSvc.createDirectInvoice({companyId:A,userId:ownerA,invoiceData:{...direct,idempotency_key:'phase6-counter-fraction',lineItems:[{...direct.lineItems[0],quantity:1.5}]}})),e=>e.statusCode===400&&/whole units/.test(e.message));
 const sales=await Promise.all([asA(()=>invoiceSvc.createDirectInvoice({companyId:A,userId:ownerA,invoiceData:direct})),asA(()=>invoiceSvc.createDirectInvoice({companyId:A,userId:ownerA,invoiceData:direct}))]);
 assert.equal(sales[0].invoice.id,sales[1].invoice.id);assert.equal(sales[0].invoice.subtotal,'250.00');assert.equal(sales[0].invoice.igst,'30.00');assert.equal(sales[0].invoice.total_amount,'280.00');
 ok(await req('/api/jobs/'+otherJob+'/materials/'+hold.request_id+'/settle',ownerToken,{consumed_quantity:'0'}));
 assert.deepEqual((await admin.query("SELECT quantity::text,reserved_quantity::text FROM inventory_items WHERE id=1")).rows[0],{quantity:legacyTypes?'4':'4.000',reserved_quantity:'0.000'});
 assert.equal((await admin.query("SELECT count(*)::int n FROM inventory_stock_transactions WHERE company_id=$1",[A])).rows[0].n,2);
 assert.equal((await admin.query("SELECT count(*)::int n FROM invoices")).rows[0].n,2);

 console.log('Verified concurrent conversion, reservation, settlement, proof, acknowledgment, invoice, payment and reviewed contribution with independent PostgreSQL connections.');
 if(browserFixture){
  fixtureJob=job;
  // Keep local fixture available only for the browser acceptance window.
  const stop=process.env.SMARTERP_PHASE7_STOP_FILE,until=Date.now()+10*60*1000;
  console.log('BROWSER_FIXTURE_READY '+JSON.stringify({frontend:'http://127.0.0.1:3001',jobId:job,otherJobId:otherJob,stopFile:stop}));
  while(Date.now()<until&&!fs.existsSync(stop))await new Promise(r=>setTimeout(r,500));
  console.log('Browser acceptance window closed; fixture server will shut down.');
 }

});
