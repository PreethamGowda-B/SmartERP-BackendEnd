const jwt = require("jsonwebtoken");
const { redisClient, getSharedSubscriber } = require("../utils/redis");
const { setTenantContext } = require("./tenantContext");
const { getRequestPath, isSuperAdminRoute, selectRequestAuthToken } = require("./requestAuthToken");
const { storage } = require('./als');
const { verifyAccessAccountState } = require('./authAccountState');
const { normalizedClaims,verifyCurrentMembership }=require('./authCurrentMembership');
const { createCompanySuspensionChecker } = require('./companySuspensionState');

const isCompanySuspended = createCompanySuspensionChecker(async (companyId) => {
  const { pool } = require("../db");
  // Match the canonical company primary key, including UUID and legacy integer IDs.
  return pool.query("SELECT COALESCE(to_jsonb(c)->>'status','active') AS status, COALESCE(to_jsonb(c)->'settings'->>'is_suspended','false') AS is_susp FROM companies c WHERE c.id::text=$1 LIMIT 1",[String(companyId)]);

});

// Invalidate local company suspension cache when Redis broadcast arrives
try {
  const subscriber = typeof getSharedSubscriber === 'function' ? getSharedSubscriber() : null;
  if (subscriber && typeof subscriber.subscribe === 'function') {
    subscriber.subscribe('company_suspension_events', (err) => {
      if (!err && typeof subscriber.on === 'function') {
        subscriber.on('message', (channel, message) => {
          if (channel === 'company_suspension_events') {
            try {
              const data = JSON.parse(message);
              if (data?.companyId) {
                isCompanySuspended.invalidate(data.companyId);
              }
            } catch (_) {}
          }
        });
      }
    });
  }
} catch (_) {}

function createAuthenticateToken({ allowUnlinkedEmployee = false } = {}) {
return async function authenticateToken(req, res, next) {
  const token = selectRequestAuthToken(req);
  const requestPath = getRequestPath(req);
  const isAdminRoute = isSuperAdminRoute(requestPath);

  if (!token) {
    // Only log in debug mode — these are normal during token refresh cycles
    if (process.env.LOG_AUTH_FAILURES === 'true') {
      const hasCookies = req.cookies && Object.keys(req.cookies).length > 0;
      console.log(`ℹ️ No token found for ${req.method} ${requestPath} (Origin: ${req.headers.origin || req.headers.host}${hasCookies ? ' | Has Cookies' : ''})`);
    }
    return res.status(401).json({ message: "Not authenticated" });
  }

  const { emitSecurityEvent, SECURITY_EVENT_TYPES } = require("../utils/securityEmitter");

  // Dual-secret support for zero-downtime secret rotation
  let verifiedPayload = null;
  let verificationError = null;

  try {
    verifiedPayload = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err1) {
    verificationError = err1;
    if (process.env.JWT_SECRET_OLD) {
      try {
        verifiedPayload = jwt.verify(token, process.env.JWT_SECRET_OLD);
        verificationError = null;
      } catch (_) {
        // failed with both current and old secret
      }
    }
  }

  if (!verifiedPayload) {
    emitSecurityEvent({
      eventType: SECURITY_EVENT_TYPES.AUTH_TOKEN_INVALID,
      severity: 'low',
      ipAddress: req.ip || req.headers['x-forwarded-for'],
      userAgent: req.headers['user-agent'],
      endpoint: requestPath,
      httpMethod: req.method,
      statusCode: 401,
      metadata: {
        errorName: verificationError ? verificationError.name : 'JsonWebTokenError',
      }
    });
    return res.status(401).json({ message: "Invalid or expired token" });
  }

  const payload = verifiedPayload;

    if (payload.role === 'customer') {
      emitSecurityEvent({
        userId: payload.id || payload.userId,
        eventType: SECURITY_EVENT_TYPES.RBAC_DENIED,
        severity: 'medium',
        ipAddress: req.ip || req.headers['x-forwarded-for'],
        userAgent: req.headers['user-agent'],
        endpoint: requestPath,
        httpMethod: req.method,
        statusCode: 403,
        metadata: {
          reason: 'Customer token attempted access to staff endpoint',
        }
      });
      return res.status(403).json({ message: "Access denied: Customer tokens cannot access staff endpoints" });
    }
    
    const claims=normalizedClaims(payload, false, { allowUnlinkedEmployee });
    if(!claims)return res.status(401).json({message:'Invalid or outdated access token. Please sign in again.',error:'invalid_access_claims'});
    const userId=claims.id;
    let membership;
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
    try {
      const { pool } = require('../db');
      const accountState = await storage.run(
        { isWebRequest: true, bypassRls: true },
        () => verifyAccessAccountState({ pool, redisClient, userId, tokenIssuedAt: payload.iat })
      );
      if (!accountState.allowed) {
        const isInactive = accountState.reason === 'user_inactive';
        return res.status(isInactive ? 403 : 401).json({
          message: isInactive ? 'Account Suspended/Disabled' : 'Session is no longer valid',
          error: isInactive ? 'account_suspended' : (accountState.reason === 'session_revoked' ? 'token_revoked' : accountState.reason),
          ...(isInactive ? {
            details: 'Your account is suspended/disabled because of some unusual activities found in your account. Please contact our customer care to reactivate account. Customer care email: prozyncinnovations@gmail.com'
          } : {})
        });
      }
    } catch (error) {
      console.error('Authentication account-state check failed:', error?.message || error?.code || 'ACCOUNT_STATE_UNAVAILABLE');
      return res.status(503).json({ message: 'Unable to verify account status. Please retry.' });
    }

    // Revalidate persisted role, tenant, activity and the current company in a
    // single lookup. Redis active-state cache is never sufficient authorization.
    try {
      const {pool}=require('../db');
      membership=await storage.run({isWebRequest:true,bypassRls:true},()=>verifyCurrentMembership({pool,claims,allowUnlinkedEmployee}));
      if(!membership.allowed){
        const forbidden=['account_suspended','your_company_is_suspended'].includes(membership.reason);
        return res.status(forbidden?403:401).json({message:forbidden?'Account Suspended/Disabled':'Session permissions changed. Please sign in again.',error:membership.reason});
      }
    }catch(error){
      console.error('Current staff membership check failed:',error?.code||error?.name);
      return res.status(503).json({message:'Unable to verify account membership. Please retry.'});
    }

    req.user = {
      ...payload,
      id: membership.id,
      userId: membership.id,
      companyId: membership.companyId,
      company_id: membership.companyId,
      role: membership.role,
      email: membership.email || payload.email,
      sid: payload.sid || null,
    };

    // Record legitimate authenticated activity for rolling 7-day session window
    try {
      const { recordSessionActivity } = require('../services/sessionLifecycleService');
      const { pool } = require('../db');
      recordSessionActivity({
        userId: req.user.userId,
        tokenFamily: payload.sid,
        isCustomer: false,
        req,
        pool,
        redisClient,
      });
    } catch (_) {}

    // ✅ Activate RLS tenant context immediately after auth so all downstream
    // DB queries run inside the correct company scope.
    setTenantContext(req, res, next);
};
}

const authenticateToken = createAuthenticateToken();
const authenticateOnboardingEmployee = createAuthenticateToken({ allowUnlinkedEmployee: true });

module.exports = { authenticateToken, authenticateOnboardingEmployee, isCompanySuspended };
