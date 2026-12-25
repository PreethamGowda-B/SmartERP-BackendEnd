'use strict';

const { lockJob } = require('./jobCloseoutService');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class MaterialError extends Error {
  constructor(statusCode,message) { super(message); this.statusCode=statusCode; }
}
const fail = (status,message) => { throw new MaterialError(status,message); };
function decimal(value, places, allowZero=false) {
  const raw = String(value ?? '');
  const pattern = new RegExp('^\\d{1,9}(?:\\.\\d{1,'+places+'})?$');
  if (!pattern.test(raw)) fail(400,'Enter a valid non-negative decimal amount.');
  const [whole, fraction=''] = raw.split('.');
  const scaled = BigInt(whole)*10n**BigInt(places)+BigInt(fraction.padEnd(places,'0'));
  if (!allowZero && scaled===0n) fail(400,'Quantity must be greater than zero.');
  return (scaled/10n**BigInt(places)).toString()+'.'+(scaled%10n**BigInt(places)).toString().padStart(places,'0');
}
// The existing production stock table uses integer quantities. PostgreSQL
// silently rounds numeric assignments to integer or lower-scale columns.
// The stock and issue-ledger columns must both represent the exact quantity.
async function quantityScale(client) {
  const {rows}=await client.query("SELECT table_name,data_type,numeric_scale FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('inventory_items','inventory_stock_transactions') AND column_name='quantity'");
  if(rows.length!==2)fail(503,'Stock quantity precision is unavailable.');
  const scales=rows.map(r=>{
    if(['smallint','integer','bigint'].includes(r.data_type))return 0;
    if(r.data_type==='numeric')return r.numeric_scale==null?3:Math.max(0,Math.min(3,Number(r.numeric_scale)));
    fail(503,'Stock quantity storage is unsupported.');
  });
  return Math.min(...scales);
}
function requireQuantityScale(amount,scale) {
  if(!Number.isInteger(scale)||scale<0||scale>3)fail(503,'Stock quantity precision is unavailable.');
  const fraction=amount.split('.')[1]||'';
  if(/[1-9]/.test(fraction.slice(scale)))fail(400,scale===0?'This inventory supports whole units only.':'Quantity exceeds supported stock precision ('+scale+' decimal places).');
}
function context(actor) {
  const companyId=String(actor?.companyId||actor?.company_id||'');
  const actorId=String(actor?.userId||actor?.id||'');
  if (!companyId || !actorId || !['owner','admin'].includes(String(actor?.role||'').toLowerCase())) fail(403,'Only company owners or administrators can manage job stock.');
  return {companyId,actorId};
}
async function lockOwnedJob(client, actor, jobId) {
  const {companyId,actorId}=context(actor);
  if(!UUID.test(String(jobId))) fail(404,"Job not found.");
  // Membership is checked independently of the authenticated token.
  const member = await client.query("SELECT id FROM users WHERE id::text=$1 AND company_id::text=$2 AND LOWER(role) IN ('owner','admin') AND COALESCE(is_active,TRUE) AND NOT COALESCE(is_deleted,FALSE)",[actorId,companyId]);
  if (!member.rows.length) fail(403,'Your company membership is no longer active.');
  const job=await lockJob(client,companyId,jobId);
  if (job.open_material_reservations==null) fail(503,'Job stock migration is required.');
  return {companyId,actorId,job};
}
async function reserve(client,actor,jobId,input) {
  const {companyId,actorId,job}=await lockOwnedJob(client,actor,jobId);
  const id=String(input.request_id||'').toLowerCase();
  const itemId=String(input.inventory_item_id||'');
  const quantity=decimal(input.quantity,3);
  if (!UUID.test(id) || !/^\d{1,10}$/.test(itemId) || Number(itemId)>2147483647 || Number(itemId)<1) fail(400,'A valid stock item and request ID are required.');
  const replay=(await client.query('SELECT * FROM job_material_allocations WHERE company_id=$1 AND id=$2 FOR UPDATE',[companyId,id])).rows[0];
  if (replay) {
    if (String(replay.job_id)!==String(job.id)||String(replay.inventory_item_id)!==String(Number(itemId))||decimal(replay.reserved_quantity,3)!==quantity||String(replay.reserved_by)!==actorId) fail(409,'This request ID is already bound to different reservation details.');
    return {allocation:replay,replayed:true};
  }
  if (!['open','assigned','accepted','in_progress','active','paused','waiting_material','waiting_customer','pending'].includes(String(job.status||'').toLowerCase()) || ['cancelled','archived','closed','completed','verified','invoiced','paid','under_review'].includes(String(job.state||'').toLowerCase()) || (String(job.source||'').startsWith('customer') && job.approval_status!=='approved')) fail(409,'Only active, approved jobs can reserve stock.');
  const issued=await client.query("SELECT id FROM invoices WHERE company_id::text=$1 AND job_id::text=$2 AND status NOT IN ('draft','cancelled') LIMIT 1",[companyId,String(job.id)]);
  if (issued.rows.length) fail(409,'An issued invoice already exists for this job.');
  const item=(await client.query("SELECT id,name,unit FROM inventory_items WHERE id=$1 AND company_id::text=$2 AND NOT COALESCE(is_deleted,FALSE) FOR UPDATE",[itemId,companyId])).rows[0];
  if (!item) fail(404,'Stock item not found.');
  if (!item.unit || !String(item.unit).trim()) fail(409,'Set the stock item unit before reserving it.');
  requireQuantityScale(quantity,await quantityScale(client));
  const changed=await client.query("UPDATE inventory_items SET reserved_quantity=reserved_quantity+$1::numeric,updated_at=NOW() WHERE id=$2 AND company_id::text=$3 AND quantity-reserved_quantity >= $1::numeric RETURNING id",[quantity,itemId,companyId]);
  if (!changed.rows.length) fail(409,'Not enough available stock. Receive stock or reduce the reservation.');
  const allocation=(await client.query("INSERT INTO job_material_allocations(company_id,id,job_id,inventory_item_id,item_name,unit,reserved_quantity,reserved_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",[companyId,id,job.id,item.id,item.name,item.unit,quantity,actorId])).rows[0];
  await client.query('UPDATE jobs SET open_material_reservations=open_material_reservations+1 WHERE id=$1 AND company_id::text=$2',[job.id,companyId]);
  return {allocation,replayed:false};
}
async function settle(client,actor,jobId,allocationId,input) {
  const {companyId,actorId,job}=await lockOwnedJob(client,actor,jobId);
  if (!UUID.test(String(allocationId))) fail(404,'Reservation not found.');
  const consumed=decimal(input.consumed_quantity,3,true);
  const cost=input.actual_cost==null||input.actual_cost===''?null:decimal(input.actual_cost,2,true);
  const reference=typeof input.cost_reference==='string'?input.cost_reference.trim():null;
  if ((Number(consumed)===0 && (cost!==null||reference)) || (cost!==null && (!reference||reference.length<3||reference.length>250)) || (cost===null&&reference)) fail(400,'Record a cost only for consumed stock and provide its evidence reference.');
  const row=(await client.query('SELECT *, (cost_recorded_at>settled_at) AS cost_added_later FROM job_material_allocations WHERE company_id=$1 AND id=$2 AND job_id=$3 FOR UPDATE',[companyId,allocationId,job.id])).rows[0];
  if (!row) fail(404,'Reservation not found.');
  if (row.state==='settled') {
    if (decimal(row.consumed_quantity,3,true)!==consumed || !(cost===null&&row.cost_added_later) && ((row.actual_cost==null?null:decimal(row.actual_cost,2,true))!==cost || (row.cost_reference||null)!==(reference||null))) fail(409,'This reservation was already settled with different quantities or cost.');
    return {allocation:row,replayed:true};
  }
  if (Number(consumed)>Number(row.reserved_quantity)) fail(400,'Consumed quantity cannot exceed the reservation.');
  requireQuantityScale(consumed,await quantityScale(client));
  if (Number(consumed)>0) {
    const issued=await client.query("SELECT id FROM invoices WHERE company_id::text=$1 AND job_id::text=$2 AND status NOT IN ('draft','cancelled') LIMIT 1",[companyId,String(job.id)]);
    if (issued.rows.length) fail(409,'An issued invoice already exists. Release unused stock or request a controlled finance correction.');
  }
  const stock=await client.query("UPDATE inventory_items SET reserved_quantity=reserved_quantity-$1::numeric,quantity=quantity-$2::numeric,updated_at=NOW(),updated_by=$3 WHERE id=$4 AND company_id::text=$5 AND reserved_quantity >= $1::numeric AND quantity >= $2::numeric AND unit=$6 AND NOT COALESCE(is_deleted,FALSE) RETURNING id",[row.reserved_quantity,consumed,actorId,row.inventory_item_id,companyId,row.unit]);
  if (!stock.rows.length) fail(409,'Stock reconciliation is required before settlement.');
  if (Number(consumed)>0) await client.query("INSERT INTO inventory_stock_transactions(company_id,inventory_item_id,transaction_type,source_type,source_reference,quantity,unit,performed_by) VALUES($1,$2,'issue','material_issue',$3,$4::numeric,$5,$6)",[companyId,row.inventory_item_id,'JOB-MATERIAL:'+row.id,consumed,row.unit,actorId]);
  const allocation=(await client.query("UPDATE job_material_allocations SET state='settled',consumed_quantity=$1,actual_cost=$2,cost_reference=$3,cost_recorded_by=CASE WHEN $2::numeric IS NOT NULL THEN $4::uuid ELSE NULL END,cost_recorded_at=CASE WHEN $2::numeric IS NOT NULL THEN NOW() ELSE NULL END,settled_by=$4,settled_at=NOW() WHERE company_id=$5 AND id=$6 RETURNING *",[consumed,cost,reference||null,actorId,companyId,row.id])).rows[0];
  const jobUpdate=await client.query('UPDATE jobs SET open_material_reservations=open_material_reservations-1 WHERE id=$1 AND company_id::text=$2 AND open_material_reservations>0 RETURNING id',[job.id,companyId]);
  if (!jobUpdate.rows.length) fail(409,'Job reservation reconciliation is required.');
  return {allocation,replayed:false};
}
async function recordCost(client,actor,jobId,allocationId,input) {
  const {companyId,actorId,job}=await lockOwnedJob(client,actor,jobId);
  if(!UUID.test(String(allocationId))) fail(404,'Reservation not found.');
  const cost=decimal(input.actual_cost,2,true);
  const reference=typeof input.cost_reference==='string'?input.cost_reference.trim():'';
  if(reference.length<3||reference.length>250) fail(400,'A cost evidence reference is required.');
  const row=(await client.query('SELECT * FROM job_material_allocations WHERE company_id=$1 AND id=$2 AND job_id=$3 FOR UPDATE',[companyId,allocationId,job.id])).rows[0];
  if(!row) fail(404,'Reservation not found.');
  if(row.state!=='settled'||Number(row.consumed_quantity)<=0) fail(409,'Only physically consumed stock can have a recorded cost.');
  if(row.actual_cost!=null) {
    if(decimal(row.actual_cost,2,true)!==cost||row.cost_reference!==reference) fail(409,'Cost is already recorded. An audited correction is required.');
    return {allocation:row,replayed:true};
  }
  const allocation=(await client.query('UPDATE job_material_allocations SET actual_cost=$1,cost_reference=$2,cost_recorded_by=$3,cost_recorded_at=NOW() WHERE company_id=$4 AND id=$5 RETURNING *',[cost,reference,actorId,companyId,allocationId])).rows[0];
  return {allocation,replayed:false};
}
async function read(client,actor,jobId,search) {
  const {companyId,job}=await lockOwnedJob(client,actor,jobId);
  const allocations=(await client.query('SELECT * FROM job_material_allocations WHERE company_id=$1 AND job_id=$2 ORDER BY created_at DESC,id LIMIT 500',[companyId,job.id])).rows;
  const summary=(await client.query("SELECT COUNT(*)::int AS allocation_count,COUNT(*) FILTER(WHERE state='reserved')::int AS open_count,COUNT(*) FILTER(WHERE consumed_quantity>0 AND actual_cost IS NULL)::int AS missing_cost_count,COUNT(*) FILTER(WHERE consumed_quantity>0)::int AS consumed_count,SUM(actual_cost) AS recorded_material_cost FROM job_material_allocations WHERE company_id=$1 AND job_id=$2",[companyId,job.id])).rows[0];
  const requests=(await client.query("SELECT id,item_name,quantity,unit,status,purchase_status FROM material_requests WHERE company_id::text=$1 AND job_id::text=$2 ORDER BY created_at DESC,id DESC LIMIT 50",[companyId,String(job.id)])).rows;
  const invoice=(await client.query("SELECT invoice_number,subtotal,status FROM invoices WHERE company_id::text=$1 AND job_id::text=$2 AND is_latest=TRUE AND status NOT IN ('draft','cancelled') ORDER BY created_at DESC LIMIT 1",[companyId,String(job.id)])).rows[0]||null;
  const items=(await client.query("SELECT id,name,unit,quantity,reserved_quantity,quantity-reserved_quantity AS available_quantity FROM inventory_items WHERE company_id::text=$1 AND NOT COALESCE(is_deleted,FALSE) AND quantity>reserved_quantity AND unit IS NOT NULL AND POSITION(LOWER($2) IN LOWER(name))>0 ORDER BY name,id LIMIT 50",[companyId,String(search||'').slice(0,100)])).rows;
  const canReserve=['open','assigned','accepted','in_progress','active','paused','waiting_material','waiting_customer','pending'].includes(String(job.status||'').toLowerCase()) && !invoice && !['cancelled','archived','closed','completed','verified','invoiced','paid','under_review'].includes(String(job.state||'').toLowerCase()) && (!String(job.source||'').startsWith('customer')||job.approval_status==='approved');
  return {allocations,summary,invoice,items,requests,canReserve,quantityScale:await quantityScale(client)};
}
module.exports={reserve,settle,recordCost,read,decimal,quantityScale,requireQuantityScale,MaterialError};
