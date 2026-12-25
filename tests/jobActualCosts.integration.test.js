'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const svc=require('../services/jobActualCostService');
const {applyForwardMigration,STARTUP_MIGRATIONS}=require('../migrations/forwardMigrationRunner');
const pglite=process.env.SMARTERP_TEST_PGLITE_MODULE;
test('job financial math preserves signed paise exactly and rejects invalid dates',()=>{
 assert.equal(svc.money(svc.cents('1000.00')-svc.cents('701.00')),'299.00');
 assert.equal(svc.money(svc.cents('0.01')-svc.cents('100.99')),'-100.98');
 assert.equal(svc.money(svc.cents('99999999999999.99')),'99999999999999.99');
 assert.throws(()=>svc.cents('0.001'),/reconciliation/);assert.throws(()=>svc.date('2026-02-30'),/Invalid/);assert.throws(()=>svc.date('9999-12-31'),/future/);
 assert.equal(svc.date('2026-01-01'),'2026-01-01');
});
test('actual job costing: controlled migration, exact costs, append-only corrections, review invalidation, role and tenant isolation and HTTP routes',{skip:!pglite},async t=>{
 const {PGlite}=require(pglite),db=new PGlite();t.after(()=>db.close());
 const A=randomUUID(),B=randomUUID(),ownerA=randomUUID(),ownerB=randomUUID(),tech=randomUUID(),inactive=randomUUID(),jobA=randomUUID(),jobB=randomUUID(),jobEmpty=randomUUID(),invoice=randomUUID();
 const actor={companyId:A,userId:ownerA,role:'owner'},foreign={companyId:B,userId:ownerB,role:'owner'};
 await db.exec(`
 CREATE ROLE smarterp_app NOLOGIN;
 CREATE TABLE users(id uuid PRIMARY KEY,company_id uuid,role text,is_active boolean,is_deleted boolean);
 CREATE TABLE jobs(id uuid PRIMARY KEY, company_id uuid,title text,status text,state text,completion_version int DEFAULT 1,created_at timestamptz DEFAULT NOW());
 CREATE TABLE inventory_items(id serial PRIMARY KEY,company_id uuid,name text,quantity numeric,unit text,is_deleted boolean,updated_at timestamptz,updated_by uuid);
 CREATE TABLE invoices(id uuid PRIMARY KEY,company_id uuid,job_id uuid,status text,invoice_number text,subtotal numeric(16,2),amount_due numeric(16,2),is_latest boolean,created_at timestamptz DEFAULT NOW());
 INSERT INTO users VALUES ('${ownerA}','${A}','owner',TRUE,FALSE),('${ownerB}','${B}','owner',TRUE,FALSE),('${tech}','${A}','employee',TRUE,FALSE),('${inactive}','${A}','owner',FALSE,FALSE);
 INSERT INTO jobs(id,company_id,title,status,state) VALUES ('${jobA}','${A}','Bearing repair','completed','completed'),('${jobB}','${B}','Foreign job','completed','completed'),('${jobEmpty}','${A}','Other job','open','open');
 INSERT INTO inventory_items(company_id,name,quantity,unit,is_deleted) VALUES ('${A}','Bearing',10,'pieces',FALSE);
 INSERT INTO invoices(id,company_id,job_id,status,invoice_number,subtotal,amount_due,is_latest) VALUES ('${invoice}','${A}','${jobA}','issued','INV-1',1000,1000,TRUE),('${randomUUID()}','${B}','${jobA}','issued','FOREIGN',9000,9000,TRUE);
 GRANT SELECT,UPDATE ON users,jobs,inventory_items,invoices TO smarterp_app;
 `);
 const migrate=async file=>{
  const sql=fs.readFileSync(path.join(__dirname,'../migrations/'+file+'.sql'),'utf8');
  const client={query:async(q,args)=>{if(q.includes('CREATE TRIGGER')&&q.includes('CREATE TABLE job_')){await db.exec(q);return {rows:[]}}return db.query(q,args)}};
  assert.equal((await applyForwardMigration(client,{migrationId:file,sql})).status,'applied');
  await applyForwardMigration(client,{migrationId:file,sql});
 };
 await migrate('064_job_material_allocations');await migrate('065_job_actual_costs');
 assert.ok(!STARTUP_MIGRATIONS.some(m=>m.id==='065_job_actual_costs'));
 const materialId=randomUUID();
 await db.query("INSERT INTO job_material_allocations(company_id,id,job_id,inventory_item_id,item_name,unit,reserved_quantity,consumed_quantity,actual_cost,cost_reference,cost_recorded_by,cost_recorded_at,state,reserved_by,settled_by,settled_at) VALUES($1,$2,$3,1,'Bearing','pieces',2,2,250.50,'Bill-42',$4,NOW(),'settled',$4,$4,NOW())",[A,materialId,jobA,ownerA]);
 const client={query:(q,args)=>db.query(q,args)};
 const tx=async(a,fn)=>{await db.query('BEGIN');try{await db.query('SET LOCAL ROLE smarterp_app');await db.query("SELECT set_config('app.current_company_id',$1,true)",[a.companyId]);const r=await fn();await db.query('COMMIT');return r}catch(e){await db.query('ROLLBACK');throw e}};
 const read=()=>tx(actor,()=>svc.read(client,actor,jobA));
 const input=(category,amount,reference)=>({request_id:randomUUID(),category,amount,incurred_on:'2026-01-01',evidence_reference:reference,description:'Actual job expense'});
 const labour=input('labor','300.25','Payroll allocation 42'),travel=input('travel','100.10','Travel receipt 12'),overhead=input('overhead','50.15','Allocation statement 5');
 assert.equal((await tx(actor,()=>svc.add(client,actor,jobA,labour))).replayed,false);
 assert.equal((await tx(actor,()=>svc.add(client,actor,jobA,labour))).replayed,true);
 await assert.rejects(tx(actor,()=>svc.add(client,actor,jobA,{...labour,amount:'301'})),/different cost details/);
 await assert.rejects(tx(actor,()=>svc.add(client,actor,jobEmpty,labour)),/different cost details/);
 await tx(actor,()=>svc.add(client,actor,jobA,travel));await tx(actor,()=>svc.add(client,actor,jobA,overhead));
 let s=(await read()).summary;assert.equal(s.material_cost,'250.50');assert.equal(s.recorded_total_cost,'701.00');assert.equal(s.invoiced_subtotal,'1000.00');assert.equal(s.recorded_contribution,'299.00');assert.equal(s.reviewed_contribution,null);assert.equal(s.eligible_for_review,true);
 const reviewInput={request_id:randomUUID(),snapshot:s.snapshot,review_reference:'December cost reconciliation',confirm_all_costs:true};
 await assert.rejects(tx(actor,()=>svc.review(client,actor,jobA,{...reviewInput,confirm_all_costs:false})),/Confirm all/);
 await tx(actor,()=>svc.review(client,actor,jobA,reviewInput));assert.equal((await read()).summary.reviewed_contribution,'299.00');
 assert.equal((await tx(actor,()=>svc.review(client,actor,jobA,reviewInput))).replayed,true);
 const reverse={request_id:randomUUID(),evidence_reference:'Corrected receipt 12',description:'Duplicate cost was entered'};
 await tx(actor,()=>svc.reverse(client,actor,jobA,travel.request_id,reverse));
 assert.equal((await tx(actor,()=>svc.reverse(client,actor,jobA,travel.request_id,reverse))).replayed,true);
 await assert.rejects(tx(actor,()=>svc.reverse(client,actor,jobA,travel.request_id,{...reverse,request_id:randomUUID()})),/already been reversed/);
 s=(await read()).summary;assert.equal(s.recorded_total_cost,'600.90');assert.equal(s.recorded_contribution,'399.10');assert.equal(s.reviewed_contribution,null);assert.equal(s.status,'review_stale');
 await assert.rejects(tx(actor,()=>svc.review(client,actor,jobA,{...reviewInput,request_id:randomUUID()})),/changed/);
 await tx(actor,()=>svc.review(client,actor,jobA,{...reviewInput,request_id:randomUUID(),snapshot:s.snapshot}));
 await db.query("UPDATE invoices SET status='viewed' WHERE id=$1",[invoice]);assert.equal((await read()).summary.reviewed_contribution,'399.10');
 await db.query("UPDATE invoices SET status='partially_paid',amount_due=400 WHERE id=$1",[invoice]);
 assert.equal((await read()).summary.reviewed_contribution,'399.10','collection status does not alter issued revenue');
 await db.query("UPDATE invoices SET status='disputed' WHERE id=$1",[invoice]);assert.equal((await read()).summary.reviewed_contribution,null);assert.equal((await read()).summary.recorded_contribution,null);
 await db.query("UPDATE invoices SET status='issued',subtotal=1100 WHERE id=$1",[invoice]);assert.equal((await read()).summary.status,'review_stale');
 await assert.rejects(tx(actor,()=>svc.read(client,actor,jobB)),/Job not found/);
 await assert.rejects(tx(foreign,()=>svc.reverse(client,foreign,jobB,labour.request_id,reverse)),/not found/);
 await assert.rejects(tx(actor,()=>svc.add(client,{...actor,userId:tech,role:'employee'},jobA,input('labor','1','ref'))),/Only owners/);
 await assert.rejects(tx(actor,()=>svc.read(client,{...actor,userId:inactive},jobA)),/membership/);
 assert.equal((await tx(foreign,()=>db.query('SELECT * FROM job_actual_cost_entries'))).rows.length,0);
 await assert.rejects(db.query('UPDATE job_actual_cost_entries SET amount=9 WHERE id=$1',[labour.request_id]),/append-only/);
 await assert.rejects(db.query('DELETE FROM job_actual_cost_entries WHERE id=$1',[labour.request_id]),/append-only/);
 await assert.rejects(db.query("INSERT INTO job_actual_cost_entries(company_id,id,job_id,category,entry_type,amount,incurred_on,evidence_reference,description,recorded_by) VALUES($1,$2,$3,'labor','cost',1,'2026-01-01','ref','expense',$4)",[A,randomUUID(),jobB,ownerA]),/tenant/);
 const report=await tx(actor,()=>svc.report(client,actor,{search:'bearing',page:'1'}));assert.equal(report.total,1);assert.equal(report.jobs[0].job_id,jobA);assert.equal(report.jobs[0].invoiced_subtotal,'1100.00');assert.equal((await tx(foreign,()=>svc.report(client,foreign,{}))).jobs[0].job_id,jobB);
 const open=(await tx(actor,()=>svc.read(client,actor,jobEmpty))).summary;assert.equal(open.reviewed_contribution,null);assert.equal(open.eligible_for_review,false);
 // Route with isolated PostgreSQL and mocked authentication only.
 const express=require('express'),Module=require('node:module'),routePath=require.resolve('../routes/jobActualCosts'),original=Module._load;
 const mockPool={connect:async()=>({query:async(q,args)=>{if(q==='BEGIN'){await db.query(q);await db.query('SET LOCAL ROLE smarterp_app');await db.query("SELECT set_config('app.current_company_id',$1,true)",[A]);return {rows:[]}}return db.query(q,args)},release(){}})};
 let routers;Module._load=function(request,parent,...rest){if(parent?.filename===routePath&&request==='../db')return {pool:mockPool};if(parent?.filename===routePath&&request==='../middleware/authMiddleware')return {authenticateToken:(req,res,next)=>{req.user=req.headers['x-test-role']==='employee'?{...actor,role:'employee'}:actor;next()}};return original.call(this,request,parent,...rest)};
 try{routers=require(routePath)}finally{Module._load=original;delete require.cache[routePath]}
 const app=express();app.use(express.json());app.use('/api/jobs/:jobId/actual-costs',routers.jobRouter);app.use('/api/finance/job-profitability',routers.reportRouter);
 const server=await new Promise(resolve=>{const server=app.listen(0,'127.0.0.1',()=>resolve(server))});t.after(()=>new Promise(resolve=>server.close(resolve)));
 const base='http://127.0.0.1:'+server.address().port;
 assert.equal((await fetch(base+'/api/jobs/'+jobA+'/actual-costs',{headers:{'x-test-role':'employee'}})).status,403);
 assert.equal((await fetch(base+'/api/jobs/'+jobB+'/actual-costs')).status,404);
 const postInput=input('other','25.00','Receipt 33');
 const post=()=>fetch(base+'/api/jobs/'+jobA+'/actual-costs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(postInput)});
 const first=await post();assert.equal(first.status,200);assert.equal((await first.json()).replayed,false);const retry=await post();assert.equal(retry.status,200);assert.equal((await retry.json()).replayed,true);
 const localReport=await fetch(base+'/api/finance/job-profitability?search=bearing');assert.equal(localReport.status,200);assert.equal((await localReport.json()).jobs[0].recorded_total_cost,'625.90');
 // Missing material evidence and incomplete reservation prevent attestation.
 await db.query("INSERT INTO job_material_allocations(company_id,id,job_id,inventory_item_id,item_name,unit,reserved_quantity,consumed_quantity,state,reserved_by,settled_by,settled_at) VALUES($1,$2,$3,1,'Bearing','pieces',1,1,'settled',$4,$4,NOW())",[A,randomUUID(),jobA,ownerA]);
 s=(await read()).summary;assert.equal(s.material_cost_missing,1);assert.equal(s.eligible_for_review,false);assert.equal(s.reviewed_contribution,null);
 await assert.rejects(tx(actor,()=>svc.review(client,actor,jobA,{...reviewInput,request_id:randomUUID(),snapshot:s.snapshot})),/missing actual material/);
 // Real finance summary SQL, with drafts/cancelled invoices, foreign rows, and a settled AR schedule.
 await db.exec("ALTER TABLE invoices ADD COLUMN total_amount numeric(16,2),ADD COLUMN amount_paid numeric(16,2),ADD COLUMN cgst numeric(16,2),ADD COLUMN sgst numeric(16,2),ADD COLUMN igst numeric(16,2); CREATE TABLE ar_collection_schedules(company_id uuid,is_paused boolean,due_date date,amount_outstanding numeric(16,2));");
 await db.query("UPDATE invoices SET total_amount=1298,amount_paid=898,cgst=99,sgst=99,igst=0 WHERE id=$1",[invoice]);
 await db.query("INSERT INTO invoices(id,company_id,job_id,status,invoice_number,subtotal,amount_due,is_latest,total_amount,amount_paid,cgst,sgst,igst) VALUES($1,$2,$3,'draft','DRAFT',800,800,TRUE,800,0,0,0,0),($4,$2,$3,'cancelled','CANCEL',700,700,TRUE,700,0,0,0,0)",[randomUUID(),A,jobEmpty,randomUUID()]);
 await db.query("INSERT INTO ar_collection_schedules VALUES($1,FALSE,CURRENT_DATE-1,400),($1,FALSE,CURRENT_DATE-1,0),($2,FALSE,CURRENT_DATE-1,999)",[A,B]);
 const financePath=require.resolve('../routes/finance');let finance;
 Module._load=function(request,parent,...rest){
   if(parent?.filename===financePath&&request==='../db')return {pool:{query:(q,args)=>db.query(q,args)}};
   if(parent?.filename===financePath&&request==='../middleware/authMiddleware')return {authenticateToken:(req,res,next)=>{req.user=actor;next()}};
   if(parent?.filename===financePath&&['../services/invoiceService','../services/arCollectionsService'].includes(request))return {};
   if(parent?.filename===financePath&&request==='./jobActualCosts')return routers;
   return original.call(this,request,parent,...rest);
 };
 try{finance=require(financePath)}finally{Module._load=original;delete require.cache[financePath]}
 app.use('/api/finance',finance);
 const financeResponse=await fetch(base+'/api/finance/summary');assert.equal(financeResponse.status,200);
 const totals=(await financeResponse.json()).summary;
 assert.equal(totals.total_invoiced,1298);assert.equal(totals.total_paid,898);assert.equal(totals.total_tax_invoiced,198);assert.equal(totals.total_outstanding,400);assert.equal(totals.overdue_count,1);assert.equal(totals.overdue_amount,400);

});
