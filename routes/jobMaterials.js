'use strict';
const express=require('express');
const {pool}=require('../db');
const {authenticateToken}=require('../middleware/authMiddleware');
const service=require('../services/jobMaterialService');
const router=express.Router({mergeParams:true});
router.use(authenticateToken);
const handle=fn=>async(req,res)=>{
  let client;
  try {
    if(!['owner','admin'].includes(String(req.user?.role||'').toLowerCase())||!(req.user?.companyId||req.user?.company_id)) return res.status(403).json({message:'Only company owners or administrators can manage job materials.'});
    client=await pool.connect();
    await client.query('BEGIN');
    const result=await fn(client,req);
    await client.query('COMMIT');
    res.set('Cache-Control','no-store');
    return res.json(result);
  } catch(error) {
    if(client) await client.query('ROLLBACK').catch(()=>{});
    if(error.statusCode) return res.status(error.statusCode).json({message:error.message});
    if(error.code==='23505') return res.status(409).json({message:'Reservation request already exists. Refresh and retry the same request.'});
    if(error.code==='42P01'||error.code==='42703') return res.status(503).json({message:'Job stock schema is not ready.'});
    console.error('Job stock operation failed',error.code||error.name);
    return res.status(500).json({message:'Job stock operation could not be confirmed. Refresh before retrying.'});
  } finally {if(client)client.release();}
};
router.get('/',handle((c,r)=>service.read(c,r.user,r.params.jobId,r.query.search)));
router.post('/',handle((c,r)=>service.reserve(c,r.user,r.params.jobId,r.body||{})));
router.post('/:allocationId/settle',handle((c,r)=>service.settle(c,r.user,r.params.jobId,r.params.allocationId,r.body||{})));
router.post('/:allocationId/cost',handle((c,r)=>service.recordCost(c,r.user,r.params.jobId,r.params.allocationId,r.body||{})));
module.exports=router;
