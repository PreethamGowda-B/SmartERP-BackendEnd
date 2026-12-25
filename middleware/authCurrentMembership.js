'use strict';
// Do not cache resolved membership: a token issued before a company transfer,
// role change, deletion or suspension must never authorize the previous tenant.
const inFlightByPool=new WeakMap();
const staffSql=`SELECT u.id::text AS account_id,u.company_id::text AS company_id,LOWER(u.role::text) AS role,u.email,
 u.is_active,COALESCE(NULLIF(to_jsonb(u)->>'status',''),'active') AS account_status,
 COALESCE(to_jsonb(u)->>'is_deleted','false') AS is_deleted,
 c.id::text AS current_company_id,COALESCE(to_jsonb(c)->>'status','active') AS company_status,
 COALESCE(to_jsonb(c)->'settings'->>'is_suspended','false') AS company_suspended
 FROM users u LEFT JOIN companies c ON c.id::text=u.company_id::text WHERE u.id::text=$1 LIMIT 1`;
const customerSql=`SELECT u.id::text AS account_id,u.company_id::text AS company_id,'customer'::text AS role,u.email,
 COALESCE(NULLIF(to_jsonb(u)->>'is_active',''),'true') AS is_active,
 COALESCE(NULLIF(to_jsonb(u)->>'status',''),'active') AS account_status,
 COALESCE(to_jsonb(u)->>'is_deleted','false') AS is_deleted,
 c.id::text AS current_company_id,COALESCE(to_jsonb(c)->>'status','active') AS company_status,
 COALESCE(to_jsonb(c)->'settings'->>'is_suspended','false') AS company_suspended
 FROM customers u LEFT JOIN companies c ON c.id::text=u.company_id::text WHERE u.id::text=$1 LIMIT 1`;
const norm=v=>String(v??'').trim();
const lower=v=>norm(v).toLowerCase();
function normalizedClaims(payload,customer=false,{allowUnlinkedEmployee=false}={}){
 if(!payload||typeof payload!=='object'||payload.purpose||payload.type&&payload.type!=='access')return null;
 const identities=[payload.id,payload.userId,customer?payload.customerId:null].filter(v=>v!=null&&norm(v)!=='').map(norm);
 const tenants=[payload.companyId,payload.company_id].filter(v=>v!=null&&norm(v)!=='').map(norm);
 const role=lower(payload.role);
 if(!identities.length||new Set(identities).size!==1||new Set(tenants).size>1||!role||customer&&role!=='customer'||!customer&&role==='customer')return null;
 // Only platform users (and unlinked employees on explicit onboarding/profile
 // routes) may have no company. Older staff tokens without a signed company
 // must be refreshed, not silently rebound to a new company.
 const unlinkedEmployeeAllowed=!customer&&allowUnlinkedEmployee&&role==='employee';
 if(role!=='super_admin'&&!unlinkedEmployeeAllowed&&!tenants.length)return null;
 return {id:identities[0],companyId:tenants[0]||null,role};
}
async function lookup(pool,id,customer){
 let map=inFlightByPool.get(pool);if(!map){map=new Map();inFlightByPool.set(pool,map)}
 const key=(customer?'customer:':'staff:')+id;
 let pending=map.get(key);
 if(!pending){
  pending=Promise.resolve().then(()=>pool.query(customer?customerSql:staffSql,[id])).then(r=>r.rows[0]||null).finally(()=>{if(map.get(key)===pending)map.delete(key)});
  map.set(key,pending);
 }
 return pending;
}
async function verifyCurrentMembership({pool,claims,customer=false,allowUnlinkedEmployee=false}){
 if(!claims)return {allowed:false,reason:'invalid_access_claims'};
 const row=await lookup(pool,claims.id,customer);
 if(!row)return {allowed:false,reason:'account_missing'};
 if(lower(row.is_active)!=='true'||lower(row.is_deleted)==='true'||['suspended','inactive','disabled','deleted'].includes(lower(row.account_status)))return {allowed:false,reason:'account_suspended'};
 if(lower(row.role)!==claims.role||norm(row.company_id)!==norm(claims.companyId))return {allowed:false,reason:'membership_changed'};
 const isUnlinkedEmployee=!customer&&allowUnlinkedEmployee&&claims.role==='employee'&&claims.companyId===null;
 if(claims.role!=='super_admin'&&!isUnlinkedEmployee){
  if(!row.current_company_id||norm(row.current_company_id)!==norm(row.company_id))return {allowed:false,reason:'company_missing'};
  if(['suspended','inactive','disabled','deleted'].includes(lower(row.company_status))||lower(row.company_suspended)==='true')return {allowed:false,reason:'your_company_is_suspended'};
 }
 return {allowed:true,id:String(row.account_id),companyId:row.company_id==null?null:String(row.company_id),role:lower(row.role),email:row.email};
}
module.exports={normalizedClaims,verifyCurrentMembership};
