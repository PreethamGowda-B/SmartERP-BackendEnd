'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {normalizedClaims,verifyCurrentMembership}=require('../middleware/authCurrentMembership');
const current={account_id:'user',company_id:'A',current_company_id:'A',role:'owner',email:'fixture@example.test',is_active:true,is_deleted:'false',account_status:'active',company_status:'active',company_suspended:'false'};
const claim=normalizedClaims({id:'user',companyId:'A',role:'owner'});
test('temporary or ambiguous tokens cannot authenticate as staff or customer',()=>{
 assert.equal(normalizedClaims({id:'user',role:'owner'}),null);
 assert.equal(normalizedClaims({id:'user',userId:'different',companyId:'A',role:'owner'}),null);
 assert.equal(normalizedClaims({id:'user',companyId:'A',company_id:'B',role:'owner'}),null);
 assert.equal(normalizedClaims({id:'user',companyId:'A',role:'owner',purpose:'onboarding'}),null);
 assert.equal(normalizedClaims({id:'user',role:'customer',companyId:'A'}),null);
 assert.equal(normalizedClaims({customerId:'client',company_id:'A',role:'customer'},true).id,'client');
 assert.equal(normalizedClaims({role:'customer',companyId:'A'},true),null);
 assert.deepEqual(normalizedClaims({id:'platform',role:'super_admin'}),{id:'platform',companyId:null,role:'super_admin'});
});
test('authoritative membership rejects stale claims, disabled/deleted user and company suspension',async()=>{
 let row={...current};const pool={query:async()=>({rows:row?[row]:[]})};
 assert.equal((await verifyCurrentMembership({pool,claims:claim})).allowed,true);
 for(const change of [{role:'employee'},{company_id:'B',current_company_id:'B'},{is_deleted:'true'},{is_active:false},{account_status:'suspended'},{company_status:'suspended'},{company_suspended:'true'},{current_company_id:null}]){
  row={...current,...change};assert.equal((await verifyCurrentMembership({pool,claims:claim})).allowed,false,JSON.stringify(change));
 }
 row=null;assert.equal((await verifyCurrentMembership({pool,claims:claim})).allowed,false);
 await assert.rejects(verifyCurrentMembership({pool:{query:async()=>{throw Error('offline')}},claims:claim}),/offline/);
});
test('resolved authorization is not cached, but concurrent lookups can coalesce',async()=>{
 let calls=0,finish,row={...current};const pool={query(){calls++;if(calls===1)return new Promise(resolve=>{finish=resolve});return Promise.resolve({rows:[row]})}};
 const a=verifyCurrentMembership({pool,claims:claim}),b=verifyCurrentMembership({pool,claims:claim});await new Promise(r=>setImmediate(r));assert.equal(calls,1);finish({rows:[row]});assert.ok((await Promise.all([a,b])).every(r=>r.allowed));
 row={...row,role:'employee'};assert.equal((await verifyCurrentMembership({pool,claims:claim})).allowed,false);assert.equal(calls,2);
});
test('unlinked employee tokens are accepted only on opt-in onboarding/profile checks',async()=>{
 assert.equal(normalizedClaims({id:'emp',role:'employee'}),null);
 assert.equal(normalizedClaims({id:'owner',role:'owner'},false,{allowUnlinkedEmployee:true}),null);
 assert.equal(normalizedClaims({id:'hr',role:'hr'},false,{allowUnlinkedEmployee:true}),null);
 assert.equal(normalizedClaims({id:'emp',role:'employee',purpose:'onboarding'},false,{allowUnlinkedEmployee:true}),null);
 assert.equal(normalizedClaims({id:'cust',role:'customer'},true,{allowUnlinkedEmployee:true}),null);
 const empClaim=normalizedClaims({id:'emp',role:'employee',companyId:null},false,{allowUnlinkedEmployee:true});
 assert.deepEqual(empClaim,{id:'emp',companyId:null,role:'employee'});
 const unlinkedRow={account_id:'emp',company_id:null,current_company_id:null,role:'employee',email:'emp@example.test',is_active:true,is_deleted:'false',account_status:'active',company_status:'active',company_suspended:'false'};
 let row={...unlinkedRow};
 const pool={query:async()=>({rows:row?[row]:[]})};
 assert.equal((await verifyCurrentMembership({pool,claims:empClaim})).allowed,false);
 assert.equal((await verifyCurrentMembership({pool,claims:empClaim,allowUnlinkedEmployee:true})).allowed,true);
 for(const change of [{company_id:'A',current_company_id:'A'},{role:'owner'},{is_active:false},{is_deleted:'true'},{account_status:'suspended'}]){
  row={...unlinkedRow,...change};
  assert.equal((await verifyCurrentMembership({pool,claims:empClaim,allowUnlinkedEmployee:true})).allowed,false,JSON.stringify(change));
 }
});
