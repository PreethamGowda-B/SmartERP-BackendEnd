'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const svc=require('../services/jobMaterialService');
const {applyForwardMigration,STARTUP_MIGRATIONS}=require('../migrations/forwardMigrationRunner');
const pglite=process.env.SMARTERP_TEST_PGLITE_MODULE;
test('validates decimal amounts without rounding or exponent syntax',()=>{
  assert.equal(svc.decimal('2.125',3),'2.125');
  for(const v of ['-1','1e3','1.0001','NaN','',{},'0']) assert.throws(()=>svc.decimal(v,3),/valid|greater/);
  assert.equal(svc.decimal('0',2,true),'0.00');
});
test('real SQL: reservation, partial consumption, release, replay, tenant isolation and rollback', {skip:!pglite},async t=>{
  const {PGlite}=require(pglite);
  const db=new PGlite();
  t.after(()=>db.close());
  const companyA=randomUUID(),companyB=randomUUID(),ownerA=randomUUID(),ownerB=randomUUID(),employee=randomUUID(),jobA=randomUUID(),jobB=randomUUID(),jobA2=randomUUID();
  await db.exec(`
    CREATE ROLE smarterp_app NOLOGIN;
    CREATE TABLE users(id uuid PRIMARY KEY,company_id uuid,role text,is_active boolean,is_deleted boolean);
    CREATE TABLE jobs(id uuid PRIMARY KEY,company_id uuid,status text,state text,source text,approval_status text);
    CREATE TABLE inventory_items(id serial PRIMARY KEY,company_id uuid,name text,quantity numeric,unit text,is_deleted boolean,updated_at timestamptz,updated_by uuid);
    CREATE TABLE material_requests(id serial PRIMARY KEY,company_id uuid,job_id uuid,item_name text,quantity numeric,unit text,status text,purchase_status text,created_at timestamptz DEFAULT NOW());
    CREATE TABLE invoices(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id uuid,job_id uuid,status text,invoice_number text,subtotal numeric,is_latest boolean,created_at timestamptz DEFAULT NOW());
    CREATE TABLE inventory_stock_transactions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id text,inventory_item_id int,transaction_type text,source_type text,source_reference text,quantity numeric,unit text,performed_by uuid);
    INSERT INTO users VALUES ('${ownerA}','${companyA}','owner',TRUE,FALSE),('${ownerB}','${companyB}','owner',TRUE,FALSE),('${employee}','${companyA}','employee',TRUE,FALSE);
    INSERT INTO jobs VALUES ('${jobA}','${companyA}','in_progress','in_progress','owner','approved'),('${jobA2}','${companyA}','open','open','owner','approved'),('${jobB}','${companyB}','open','open','owner','approved');
    INSERT INTO inventory_items(company_id,name,quantity,unit,is_deleted) VALUES ('${companyA}','Bearing',10,'pieces',FALSE),('${companyB}','Foreign bearing',20,'pieces',FALSE);
    GRANT SELECT,UPDATE ON users,jobs,inventory_items,invoices TO smarterp_app;
    GRANT SELECT ON material_requests TO smarterp_app;
    GRANT SELECT,INSERT ON inventory_stock_transactions TO smarterp_app;
  `);
  const sql=fs.readFileSync(path.join(__dirname,'../migrations/064_job_material_allocations.sql'),'utf8');
  assert.ok(!STARTUP_MIGRATIONS.some(m=>m.id==='064_job_material_allocations'));
  const migrationClient={query:async(q,args)=>{if(q.includes('CREATE TABLE job_material_allocations')&&q.includes('CREATE TRIGGER')){await db.exec(q);return {rows:[]};}return db.query(q,args)}};
  assert.equal((await applyForwardMigration(migrationClient,{migrationId:'064_job_material_allocations',sql})).status,'applied');
  await applyForwardMigration(migrationClient,{migrationId:'064_job_material_allocations',sql});
  const actor={companyId:companyA,userId:ownerA,role:'owner'};
  const actorB={companyId:companyB,userId:ownerB,role:'owner'};
  let failIssue=false;
  const client={query:async(q,args)=>{if(failIssue&&q.includes('INSERT INTO inventory_stock_transactions'))throw Error('forced ledger failure');return db.query(q,args)}};
  const inTx=async(actor,fn)=>{
    await db.query('BEGIN');
    try{
      await db.query('SET LOCAL ROLE smarterp_app');
      await db.query("SELECT set_config('app.current_company_id',$1,true)",[actor.companyId]);
      const result=await fn();await db.query('COMMIT');return result;
    }catch(e){await db.query('ROLLBACK');throw e;}
  };
  const key=randomUUID(),otherKey=randomUUID();
  const request={request_id:key,inventory_item_id:'1',quantity:'6.5'};
  async function stock(){return (await db.query('SELECT quantity,reserved_quantity FROM inventory_items WHERE id=1')).rows[0]}
  assert.equal((await inTx(actor,()=>svc.reserve(client,actor,jobA,request))).allocation.state,'reserved');
  assert.deepEqual(await stock(),{quantity:'10',reserved_quantity:'6.500'});
  assert.equal((await inTx(actor,()=>svc.reserve(client,actor,jobA,request))).replayed,true);
  await assert.rejects(inTx(actor,()=>svc.reserve(client,actor,jobA,{...request,quantity:'7'})),/different reservation/);
  await assert.rejects(inTx(actor,()=>svc.reserve(client,actor,jobA2,{...request,request_id:otherKey,quantity:'4'})),/Not enough/);
  await assert.rejects(inTx(actor,()=>svc.reserve(client,actor,jobA,{...request,request_id:otherKey,inventory_item_id:'2'})),/Stock item not found/);
  await assert.rejects(inTx(actor,()=>svc.reserve(client,actor,jobB,{...request,request_id:otherKey})),/Job not found/);
  await assert.rejects(inTx(actor,()=>svc.read(client,{...actor,userId:employee,role:'employee'},jobA,'')),/Only company owners/);
  await assert.rejects(inTx(actorB,()=>svc.settle(client,actorB,jobB,key,{consumed_quantity:'1'})),/Reservation not found/);
  assert.equal((await inTx(actorB,()=>db.query('SELECT * FROM job_material_allocations'))).rows.length,0,'forced RLS hides tenant A');
  await assert.rejects(db.query('UPDATE inventory_items SET quantity=2 WHERE id=1'),/check constraint/);
  await assert.rejects(db.query('UPDATE inventory_items SET is_deleted=TRUE WHERE id=1'),/check constraint/);
  await assert.rejects(db.query("UPDATE inventory_items SET unit='kg' WHERE id=1"),/Release the stock/);
  const input={consumed_quantity:'4.25',actual_cost:'250.50',cost_reference:'Supplier bill 42'};
  failIssue=true; await assert.rejects(inTx(actor,()=>svc.settle(client,actor,jobA,key,input)),/forced ledger failure/);failIssue=false;
  assert.deepEqual(await stock(),{quantity:'10',reserved_quantity:'6.500'});
  await assert.rejects(inTx(actor,()=>svc.settle(client,actor,jobA,key,{...input,consumed_quantity:'7'})),/cannot exceed/);
  assert.equal((await inTx(actor,()=>svc.settle(client,actor,jobA,key,input))).replayed,false);
  assert.equal((await inTx(actor,()=>svc.settle(client,actor,jobA,key,input))).replayed,true);
  await assert.rejects(inTx(actor,()=>svc.settle(client,actor,jobA,key,{...input,actual_cost:'251'})),/different quantities/);
  assert.deepEqual(await stock(),{quantity:'5.750',reserved_quantity:'0.000'});
  const issues=(await db.query('SELECT * FROM inventory_stock_transactions')).rows;
  assert.equal(issues.length,1);assert.equal(Number(issues[0].quantity),4.25);
  assert.equal((await db.query('SELECT open_material_reservations FROM jobs WHERE id=$1',[jobA])).rows[0].open_material_reservations,0);
  const data=await inTx(actor,()=>svc.read(client,actor,jobA,'bearing'));
  await assert.rejects(db.query("UPDATE job_material_allocations SET consumed_quantity=1 WHERE id=$1",[key]),/immutable/);
  await assert.rejects(db.query("UPDATE job_material_allocations SET actual_cost=1 WHERE id=$1",[key]),/immutable/);
  assert.equal(data.summary.recorded_material_cost,'250.50');assert.equal(data.items.length,1);assert.equal(data.invoice,null);
  await inTx(actor,()=>svc.reserve(client,actor,jobA2,{...request,request_id:otherKey,quantity:'2'}));
  await db.query("UPDATE jobs SET status='cancelled' WHERE id=$1",[jobA2]);
  await inTx(actor,()=>svc.settle(client,actor,jobA2,otherKey,{consumed_quantity:'0'}));
  assert.deepEqual(await stock(),{quantity:'5.750',reserved_quantity:'0.000'});
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM inventory_stock_transactions')).rows[0].count,1);
  await assert.rejects(db.query('DELETE FROM jobs WHERE id=$1',[jobA]),/foreign key/);
  const laterKey=randomUUID();
  await inTx(actor,()=>svc.reserve(client,actor,jobA,{...request,request_id:laterKey,quantity:'1'}));
  await inTx(actor,()=>svc.settle(client,actor,jobA,laterKey,{consumed_quantity:'1'}));
  assert.equal((await inTx(actor,()=>svc.read(client,actor,jobA,''))).summary.missing_cost_count,1);
  assert.equal((await inTx(actor,()=>svc.recordCost(client,actor,jobA,laterKey,{actual_cost:'0',cost_reference:'No charge supplier sample'}))).allocation.actual_cost,'0.00');
  assert.equal((await inTx(actor,()=>svc.recordCost(client,actor,jobA,laterKey,{actual_cost:'0',cost_reference:'No charge supplier sample'}))).replayed,true);
  assert.equal((await inTx(actor,()=>svc.settle(client,actor,jobA,laterKey,{consumed_quantity:'1'}))).replayed,true);
  await assert.rejects(inTx(actor,()=>svc.recordCost(client,actor,jobA,laterKey,{actual_cost:'8',cost_reference:'Different reference'})),/already recorded/);
  assert.equal((await inTx(actor,()=>svc.read(client,actor,jobA,''))).summary.missing_cost_count,0);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM inventory_stock_transactions')).rows[0].count,2);
  const express=require('express'),Module=require('node:module');
  const routePath=require.resolve('../routes/jobMaterials');
  const original=Module._load;
  const mockPool={connect:async()=>({query:async(q,args)=>{
    if(q==='BEGIN'){await db.query(q);await db.query('SET LOCAL ROLE smarterp_app');await db.query("SELECT set_config('app.current_company_id',$1,true)",[companyA]);return {rows:[]};}
    return db.query(q,args);
  },release(){}})};
  let router;
  Module._load=function(request,parent,...rest){
    if(parent?.filename===routePath&&request==='../db')return {pool:mockPool};
    if(parent?.filename===routePath&&request==='../middleware/authMiddleware')return {authenticateToken:(req,res,next)=>{req.user=req.headers['x-test-role']==='employee'?{...actor,role:'employee'}:actor;next()}};
    return original.call(this,request,parent,...rest);
  };
  try{router=require(routePath)}finally{Module._load=original;delete require.cache[routePath]}
  const app=express();app.use(express.json());app.use('/api/jobs/:jobId/materials',router);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port+'/api/jobs/';
  const f=await fetch(base+jobA+'/materials');assert.equal(f.status,200);assert.equal((await f.json()).summary.open_count,0);
  const denied=await fetch(base+jobA+'/materials',{headers:{'x-test-role':'employee'}});assert.equal(denied.status,403);
  const foreign=await fetch(base+jobB+'/materials');assert.equal(foreign.status,404);
  const httpKey=randomUUID();
  const body=JSON.stringify({request_id:httpKey,inventory_item_id:'1',quantity:'1'});
  const post=()=>fetch(base+jobA+'/materials',{method:'POST',headers:{'Content-Type':'application/json'},body});
  const first=await post();assert.equal(first.status,200);assert.equal((await first.json()).replayed,false);
  const replay=await post();assert.equal(replay.status,200);assert.equal((await replay.json()).replayed,true);
  const released=await fetch(base+jobA+'/materials/'+httpKey+'/settle',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consumed_quantity:'0'})});assert.equal(released.status,200);
  // Production uses integer inventory_items.quantity. Reject fractions on
  // reservation and settlement before the physical stock or ledger can round.
  await db.exec('ALTER TABLE inventory_items ALTER COLUMN quantity TYPE integer USING quantity::integer; ALTER TABLE inventory_stock_transactions ALTER COLUMN quantity TYPE integer USING quantity::integer');
  const stockBefore=(await db.query('SELECT quantity,reserved_quantity FROM inventory_items WHERE id=1')).rows[0];
  const scaleResponse=await fetch(base+jobA+'/materials');assert.equal((await scaleResponse.json()).quantityScale,0);
  const fractionalKey=randomUUID();
  const fraction=await fetch(base+jobA+'/materials',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request_id:fractionalKey,inventory_item_id:'1',quantity:'1.5'})});
  assert.equal(fraction.status,400);assert.match((await fraction.json()).message,/whole units/);
  assert.deepEqual((await db.query('SELECT quantity,reserved_quantity FROM inventory_items WHERE id=1')).rows[0],stockBefore);
  const integerKey=randomUUID();
  const integerHold=await fetch(base+jobA+'/materials',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request_id:integerKey,inventory_item_id:'1',quantity:'2'})});
  assert.equal(integerHold.status,200);
  const integerEndpoint=base+jobA+'/materials/'+integerKey+'/settle';
  const fractionSettlement=await fetch(integerEndpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consumed_quantity:'0.5'})});
  assert.equal(fractionSettlement.status,400);
  assert.equal((await db.query('SELECT quantity FROM inventory_items WHERE id=1')).rows[0].quantity,stockBefore.quantity);
  const integerSettlement=await fetch(integerEndpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consumed_quantity:'1'})});
  assert.equal(integerSettlement.status,200);
  assert.equal((await db.query('SELECT quantity FROM inventory_items WHERE id=1')).rows[0].quantity,stockBefore.quantity-1);


});
