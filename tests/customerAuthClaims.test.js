const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const Module=require('node:module');
const {storage}=require('../middleware/als');
process.env.JWT_SECRET='isolated-claims-test-secret';
test('customer auth normalizes legacy signed identity/company claims and checks current membership',async()=>{
 const filename=require.resolve('../middleware/customerAuthMiddleware');
 const original=Module._load;
 let currentCompany='company-9';
 Module._load=function(request,parent,...rest){
  if(parent?.filename===filename&&request==='../utils/redis')return {redisClient:{status:'end'}};
  if(parent?.filename===filename&&request==='../db')return {pool:{query:async()=>({rows:[{account_id:'customer-42',company_id:currentCompany,current_company_id:currentCompany,role:'customer',is_active:'true',is_deleted:'false',account_status:'active',company_status:'active',company_suspended:'false'}]})}};
  if(parent?.filename===filename&&request==='../services/sessionLifecycleService')return {recordSessionActivity:()=>{}};
  return original.call(this,request,parent,...rest);
 };
 try{
  const {authenticateCustomer}=require(filename);
  const authenticate=payload=>new Promise(resolve=>{
   const token=jwt.sign(payload,process.env.JWT_SECRET,{expiresIn:'1m'}),req={cookies:{customer_access_token:token},headers:{}};
   const res={statusCode:200,status(code){this.statusCode=code;return this},json(body){resolve({statusCode:this.statusCode,body})}};
   authenticateCustomer(req,res,()=>resolve({customer:req.customer,tenant:storage.getStore()}));
  });
  const payload={customerId:'customer-42',role:'customer',company_id:'company-9'};
  const result=await authenticate(payload);assert.equal(result.customer.id,'customer-42');assert.equal(result.customer.companyId,'company-9');assert.equal(result.tenant.userId,'customer-42');assert.equal(result.tenant.companyId,'company-9');assert.equal(result.tenant.role,'customer');
  currentCompany='other-tenant';assert.equal((await authenticate(payload)).statusCode,401);
 }finally{Module._load=original;delete require.cache[filename]}
});
