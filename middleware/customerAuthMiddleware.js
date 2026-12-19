/**
 * middleware/customerAuthMiddleware.js
 *
 * Dedicated authentication middleware for the Customer Portal.
 * Verifies the JWT, asserts role === 'customer', and populates req.customer.
 * Completely separate from authenticateToken (which handles owner/employee/hr).
 *
 * Token extraction order:
 *   1. customer_access_token HttpOnly cookie  (primary)
 *   2. Authorization: Bearer <token> header   (API client fallback)
 *
 * NOTE: The ?token= query param fallback has been intentionally removed from
 * this shared middleware. SSE connections use their own authenticateSSE function
 * in routes/customer/sse.js which handles the query param fallback safely.
 */

const jwt = require('jsonwebtoken');
const { storage } = require('./als');
const { redisClient } = require('../utils/redis');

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

  // 1. HttpOnly cookie (primary — set by login/refresh endpoints)
  if (req.cookies && req.cookies.customer_access_token) {
    token = req.cookies.customer_access_token;
  }

  // 2. Authorization: Bearer header (fallback for API clients / onboarding flow)
  if (!token) {
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }
  }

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
  const customerId = payload.id || payload.customerId || payload.userId;
  const companyId = payload.companyId || payload.company_id;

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

  // Check customer active status and company suspension state
  if (customerId) {
    try {
      const { pool } = require('../db');
      const { isCompanySuspended } = require('./authMiddleware');
      const custRes = await storage.run({ isWebRequest: true, bypassRls: true }, () =>
        pool.query(
          "SELECT COALESCE(NULLIF(to_jsonb(c)->>'is_active', ''), 'true') AS is_active, COALESCE(NULLIF(to_jsonb(c)->>'status', ''), 'active') AS status FROM customers c WHERE c.id::text = $1::text LIMIT 1",
          [String(customerId)]
        )
      );
      if (!custRes.rows.length) {
        return res.status(401).json({ message: 'Session is no longer valid', error: 'customer_missing' });
      }
      const custRow = custRes.rows[0];
      if (custRow.is_active === 'false' || custRow.status === 'suspended' || custRow.status === 'inactive') {
        return res.status(403).json({ message: 'Account Suspended/Disabled', error: 'account_suspended' });
      }
      if (companyId) {
        const suspended = await storage.run({ isWebRequest: true, bypassRls: true }, () => isCompanySuspended(companyId));
        if (suspended) {
          return res.status(403).json({
            message: 'Account Suspended/Disabled',
            error: 'your_company_is_suspended',
          });
        }
      }
    } catch (err) {
      console.error('Customer account-state check failed:', err?.message || err?.code || 'CUSTOMER_STATE_UNAVAILABLE');
      return res.status(503).json({ message: 'Unable to verify account status. Please retry.' });
    }
  }

  req.customer = { ...payload, id: customerId, companyId, sid: payload.sid || null };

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
