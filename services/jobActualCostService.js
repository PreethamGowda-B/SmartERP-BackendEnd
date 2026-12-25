'use strict';
const {createHash}=require('node:crypto');
const {lockJob}=require('./jobCloseoutService');
const {decimal}=require('./jobMaterialService');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CATEGORIES=['labor','travel','overhead','other'];
class CostError extends Error {constructor(statusCode,message){super(message);this.statusCode=statusCode}}
const fail=(s,m)=>{throw new CostError(s,m)};
function required(value,label,min,max){if(typeof value!=='string'||value.trim().length<min||value.trim().length>max)fail(400,label+' must contain '+min+' to '+max+' characters.');return value.trim()}
function requestId(value){if(typeof value!=='string'||!UUID.test(value))fail(400,'A valid request ID is required.');return value.toLowerCase()}
function date(value) {
 const today=new Date(Date.now()+19800000).toISOString().slice(0,10);
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value<'1900-01-01'||value>today)fail(400,'Enter an actual incurred date, not a future date.');
 const d=new Date(value+'T00:00:00Z');if(!Number.isFinite(d.valueOf())||d.toISOString().slice(0,10)!==value)fail(400,'Invalid incurred date.');return value;
}
function cents(value){if(value==null)return null;const m=/^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));if(!m)fail(409,'A financial amount needs reconciliation.');return(m[1]?-1n:1n)*(BigInt(m[2])*100n+BigInt((m[3]||'').padEnd(2,'0')))}
function money(n){if(n===null)return null;const abs=n<0n?-n:n;return(n<0n?'-':'')+String(abs/100n)+'.'+String(abs%100n).padStart(2,'0')}
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
async function owner(client,actor){
 const companyId=String(actor?.companyId||actor?.company_id||''),actorId=String(actor?.userId||actor?.id||'');
 if(!companyId||!actorId||!['owner','admin'].includes(String(actor?.role||'').toLowerCase()))fail(403,'Only owners or administrators can access internal job costs.');
 const member=await client.query("SELECT id FROM users WHERE id::text=$1 AND company_id::text=$2 AND LOWER(role) IN ('owner','admin') AND COALESCE(is_active,TRUE) AND NOT COALESCE(is_deleted,FALSE)",[actorId,companyId]);
 if(!member.rows.length)fail(403,'Current company membership is required.');return {companyId,actorId};
}
async function jobContext(client,actor,jobId){const ctx=await owner(client,actor);if(!UUID.test(String(jobId)))fail(404,'Job not found.');const job=await lockJob(client,ctx.companyId,jobId);return {...ctx,job}}
const summarySql=`
SELECT j.id::text AS job_id,j.title,j.status AS job_status,j.state AS job_state,j.completion_version,j.open_material_reservations,j.created_at,
 m.allocation_count,m.open_count,m.missing_cost_count,m.consumed_count,m.material_cost,
 c.entry_count,c.labor,c.travel,c.overhead,c.other,
 i.id::text AS invoice_id,i.invoice_number,i.status AS invoice_status,i.subtotal::text AS invoiced_subtotal,i.amount_due::text AS amount_due,
 r.id::text AS review_id,r.snapshot_hash AS reviewed_hash,r.review_reference,r.reviewed_at
FROM jobs j
LEFT JOIN LATERAL (
 SELECT COUNT(*)::int allocation_count,COUNT(*) FILTER(WHERE state='reserved')::int open_count,
 COUNT(*) FILTER(WHERE consumed_quantity>0 AND actual_cost IS NULL)::int missing_cost_count,COUNT(*) FILTER(WHERE consumed_quantity>0)::int consumed_count,
 COALESCE(SUM(actual_cost),0)::text material_cost FROM job_material_allocations WHERE company_id=$1 AND job_id=j.id
) m ON TRUE
LEFT JOIN LATERAL (
 SELECT COUNT(*)::int entry_count,
 COALESCE(SUM(CASE WHEN entry_type='reversal' THEN -amount ELSE amount END) FILTER(WHERE category='labor'),0)::text labor,
 COALESCE(SUM(CASE WHEN entry_type='reversal' THEN -amount ELSE amount END) FILTER(WHERE category='travel'),0)::text travel,
 COALESCE(SUM(CASE WHEN entry_type='reversal' THEN -amount ELSE amount END) FILTER(WHERE category='overhead'),0)::text overhead,
 COALESCE(SUM(CASE WHEN entry_type='reversal' THEN -amount ELSE amount END) FILTER(WHERE category='other'),0)::text other
 FROM job_actual_cost_entries WHERE company_id=$1 AND job_id=j.id
) c ON TRUE
LEFT JOIN LATERAL (
 SELECT id,invoice_number,status,subtotal,amount_due FROM invoices WHERE company_id::text=$1 AND job_id::text=j.id::text AND is_latest=TRUE AND status NOT IN ('draft','cancelled','void','superseded') ORDER BY created_at DESC,id DESC LIMIT 1
) i ON TRUE
LEFT JOIN LATERAL (
 SELECT id,snapshot_hash,review_reference,reviewed_at FROM job_cost_reviews WHERE company_id=$1 AND job_id=j.id ORDER BY reviewed_at DESC,id DESC LIMIT 1
) r ON TRUE WHERE j.company_id::text=$1`;
function present(row){
 const material=cents(row.material_cost),costs=Object.fromEntries(CATEGORIES.map(k=>[k,cents(row[k])])),total=material+Object.values(costs).reduce((s,n)=>s+n,0n),revenue=cents(row.invoiced_subtotal);
 const validInvoice=!!row.invoice_id&&revenue!==null&&revenue>=0n&&['issued','sent','viewed','paid','partially_paid','overdue'].includes(String(row.invoice_status||'').toLowerCase());
 const completed=Number(row.completion_version)>0&&['completed','billed_and_closed','closed','invoiced','paid'].includes(String(row.job_status||'').toLowerCase())&&!['cancelled','archived'].includes(String(row.job_state||'').toLowerCase());
 const blockers=[];
 if(!completed)blockers.push('Job completion has not been verified for the current workflow.');
 if(!validInvoice)blockers.push('A non-disputed issued invoice is needed.');
 if(Number(row.open_count)>0||Number(row.open_material_reservations)!==Number(row.open_count))blockers.push('Resolve and reconcile open material reservations.');
 if(Number(row.missing_cost_count)>0)blockers.push('Record missing actual material costs.');
 if(total<0n||Object.values(costs).some(n=>n<0n))blockers.push('Cost ledger reconciliation is needed.');
 const snapshot=hash([String(row.job_id),Number(row.completion_version),completed,validInvoice,row.invoice_id,money(revenue),Number(row.allocation_count),Number(row.open_count),Number(row.consumed_count),Number(row.missing_cost_count),Number(row.entry_count),money(material),...CATEGORIES.map(k=>money(costs[k]))]);
 const reviewed=blockers.length===0&&row.reviewed_hash===snapshot;
 return {job_id:row.job_id,title:row.title,job_status:row.job_status,invoice_id:row.invoice_id,invoice_number:row.invoice_number,invoice_status:row.invoice_status,invoiced_subtotal:money(revenue),amount_due:row.amount_due,material_cost:money(material),...Object.fromEntries(CATEGORIES.map(k=>[k,money(costs[k])])),recorded_total_cost:money(total),recorded_contribution:validInvoice?money(revenue-total):null,reviewed_contribution:reviewed?money(revenue-total):null,material_cost_missing:Number(row.missing_cost_count),open_reservations:Number(row.open_count),entry_count:Number(row.entry_count),status:reviewed?'reviewed':row.review_id?'review_stale':'unreviewed',eligible_for_review:blockers.length===0,blockers,snapshot,reviewed_at:row.reviewed_at,review_reference:row.review_reference};
}
async function summary(client,companyId,jobId){const result=await client.query(summarySql+' AND j.id::text=$2',[companyId,String(jobId)]);if(!result.rows.length)fail(404,'Job not found.');return present(result.rows[0])}
async function replay(client,ctx,id,expected){
 const row=(await client.query('SELECT *,incurred_on::text AS incurred_date FROM job_actual_cost_entries WHERE company_id=$1 AND id=$2',[ctx.companyId,id])).rows[0];
 if(!row)return null;
 if(String(row.job_id)!==String(ctx.job.id)||String(row.recorded_by)!==ctx.actorId||row.entry_type!==expected.entry_type||row.category!==expected.category||money(cents(row.amount))!==expected.amount||row.incurred_date!==expected.incurred_on||row.evidence_reference!==expected.evidence_reference||row.description!==expected.description||String(row.reverses_id||'')!==String(expected.reverses_id||''))fail(409,'This request ID was already used for different cost details.');return {entry:row,replayed:true};
}
async function add(client,actor,jobId,input){
 const ctx=await jobContext(client,actor,jobId),id=requestId(input.request_id);
 if(!CATEGORIES.includes(input.category))fail(400,'Select labor, travel, overhead or other. Material costs belong in the stock workflow.');
 const data={entry_type:'cost',category:input.category,amount:decimal(input.amount,2),incurred_on:date(input.incurred_on),evidence_reference:required(input.evidence_reference,'Evidence reference',3,250),description:required(input.description,'Description',3,500),reverses_id:null};
 const previous=await replay(client,ctx,id,data);if(previous)return previous;
 const entry=(await client.query("INSERT INTO job_actual_cost_entries(company_id,id,job_id,category,entry_type,amount,incurred_on,evidence_reference,description,recorded_by) VALUES($1,$2,$3,$4,'cost',$5,$6,$7,$8,$9) RETURNING *",[ctx.companyId,id,ctx.job.id,data.category,data.amount,data.incurred_on,data.evidence_reference,data.description,ctx.actorId])).rows[0];return {entry,replayed:false};
}
async function reverse(client,actor,jobId,originalId,input){
 const ctx=await jobContext(client,actor,jobId),id=requestId(input.request_id);
 if(!UUID.test(String(originalId)))fail(404,'Cost entry not found.');
 const original=(await client.query("SELECT *,incurred_on::text AS incurred_date FROM job_actual_cost_entries WHERE company_id=$1 AND job_id=$2 AND id=$3 AND entry_type='cost'",[ctx.companyId,ctx.job.id,originalId])).rows[0];if(!original)fail(404,'Cost entry not found.');
 const data={entry_type:'reversal',category:original.category,amount:money(cents(original.amount)),incurred_on:original.incurred_date,evidence_reference:required(input.evidence_reference,'Correction evidence',3,250),description:required(input.description,'Correction reason',8,500),reverses_id:original.id};
 const previous=await replay(client,ctx,id,data);if(previous)return previous;
 if((await client.query('SELECT id FROM job_actual_cost_entries WHERE company_id=$1 AND reverses_id=$2',[ctx.companyId,original.id])).rows.length)fail(409,'This cost has already been reversed.');
 const entry=(await client.query("INSERT INTO job_actual_cost_entries(company_id,id,job_id,category,entry_type,amount,incurred_on,evidence_reference,description,reverses_id,recorded_by) VALUES($1,$2,$3,$4,'reversal',$5,$6,$7,$8,$9,$10) RETURNING *",[ctx.companyId,id,ctx.job.id,data.category,data.amount,data.incurred_on,data.evidence_reference,data.description,data.reverses_id,ctx.actorId])).rows[0];return {entry,replayed:false};
}
async function read(client,actor,jobId){
 const ctx=await jobContext(client,actor,jobId),result=await summary(client,ctx.companyId,ctx.job.id);
 const entries=(await client.query("SELECT e.id,e.category,e.entry_type,e.amount::text,e.incurred_on::text,e.evidence_reference,e.description,e.reverses_id,e.recorded_at,EXISTS(SELECT 1 FROM job_actual_cost_entries r WHERE r.company_id=e.company_id AND r.reverses_id=e.id) AS reversed FROM job_actual_cost_entries e WHERE e.company_id=$1 AND e.job_id=$2 ORDER BY e.recorded_at DESC,e.id DESC LIMIT 500",[ctx.companyId,ctx.job.id])).rows;return {summary:result,entries};
}
async function review(client,actor,jobId,input){
 const ctx=await jobContext(client,actor,jobId),id=requestId(input.request_id),reference=required(input.review_reference,'Review evidence',8,500);
 if(input.confirm_all_costs!==true||typeof input.snapshot!=='string'||!/^[a-f0-9]{64}$/.test(input.snapshot))fail(400,'Confirm all actual costs, including zero and non-applicable categories, have been reviewed.');
 const existing=(await client.query('SELECT * FROM job_cost_reviews WHERE company_id=$1 AND id=$2',[ctx.companyId,id])).rows[0];
 if(existing){if(String(existing.job_id)!==String(ctx.job.id)||String(existing.reviewed_by)!==ctx.actorId||existing.snapshot_hash!==input.snapshot||existing.review_reference!==reference)fail(409,'Review request ID already used for a different snapshot.');return {review:existing,replayed:true}}
 const current=await summary(client,ctx.companyId,ctx.job.id);if(!current.eligible_for_review)fail(409,current.blockers.join(' '));if(current.snapshot!==input.snapshot)fail(409,'Job costs or invoice changed; refresh and review again.');
 const row=(await client.query('INSERT INTO job_cost_reviews(company_id,id,job_id,snapshot_hash,review_reference,reviewed_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[ctx.companyId,id,ctx.job.id,current.snapshot,reference,ctx.actorId])).rows[0];return {review:row,replayed:false};
}
async function report(client,actor,input){
 const {companyId}=await owner(client,actor),search=typeof input.search==='string'?input.search.trim().slice(0,100):'',page=Math.min(10000,Math.max(1,parseInt(input.page,10)||1)),limit=25;
 const filter=" AND POSITION(LOWER($2) IN LOWER(COALESCE(j.title,'')))>0";
 const count=(await client.query('SELECT COUNT(*)::int AS total FROM jobs j WHERE j.company_id::text=$1'+filter,[companyId,search])).rows[0].total;
 const pagedSql=summarySql.replace('FROM jobs j','FROM (SELECT * FROM jobs j WHERE j.company_id::text=$1'+filter+' ORDER BY created_at DESC NULLS LAST,id DESC LIMIT $3 OFFSET $4) j');
 const result=await client.query(pagedSql+' ORDER BY j.created_at DESC NULLS LAST,j.id DESC',[companyId,search,limit,(page-1)*limit]);return {jobs:result.rows.map(present),page,page_size:limit,total:count};
}
module.exports={add,reverse,read,review,report,present,cents,money,date};
