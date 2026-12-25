'use strict';
const { isInternalNotificationRole } = require('../utils/notificationAudience');

function safeData(value){
  if(typeof value==='string'){try{return JSON.parse(value)||{}}catch{return {}}}
  return value && typeof value==='object' ? value : {};
}
function safePortalUrl(url, role) {
  const base=role==='super_admin'?'/superadmin':role==='hr'?'/hr':role==='employee'?'/employee':'/owner';
  const fallback=role==='super_admin'?base:base+'/notifications';
  if(typeof url!=='string'||!url.startsWith('/')||url.startsWith('//')||url.includes('\\')||/[\r\n]/.test(url))return fallback;
  try{
    const parsed=new URL(url,'https://smarterp.invalid');
    if(parsed.origin!=='https://smarterp.invalid'||!(parsed.pathname===base||parsed.pathname.startsWith(base+'/')))return fallback;
    return (parsed.pathname+parsed.search+parsed.hash).slice(0,700);
  }catch{return fallback}
}
function buildPersistedPush(notification,now=new Date()){
  const data=safeData(notification.data),type=String(notification.type||'system'),role=String(notification.recipient_role||'employee');
  if(['employee_clock_in','employee_clock_out','job_review_reminder'].includes(type)&&!['owner','admin'].includes(role))return null;
  if(['attendance_reminder','job_followup'].includes(type)&&role!=='employee')return null;
  const expiry=data.expires_at ? Date.parse(data.expires_at) : null;
  if(expiry!==null && (!Number.isFinite(expiry)||expiry<=now.getTime()))return null;
  const privateType=/payroll|salary|message|chat|security|password|otp/i.test(type);
  const title=privateType?(/payroll|salary/i.test(type)?'Payroll update':'SmartERP notification'):String(notification.title||'SmartERP notification').slice(0,140);
  const body=privateType?'Open SmartERP to view the update.':String(notification.message||'Open SmartERP to review your notification.').slice(0,220);
  return {title,body,data:{
    type, notificationId:String(notification.id),
    recipient_id:String(notification.user_id),recipient_company_id:String(notification.company_id??''),recipient_role:role,
    url:safePortalUrl(data.url,role),
    ...(expiry!==null?{expires_at:new Date(expiry).toISOString()}:{}),
  }};
}

// This private server-side delivery path is invoked only after persistence.
// user_devices RLS is intentionally owner-only. Re-read the exact persisted
// notification and current membership before using the narrowly scoped system
// context to find its destination devices; never expose a device token to API
// users or turn RLS off in a browser request.
async function deliverPersistedPush(ids,{queryable,runInternal,send,now=new Date()}){
  const unique=[...new Set(ids.filter(v=>v!=null).map(String))].slice(0,100);
  if(!unique.length)return {attempted:0};
  const result=await runInternal(()=>queryable.query(
    `SELECT n.id,n.user_id,n.company_id,n.type,n.title,n.message,n.data,u.role AS recipient_role,d.fcm_token
     FROM notifications n
     JOIN users u ON u.id::text=n.user_id::text
       AND u.company_id::text IS NOT DISTINCT FROM n.company_id::text AND u.is_active = TRUE
     JOIN user_devices d ON d.user_id::text=u.id::text
     LEFT JOIN companies c ON c.id::text=u.company_id::text
     WHERE n.id::text=ANY($1::text[])
       AND (u.company_id IS NULL AND u.role='super_admin' OR COALESCE(c.status,'active')='active' AND c.id IS NOT NULL AND COALESCE(to_jsonb(c)->'settings'->>'is_suspended','false') <> 'true')
       AND u.role IN ('owner','admin','hr','employee','super_admin')`,[unique]));
  const grouped=new Map();
  for(const row of result.rows){
    if(!isInternalNotificationRole(row.recipient_role)||!row.fcm_token)continue;
    if(!grouped.has(String(row.id)))grouped.set(String(row.id),{row,tokens:new Set()});
    grouped.get(String(row.id)).tokens.add(row.fcm_token);
  }
  let attempted=0,failed=0;
  for(const {row,tokens} of grouped.values()){
    const payload=buildPersistedPush(row,now);
    if(!payload)continue;
    attempted++;
    try{
      const sent=await send([...tokens],payload.title,payload.body,payload.data);
      if(sent?.failedTokens?.length){
        // Only permanently invalid tokens are returned by firebaseService.
        await runInternal(()=>queryable.query(
          'DELETE FROM user_devices WHERE user_id::text=$1::text AND fcm_token=ANY($2::text[])',
          [String(row.user_id),sent.failedTokens.filter(token=>tokens.has(token))]));
      }
    }catch(_){failed++;}
  }
  return {attempted,failed};
}
module.exports={buildPersistedPush,safePortalUrl,deliverPersistedPush};
