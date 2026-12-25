'use strict';
const express=require('express');
const {pool}=require('../db');
const {authenticateToken}=require('../middleware/authMiddleware');
const service=require('../services/jobActualCostService');
const handle=fn=>async(req,res)=>{
 let client;
 try{
  if(!['owner','admin'].includes(String(req.user?.role||'').toLowerCase())||!(req.user?.companyId||req.user?.company_id))return res.status(403).json({message:'Only owners or administrators can access internal job costs.'});
  client=await pool.connect();await client.query('BEGIN');
  const result=await fn(client,req);await client.query('COMMIT');res.set('Cache-Control','no-store');return res.json(result);
 }catch(e){
  if(client)await client.query('ROLLBACK').catch(()=>{});
  if(e.statusCode)return res.status(e.statusCode).json({message:e.message});
  if(e.code==='23505')return res.status(409).json({message:'Cost request already recorded. Refresh and retry the same request.'});
  if(['42P01','42703'].includes(e.code))return res.status(503).json({message:'Job costing schema is not ready.'});
  console.error('Job costing failed',e.code||e.name);return res.status(500).json({message:'Cost operation could not be confirmed. Refresh and retry safely.'});
 }finally{if(client)client.release();}
};
const jobRouter=express.Router({mergeParams:true});jobRouter.use(authenticateToken);
jobRouter.get('/',handle((c,r)=>service.read(c,r.user,r.params.jobId)));
jobRouter.post('/',handle((c,r)=>service.add(c,r.user,r.params.jobId,r.body||{})));
jobRouter.post('/:entryId/reverse',handle((c,r)=>service.reverse(c,r.user,r.params.jobId,r.params.entryId,r.body||{})));
jobRouter.post('/review',handle((c,r)=>service.review(c,r.user,r.params.jobId,r.body||{})));
const reportRouter=express.Router();reportRouter.get('/',authenticateToken,handle((c,r)=>service.report(c,r.user,r.query)));
module.exports={jobRouter,reportRouter};
