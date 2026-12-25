const test = require('node:test');
const assert = require('node:assert/strict');
const Module=require('node:module');
const {storage}=require('../middleware/als');
test('configured Super Admin email cannot elevate an owner; persisted super_admin retains scoped role without bypass',()=>{
 const previous=process.env.SUPER_ADMIN_EMAIL,original=Module._load;
 process.env.SUPER_ADMIN_EMAIL='platform@example.test';
 Module._load=function(request,parent,...rest){if(request==='../utils/securityEmitter')return {emitSecurityEvent:()=>{},SECURITY_EVENT_TYPES:{ADMIN_UNAUTHORIZED:'denied'}};return original.call(this,request,parent,...rest)};
 const {authenticateSuperAdmin}=require('../middleware/adminMiddleware');
 try{
  const response=()=>({statusCode:200,status(code){this.statusCode=code;return this},json(body){this.body=body;return this}});
  const res=response();let called=false;
  authenticateSuperAdmin({user:{email:'PLATFORM@example.test',role:'owner'},headers:{},method:'GET',path:'/announcements'},res,()=>{called=true});
  assert.equal(called,false);assert.equal(res.statusCode,403);
  storage.run({companyId:null,role:'super_admin',userId:'platform',bypassRls:false},()=>{
   let seen=false;authenticateSuperAdmin({user:{role:'super_admin'},headers:{}},response(),()=>{seen=true;assert.equal(storage.getStore().role,'super_admin');assert.equal(storage.getStore().bypassRls,false)});assert.ok(seen);
  });
 }finally{Module._load=original;if(previous===undefined)delete process.env.SUPER_ADMIN_EMAIL;else process.env.SUPER_ADMIN_EMAIL=previous}
});
