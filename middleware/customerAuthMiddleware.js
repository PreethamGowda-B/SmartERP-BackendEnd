/**
 * middleware/customerAuthMiddleware.js
 *
 * Dedicated authentication middleware for the Customer Portal.
 * Verifies the JWT, asserts role === 'customer', and populates req.customer.
 * Completely separate from authenticateToken (which handles owner/employee/hr).
 *
 * Token extraction order:
 *   1. Authorization: Bearer <token> header (explicit session)
 *   2. customer_access_token HttpOnly cookie (fallback)
 *
 * NOTE: The ?token= query param fallback has been intentionally removed from
 * this shared middleware. SSE connections use their own authenticateSSE function
 * in routes/customer/sse.js which handles the query param fallback safely.
 */

const jwt = require('jsonwebtoken');
const { storage } = require('./als');
const { redisClient } = require('../utils/redis');
const { normalizedClaims,verifyCurrentMembership }=require('./authCurrentMembership');

function verifyCustomerToken(token) {
  const secrets = [process.env.JWT_SECRET, process.env.JWT_SECRET_OLD].filter(Boolean);
  let lastErr = null;
  for (const secret of secrets) {
    try {
      return jwt.verify(token, secret);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Invalid or expired token');
}

async function authenticateCustomer(req, res, next) {
  let token = null;

  // Explicit Bearer token identifies the intended portal session. A stale
  // cookie must not override a different explicitly supplied credential.
  const header=req.headers?.authorization;
  if(header&&(!header.startsWith('Bearer ')||!header.slice(7)))return res.status(401).json({message:'Invalid authorization header.'});
  token=header?header.slice(7):req.cookies?.customer_access_token||null;

  if (!token) {
    return res.status(401).json({ message: 'Not authenticated' });
  }

  let payload;
  try {
    payload = verifyCustomerToken(token);
  } catch {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }

  // Strict role check — only 'customer' tokens are accepted here
  // This prevents owner/employee JWTs from accessing customer routes
  if (payload.role !== 'customer') {
    return res.status(403).json({ message: 'Access denied' });
  }

  // Normalize legacy claim spellings once at the auth boundary. Several older
  // customer tokens carry customerId/userId or company_id instead of id/companyId.
  // Downstream customer routes consistently consume id and companyId.
  const claims=normalizedClaims(payload,true);
  if(!claims)return res.status(401).json({message:"Invalid or outdated access token.",error:"invalid_access_claims"});
  const customerId=claims.id;
  const companyId=claims.companyId;

  // Check session revocation in Redis (immediate logout / revocation support)
  if (payload.sid && redisClient && redisClient.status === 'ready') {
    try {
      const sidRevoked = await redisClient.get(`revoked_sid:${payload.sid}`);
      if (sidRevoked) {
        return res.status(401).json({
          message: 'Session has been revoked. Please sign in again.',
          error: 'session_revoked',
        });
      }
    } catch (_) {}
  }

  // Check customer revocation timestamp in Redis (if set)
  if (customerId && redisClient && redisClient.status === 'ready') {
    try {
      const revokedAtRaw = await redisClient.get(`customer_token_revoked:${customerId}`);
      if (revokedAtRaw !== null) {
        const revokedAt = Number(revokedAtRaw);
        const issuedAt = Number(payload.iat);
        if (!Number.isFinite(revokedAt) || !Number.isFinite(issuedAt) || issuedAt * 1000 <= revokedAt) {
          return res.status(401).json({
            message: 'Session is no longer valid. Please sign in again.',
            error: 'token_revoked',
          });
        }
      }
    } catch (_) {}
  }

  try {
    const {pool}=require('../db');
    const membership=await storage.run({isWebRequest:true,bypassRls:true},()=>verifyCurrentMembership({pool,claims,customer:true}));
    if(!membership.allowed){
      const forbidden=['account_suspended','your_company_is_suspended'].includes(membership.reason);
      return res.status(forbidden?403:401).json({message:forbidden?'Account Suspended/Disabled':'Session permissions changed. Please sign in again.',error:membership.reason});
    }
    req.customer={...payload,id:membership.id,customerId:membership.id,userId:membership.id,companyId:membership.companyId,company_id:membership.companyId,role:'customer',email:membership.email||payload.email,sid:payload.sid||null};
  }catch(err){
    console.error('Current customer membership check failed:',err?.code||err?.name);
    return res.status(503).json({message:'Unable to verify account membership. Please retry.'});
  }

  // Record legitimate authenticated activity for rolling 7-day session window
  try {
    const { recordSessionActivity } = require('../services/sessionLifecycleService');
    const { pool } = require('../db');
    recordSessionActivity({
      userId: customerId,
      tokenFamily: payload.sid || null,
      isCustomer: true,
      req,
      pool,
    });
  } catch (_) {}

  // Customer requests need the same tenant-scoped RLS context as owner and
  // employee requests. Without this, INSERTs into FORCE-RLS tables such as
  // jobs are rejected even when the row belongs to the customer's company.
  return storage.run({
    isWebRequest: true,
    companyId,
    role: 'customer',
    userId: customerId,
    bypassRls: false,
  }, next);
}

module.exports = { authenticateCustomer, verifyCustomerToken };
