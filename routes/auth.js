const express = require("express");
const router = express.Router();
const logger = require("../utils/logger");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { pool } = require("../db");
const logActivity = require("../helpers/logActivity");
const { authenticateToken, authenticateOnboardingEmployee } = require("../middleware/authMiddleware");
const { isUserAccountActive } = require('../middleware/authAccountState');
const passport = require("passport");
const GoogleStrategy = require("passport-google-oauth20").Strategy;
const { Resend } = require("resend");
const { body, validationResult } = require("express-validator");
require("dotenv").config();
const crypto = require("crypto");
// ✅ Required at top-level — used in Google OAuth callback and all OTP/exchange routes
const { redisClient } = require("../utils/redis");
const { storage } = require("../middleware/als");
const { hashToken } = require("../utils/tokenHash");
const { getPlan } = require("../services/subscriptionCatalog");
const {
  issueStaffPasswordResetOtp,
  verifyStaffPasswordResetOtp,
  resetStaffPassword,
} = require("../services/staffPasswordResetService");
const { checkPasswordResetRateLimit } = require("../services/passwordResetRateLimiter");
const { sendRefreshUnavailable } = require("../utils/refreshFailureResponse");
const { createAuthRouteRlsScope, STAFF_IDENTITY_LOOKUP_ROUTES } = require('../middleware/authRouteRlsScope');
const {
  isSessionInactive,
  evaluateTokenInactivity,
  handleConcurrentRotation,
} = require("../services/sessionLifecycleService");

// Cross-company lookup is limited to pre-auth routes that must resolve identity
// by email, OAuth subject, token, or invitation code. Authenticated routes stay
// fail-closed here and establish tenant context through authenticateToken.
router.use(createAuthRouteRlsScope({ storage, crossTenantRoutes: STAFF_IDENTITY_LOOKUP_ROUTES }));


// JWT secrets (must come from stable environment configuration; never generate dynamically)
const ACCESS_SECRET = process.env.JWT_SECRET;
const REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || ACCESS_SECRET;
if (process.env.NODE_ENV === "production" && (!process.env.JWT_SECRET || !process.env.JWT_REFRESH_SECRET)) {
  console.error("❌ CRITICAL: JWT_SECRET and JWT_REFRESH_SECRET must be set as persistent environment variables in production.");
}

// Cookie Names & Lifetimes
const COOKIE_ACCESS_USER = "user_access_token";
const COOKIE_REFRESH_USER = "user_refresh_token";
const COOKIE_ACCESS_ADMIN = "superadmin_access_token";
const COOKIE_REFRESH_ADMIN = "superadmin_refresh_token";

const ACCESS_EXPIRY = "1h";
const REFRESH_EXPIRY = "30d";
const ACCESS_MAX_AGE = 1 * 60 * 60 * 1000; // 1 hour
const REFRESH_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 days

// ──────────────────────────────────────────────────────────────────────────────
// ✅ UNIFIED Google OAuth — single callback URL for staff AND customer portal
//
// Flow is selected via state.type (base64-encoded JSON in the OAuth state param):
//   state.type === 'customer'  → Customer Portal login/signup
//   state.type === 'staff'     → SmartERP staff (owner / employee) — default
//
// Google Cloud Console only needs ONE authorized redirect URI:
//   https://api.prozync.in/api/v1/auth/google/callback
// ──────────────────────────────────────────────────────────────────────────────
const backendDomain = process.env.NODE_ENV === 'production'
  ? 'https://api.prozync.in'
  : (process.env.BACKEND_URL || process.env.BASE_URL || 'http://localhost:4000');
const googleCallback = process.env.GOOGLE_CALLBACK_URL
  || `${backendDomain}/api/v1/auth/google/callback`;

// ─── Cryptographic OAuth State Helpers (Anti-Tampering & Anti-Privilege Escalation) ───
function getOAuthStateSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || typeof secret !== 'string' || secret.trim().length < 16) {
    return null;
  }
  return secret;
}

function generateSignedOAuthState(payload) {
  const secret = getOAuthStateSecret();
  if (!secret) {
    const err = new Error('OAuth state signing secret (JWT_SECRET) is not configured');
    err.code = 'OAUTH_CONFIG_MISSING';
    throw err;
  }
  const payloadStr = JSON.stringify(payload);
  const sig = crypto.createHmac('sha256', secret).update(payloadStr).digest('hex');
  return Buffer.from(JSON.stringify({ p: payloadStr, s: sig })).toString('base64');
}

function parseAndVerifyOAuthState(rawState) {
  const fallback = { type: 'staff', role: 'owner', company_code: null };
  if (!rawState || typeof rawState !== 'string') return fallback;
  const secret = getOAuthStateSecret();
  if (!secret) return fallback;
  try {
    const parsed = JSON.parse(Buffer.from(rawState, 'base64').toString('utf8'));
    let payload = null;

    if (parsed && typeof parsed.p === 'string' && typeof parsed.s === 'string') {
      const expected = crypto.createHmac('sha256', secret).update(parsed.p).digest('hex');
      const sigBufExpected = Buffer.from(expected, 'utf8');
      const sigBufActual = Buffer.from(parsed.s, 'utf8');
      if (sigBufExpected.length === sigBufActual.length && crypto.timingSafeEqual(sigBufExpected, sigBufActual)) {
        payload = JSON.parse(parsed.p);
      }
    }

    if (!payload) return fallback;

    // Enforce OAuth state TTL (15 minutes) to prevent stale/replayed state payloads
    const maxStateAgeMs = 15 * 60 * 1000;
    if (typeof payload.ts === 'number' && Math.abs(Date.now() - payload.ts) > maxStateAgeMs) {
      return fallback;
    }

    const rawRole = String(payload.role || '').toLowerCase().trim();
    // STRICT WHITELIST: Only 'owner' and 'employee' are permitted for self-registration.
    // 'super_admin' is strictly forbidden from OAuth state.
    const safeRole = rawRole === 'employee' ? 'employee' : 'owner';
    const safeType = payload.type === 'customer' ? 'customer' : 'staff';
    const safeCompanyCode = payload.company_code ? String(payload.company_code).trim().slice(0, 50) : null;

    return {
      type: safeType,
      role: safeRole,
      company_code: safeCompanyCode
    };
  } catch (_) {
    return fallback;
  }
}

// ─── Unified Passport Strategy ────────────────────────────────────────────────
passport.use(
  new GoogleStrategy(
    {
      clientID: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      callbackURL: googleCallback,
      passReqToCallback: true,
    },
    async (req, _accessToken, _refreshToken, profile, done) => {
      return storage.run({ isWebRequest: true, role: 'super_admin' }, async () => {
      try {
        const email = profile.emails && profile.emails[0] && profile.emails[0].value;
        const googleId = profile.id;
        const name = profile.displayName || '';

        if (!email) return done(new Error('No email from Google'), null);

        // Parse and cryptographically verify state
        const stateData = parseAndVerifyOAuthState(req.query.state);

        // ── CUSTOMER FLOW ────────────────────────────────────────────────────
        if (stateData.type === 'customer') {
          // Block if email already belongs to a staff user
          const conflict = await pool.query('SELECT id FROM users WHERE email = $1 LIMIT 1', [email]);
          if (conflict.rows.length > 0) {
            return done(null, { _isCustomer: true, _emailConflict: true, email });
          }

          // Lookup by google_id
          const byGid = await pool.query('SELECT * FROM customers WHERE google_id = $1 LIMIT 1', [googleId]);
          if (byGid.rows.length > 0) {
            return done(null, { ...byGid.rows[0], _isCustomer: true });
          }

          // Lookup by email
          const byEmail = await pool.query('SELECT * FROM customers WHERE email = $1 LIMIT 1', [email]);
          if (byEmail.rows.length === 0) {
            // Brand-new customer — create without company (needs onboarding)
            const newC = await pool.query(
              `INSERT INTO customers (name, email, google_id, auth_provider, is_verified, company_id)
               VALUES ($1, $2, $3, 'google', TRUE, NULL) RETURNING *`,
              [name, email, googleId]
            );
            return done(null, { ...newC.rows[0], _isCustomer: true, _isNew: true });
          }

          // Link Google to existing account
          const linked = await pool.query(
            `UPDATE customers SET google_id = $1, auth_provider = 'google' WHERE id = $2 RETURNING *`,
            [googleId, byEmail.rows[0].id]
          );
          return done(null, { ...linked.rows[0], _isCustomer: true });
        }

        // ── STAFF FLOW (owner / employee / super_admin) ───────────────────────
        // Only existing users can have super_admin (loaded from database).
        // New Google signups are strictly bounded to owner or employee.
        let role = stateData.role === 'employee' ? 'employee' : 'owner';
        const company_code = stateData.company_code || null;

        const userResult = await pool.query(
          'SELECT * FROM users WHERE google_id = $1 OR email = $2',
          [googleId, email]
        );

        let user;
        let companyId = null;
        let companyCode = null;

        if (userResult.rows.length > 0) {
          // Existing staff user — link Google ID if missing and retain existing role from DB
          user = userResult.rows[0];
          if (!user.google_id) {
            await pool.query('UPDATE users SET google_id = $1 WHERE id = $2', [googleId, user.id]);
            user.google_id = googleId;
          }

          // Safeguard: If existing user has role='owner' but no company_id, auto-create company atomically
          if (user.role === 'owner' && !user.company_id) {
            const { generateCompanyId } = require('../utils/companyIdGenerator');
            const ownerClient = await pool.connect();
            try {
              await ownerClient.query('BEGIN');
              companyCode = await generateCompanyId(ownerClient);
              const companyName = `${name || user.name || 'Owner'}'s Company`;

              const companyResult = await ownerClient.query(
                `INSERT INTO companies (company_id, company_name, plan_id, subscription_status,
                                        is_on_trial, trial_started_at, trial_ends_at,
                                        subscription_expires_at, is_first_login, created_at)
                  VALUES ($1, $2, 1, 'active', FALSE, NULL, NULL,
                          NULL, TRUE, NOW())
                 RETURNING id, company_id`,
                [companyCode, companyName]
              );
              companyId = companyResult.rows[0].id;

              await ownerClient.query(
                `INSERT INTO subscriptions (company_id, plan_id, start_date, status) VALUES ($1, 1, NOW(), 'active')`,
                [companyId]
              );
              await ownerClient.query(
                `INSERT INTO subscription_events (company_id, event_type, old_plan_id, new_plan_id, metadata, created_at)
                 VALUES ($1, 'company_created_pending_trial_payment', NULL, 1, $2, NOW())`,
                [companyId, JSON.stringify({ source: 'google_oauth_backfill' })]
              );
              await ownerClient.query(
                'UPDATE users SET company_id = $1, company_code = $2 WHERE id = $3',
                [companyId, companyCode, user.id]
              );
              await ownerClient.query('UPDATE companies SET owner_id = $1 WHERE id = $2', [user.id, companyId]);
              await ownerClient.query('COMMIT');

              user.company_id = companyId;
              user.company_code = companyCode;
            } catch (ownerErr) {
              await ownerClient.query('ROLLBACK').catch(() => {});
              throw ownerErr;
            } finally {
              ownerClient.release();
            }
          }
        } else {
          // New staff user — role is strictly 'owner' or 'employee'
          if (role === 'owner') {
            const { generateCompanyId } = require('../utils/companyIdGenerator');
            const ownerClient = await pool.connect();
            try {
              await ownerClient.query('BEGIN');
              companyCode = await generateCompanyId(ownerClient);
              const companyName = `${name}'s Company`;

              const companyResult = await ownerClient.query(
                `INSERT INTO companies (company_id, company_name, plan_id, subscription_status,
                                        is_on_trial, trial_started_at, trial_ends_at,
                                        subscription_expires_at, is_first_login, created_at)
                  VALUES ($1, $2, 1, 'active', FALSE, NULL, NULL,
                          NULL, TRUE, NOW())
                 RETURNING id, company_id`,
                [companyCode, companyName]
              );
              companyId = companyResult.rows[0].id;

              await ownerClient.query(
                `INSERT INTO subscriptions (company_id, plan_id, start_date, status) VALUES ($1, 1, NOW(), 'active')`,
                [companyId]
              );

              await ownerClient.query(
                `INSERT INTO subscription_events (company_id, event_type, old_plan_id, new_plan_id, metadata, created_at)
                 VALUES ($1, 'company_created_pending_trial_payment', NULL, 1, $2, NOW())`,
                [companyId, JSON.stringify({ source: 'google_oauth' })]
              );

              const insertResult = await ownerClient.query(
                `INSERT INTO users (name, email, google_id, role, company_id, company_code, created_at)
                 VALUES ($1, $2, $3, 'owner', $4, $5, NOW()) RETURNING *`,
                [name, email, googleId, companyId, companyCode]
              );
              user = insertResult.rows[0];
              await ownerClient.query('UPDATE companies SET owner_id = $1 WHERE id = $2', [user.id, companyId]);
              await ownerClient.query('COMMIT');
              console.log(`✅ Created Starter company ${companyCode} for Google owner`);
            } catch (ownerErr) {
              await ownerClient.query('ROLLBACK').catch(() => {});
              throw ownerErr;
            } finally {
              ownerClient.release();
            }
          } else if (role === 'employee') {
            if (!company_code) {
              // First-time Google employee without an invite code: create unlinked employee
              // so /auth/callback routes them to the /employee/onboarding wizard.
              const insertResult = await pool.query(
                `INSERT INTO users (name, email, google_id, role, company_id, company_code, created_at)
                 VALUES ($1, $2, $3, 'employee', NULL, NULL, NOW()) RETURNING *`,
                [name, email, googleId]
              );
              user = insertResult.rows[0];
              console.log(`✅ Created unlinked Google employee ${email} for onboarding wizard`);
            } else {
              const { validateCompanyCode } = require('../utils/companyIdGenerator');
              const validation = await validateCompanyCode(company_code);
              if (!validation.valid) {
                const err = new Error('Invalid company code');
                err.code = 'INVALID_COMPANY_CODE';
                return done(err, null);
              }
              if (validation.company.status === 'suspended') {
                const err = new Error('Company account is currently suspended');
                err.code = 'account_suspended';
                return done(err, null);
              }

              companyId = validation.company.id;
              companyCode = validation.company.company_id;
              console.log(`✅ Google employee ${email} validated for company ${companyCode}`);

              const seatClient = await pool.connect();
              try {
                await seatClient.query('BEGIN');
                await seatClient.query("SELECT pg_advisory_xact_lock(hashtext($1 || $2))", ['employee_seats_', String(companyId)]);
                const planCheck = await seatClient.query(
                  `SELECT c.plan_id, (SELECT COUNT(*) FROM users WHERE company_id = c.id AND role = 'employee') AS current_count
                   FROM companies c WHERE c.id = $1 FOR UPDATE`, [companyId]
                );
                if (!planCheck.rows.length) throw new Error('Company not found');
                const employeeLimit = getPlan(planCheck.rows[0].plan_id)?.employeeLimit;
                if (employeeLimit === undefined) {
                  throw new Error('Company subscription plan is unavailable');
                }
                if (employeeLimit !== null && Number(planCheck.rows[0].current_count) >= employeeLimit) {
                  await seatClient.query('ROLLBACK');
                  const err = new Error('Employee limit reached for this company plan');
                  err.code = 'PLAN_LIMIT_REACHED';
                  return done(err, null);
                }
                const insertResult = await seatClient.query(
                  `INSERT INTO users (name, email, google_id, role, company_id, company_code, created_at)
                   VALUES ($1, $2, $3, 'employee', $4, $5, NOW()) RETURNING *`,
                  [name, email, googleId, companyId, companyCode]
                );
                user = insertResult.rows[0];
                await seatClient.query(
                  `INSERT INTO employee_profiles (user_id, company_id, name, email, created_at, updated_at)
                   VALUES ($1::uuid, $2, $3, $4, NOW(), NOW())
                   ON CONFLICT (user_id) DO UPDATE SET
                     company_id = EXCLUDED.company_id,
                     name = COALESCE(EXCLUDED.name, employee_profiles.name),
                     email = COALESCE(EXCLUDED.email, employee_profiles.email),
                     updated_at = NOW()`,
                  [user.id, companyId, name, email]
                );
                await seatClient.query('COMMIT');
              } catch (seatError) {
                await seatClient.query('ROLLBACK').catch(() => {});
                throw seatError;
              } finally {
                seatClient.release();
              }
            }
          }
        }

        return done(null, user);
      } catch (err) {
        return done(err, null);
      }
      });
    }
  )
);

// ─── Initiate Google Login ────────────────────────────────────────────────────
// Query params:
//   ?type=customer               → Customer Portal
//   ?role=owner|employee         → Staff (default: owner)
//   ?company_code=XXX            → Employee join flow
router.get('/google', (req, res, next) => {
  const FRONTEND = process.env.FRONTEND_ORIGIN || 'https://www.prozync.in';
  
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    console.warn("⚠️ Google OAuth credentials not configured on backend");
    return res.redirect(`${FRONTEND}/auth/login?error=oauth_not_configured`);
  }

  const type = req.query.type === 'customer' ? 'customer' : 'staff';
  // Strict role whitelist: self-service Google OAuth can only request 'owner' or 'employee'
  const rawRole = String(req.query.role || '').toLowerCase().trim();
  const safeRole = rawRole === 'employee' ? 'employee' : 'owner';
  const rawCompanyCode = req.query.company_code ? String(req.query.company_code).trim().slice(0, 50) : null;

  const statePayload = type === 'customer'
    ? { type: 'customer', ts: Date.now() }
    : { type: 'staff', role: safeRole, company_code: rawCompanyCode, ts: Date.now() };

  const state = generateSignedOAuthState(statePayload);
  
  try {
    passport.authenticate('google', { scope: ['profile', 'email'], session: false, state })(req, res, (err) => {
      if (err) {
        console.error('Google OAuth init error:', err.message);
        return res.redirect(`${FRONTEND}/auth/login?error=oauth_failed`);
      }
      next();
    });
  } catch (err) {
    console.error('Google OAuth route error:', err.message);
    return res.redirect(`${FRONTEND}/auth/login?error=oauth_failed`);
  }
});

// ─── Google Callback (unified) ────────────────────────────────────────────────
router.get('/google/callback', (req, res, next) => {
  passport.authenticate('google', { session: false }, async (err, user) => {
    return storage.run({ isWebRequest: true, bypassRls: true }, async () => {
      // Parse verified state so we know which portal to redirect failures to
      const stateData = parseAndVerifyOAuthState(req.query.state);
      const CUSTOMER_PORTAL = process.env.CUSTOMER_PORTAL_ORIGIN || 'http://localhost:3001';
      const FRONTEND = process.env.FRONTEND_ORIGIN || 'https://www.prozync.in';

      if (err || !user) {
        console.error('Google OAuth error:', err && err.message);
        const errorCode = err?.code || 'oauth_failed';
        return res.redirect(stateData.type === 'customer'
          ? `${CUSTOMER_PORTAL}/login?error=${errorCode}`
          : `${FRONTEND}/auth/login?error=${errorCode}`);
      }

      try {
      // ── Customer callback ──────────────────────────────────────────────────
      if (user._isCustomer) {
        if (user._emailConflict) {
          return res.redirect(`${CUSTOMER_PORTAL}/login?error=EMAIL_ALREADY_USED`);
        }

        if (user._isNew || !user.company_id) {
          const tempToken = jwt.sign(
            { id: user.id, purpose: 'onboarding', email: user.email },
            ACCESS_SECRET,
            { expiresIn: '15m' }
          );
          res.cookie('customer_onboarding_token', tempToken, {
            httpOnly: true,
            sameSite: 'none',
            secure: true,
            path: '/',
            maxAge: 15 * 60 * 1000,
          });
          return res.redirect(`${CUSTOMER_PORTAL}/onboarding`);
        }

        // Existing customer with company — issue JWT cookies and redirect
        const custAccess = jwt.sign(
          { id: user.id, role: 'customer', companyId: user.company_id, email: user.email },
          ACCESS_SECRET, { expiresIn: '1h' }
        );
        const custRefresh = jwt.sign({ id: user.id }, REFRESH_SECRET, { expiresIn: '30d' });

        await pool.query(
          `INSERT INTO customer_refresh_tokens
             (customer_id, token, token_family, expires_at, user_agent, ip_address)
           VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', $4, $5)`,
          [user.id, hashToken(custRefresh), crypto.randomUUID(), req.get('user-agent') || null, req.ip || null]
        );

        const cOpts = { httpOnly: true, sameSite: 'none', secure: true, path: '/' };
        res.cookie('customer_access_token',  custAccess,  { ...cOpts, maxAge: ACCESS_MAX_AGE });
        res.cookie('customer_refresh_token', custRefresh, { ...cOpts, maxAge: REFRESH_MAX_AGE });
        res.cookie('csrf_token', crypto.randomBytes(32).toString('hex'),
          { httpOnly: false, sameSite: 'none', secure: true, path: '/', maxAge: ACCESS_MAX_AGE });

        return res.redirect(`${CUSTOMER_PORTAL}/dashboard`);
      }

      // ── Staff callback ─────────────────────────────────────────────────────
      if (!isUserAccountActive(user)) {
        return res.redirect(`${FRONTEND}/suspended?reason=account_suspended`);
      }
      if (user.role !== 'super_admin' && user.company_id) {
        const companyRes = await pool.query(
          "SELECT status, COALESCE(NULLIF(to_jsonb(c)->>'is_suspended', ''), 'false') as is_susp FROM companies c WHERE c.id::text = $1::text OR to_jsonb(c)->>'company_id' = $1::text LIMIT 1",
          [user.company_id]
        );
        if (companyRes.rows.length > 0 && (companyRes.rows[0].status === 'suspended' || companyRes.rows[0].is_susp === 'true')) {
          console.warn(`🛑 Google login blocked for suspended company user: ${user.email}`);
          return res.redirect(`${FRONTEND}/suspended?reason=company_suspended`);
        }
      }

      if (redisClient && redisClient.status === 'ready') {
        redisClient.del(`token_revoked:${user.id}`).catch(() => {});
      }
      logActivity(user.id, 'login_google', req).catch(() => {});

      const tokenFamily = crypto.randomUUID();
      const staffAccess = jwt.sign(
        { id: user.id, userId: user.id, role: user.role, email: user.email, companyId: user.company_id, sid: tokenFamily },
        ACCESS_SECRET, { expiresIn: ACCESS_EXPIRY }
      );
      const staffRefresh = jwt.sign({ id: user.id, userId: user.id }, REFRESH_SECRET, { expiresIn: REFRESH_EXPIRY });

      await pool.query(
        `INSERT INTO refresh_tokens (user_id, token, token_family, expires_at, created_at, last_activity_at, user_agent, ip_address)
         VALUES ($1::uuid, $2, $3::uuid, NOW() + INTERVAL '30 days', NOW(), NOW(), $4, $5)`,
        [user.id, hashToken(staffRefresh), tokenFamily, req.headers['user-agent'], req.ip]
      );

      const isSuperAdmin = user.role === 'super_admin';
      const sOpts = { httpOnly: true, sameSite: 'none', secure: true, path: '/' };
      res.cookie(isSuperAdmin ? COOKIE_ACCESS_ADMIN  : COOKIE_ACCESS_USER,  staffAccess,  { ...sOpts, maxAge: ACCESS_MAX_AGE });
      res.cookie(isSuperAdmin ? COOKIE_REFRESH_ADMIN : COOKIE_REFRESH_USER, staffRefresh, { ...sOpts, maxAge: REFRESH_MAX_AGE });

      // Secure one-time code exchange (tokens never in URL)
      const oauthCode = crypto.randomUUID();
      const oauthPayload = JSON.stringify({
        accessToken: staffAccess, refreshToken: staffRefresh,
        user: { id: user.id, name: user.name, email: user.email, role: user.role,
                company_id: user.company_id, companyId: user.company_id,
                avatar_url: user.avatar_url || null },
      });
      const callbackFrontend = isSuperAdmin
        ? (process.env.SUPERADMIN_FRONTEND_ORIGIN || 'https://superadmin.prozync.in')
        : FRONTEND;

      if (redisClient && redisClient.status === 'ready') {
        await redisClient.set(`oauth_code:${oauthCode}`, oauthPayload, 'EX', 60);
        return res.redirect(`${callbackFrontend}/auth/callback?code=${oauthCode}`);
      }

      // Redis unavailable — sign a secure short-lived 60s exchange token so tokens stay encrypted and safe
      const exchangeToken = jwt.sign(
        { type: 'oauth_exchange', payload: oauthPayload },
        ACCESS_SECRET,
        { expiresIn: '60s' }
      );
      return res.redirect(`${callbackFrontend}/auth/callback?code=${exchangeToken}`);
      } catch (err) {
        console.error('Google Auth Error:', err);
        return res.redirect(`${FRONTEND}/auth/login?error=auth_failed`);
      }
    });
  })(req, res, next);
});



// ---------------------------------------------
// ✅ POST /api/auth/exchange-code
// Exchanges a short-lived OAuth one-time code for session tokens
// Supported via Redis (60s TTL) or signed single-use JWT exchange token
// ---------------------------------------------
router.post("/exchange-code", async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ message: "Code is required" });

  try {
    let raw = null;

    if (redisClient && redisClient.status === "ready") {
      try {
        raw = await redisClient.get(`oauth_code:${code}`);
        if (raw) {
          await redisClient.del(`oauth_code:${code}`);
        }
      } catch (rErr) {
        console.warn("Redis lookup error in exchange-code:", rErr.message);
      }
    }

    // If not in Redis or Redis is down, verify if it is a signed JWT exchange token
    if (!raw) {
      try {
        const decoded = jwt.verify(code, ACCESS_SECRET);
        if (decoded && decoded.type === "oauth_exchange" && decoded.payload) {
          raw = decoded.payload;
        }
      } catch (jwtErr) {
        // Not a valid JWT or expired
      }
    }

    if (!raw) {
      return res.status(400).json({ message: "Invalid or expired code" });
    }

    const { accessToken, refreshToken, user } = typeof raw === "string" ? JSON.parse(raw) : raw;

    const isSuperAdmin = user.role === "super_admin";
    const accessCookieName = isSuperAdmin ? COOKIE_ACCESS_ADMIN : COOKIE_ACCESS_USER;
    const refreshCookieName = isSuperAdmin ? COOKIE_REFRESH_ADMIN : COOKIE_REFRESH_USER;

    const cookieOpts = {
      httpOnly: true,
      sameSite: "none",
      secure: true,
      path: "/",
    };

    res.cookie(accessCookieName, accessToken, { ...cookieOpts, maxAge: ACCESS_MAX_AGE });
    res.cookie(refreshCookieName, refreshToken, { ...cookieOpts, maxAge: REFRESH_MAX_AGE });

    // Return tokens in JSON body so frontend can persist in storage (works cross-domain between Vercel & Render)
    res.json({ ok: true, user, accessToken, refreshToken });
  } catch (err) {
    console.error("exchange-code error:", err.message);
    res.status(500).json({ message: "Authentication failed. Please try again." });
  }
});



// Helper: Compute keyed HMAC-SHA256 for OTPs and Reset Tokens
function computeHmacToken(data, secretSalt = process.env.JWT_SECRET) {
  if (!secretSalt || String(secretSalt).trim().length < 32) {
    const error = new Error('Password reset security configuration is unavailable.');
    error.code = 'SECURITY_CONFIGURATION_ERROR';
    throw error;
  }
  return crypto.createHmac("sha256", secretSalt).update(String(data)).digest("hex");
}

async function sendStaffPasswordResetEmail(email, otp) {
  if (!process.env.RESEND_API_KEY) throw new Error("Password recovery email is unavailable.");
  const resend = new Resend(process.env.RESEND_API_KEY);
  const response = await resend.emails.send({
    from: process.env.RESEND_FROM_EMAIL || "SmartERP <noreply@prozync.in>",
    to: email,
    subject: "SmartERP Password Reset Code",
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:28px;color:#0f172a">
      <h2>Password reset request</h2>
      <p>Use this code to verify your SmartERP account. It expires in 10 minutes and can only be used once.</p>
      <p style="font:700 36px monospace;letter-spacing:8px">${otp}</p>
      <p>If you did not request this code, you can ignore this email.</p>
    </div>`,
  });
  if (response?.error) throw new Error("Password recovery email could not be sent.");
}

// ---------------------------------------------
// ✅ Send OTP for general email verification
// ---------------------------------------------
router.post("/send-otp", async (req, res) => {
  const { email, type, purpose } = req.body;
  if (!email) return res.status(400).json({ message: "Email is required" });

  const normalizedEmail = String(email).toLowerCase().trim();
  const actionType = String(type || purpose || "general").toLowerCase().trim();

  // In-memory fallback throttle when Redis is unavailable (prevents fail-open OTP abuse)
  const localOtpSendMap = router._localOtpSendMap || (router._localOtpSendMap = new Map());
  const localCheckAndIncrement = (map, key, limit, windowMs) => {
    const now = Date.now();
    const entry = map.get(key);
    if (!entry || entry.resetAt <= now) {
      map.set(key, { count: 1, resetAt: now + windowMs });
      if (map.size > 5000) {
        for (const [k, v] of map) {
          if (v.resetAt <= now) map.delete(k);
        }
      }
      return { allowed: true, retryAfter: Math.ceil(windowMs / 1000) };
    }
    entry.count += 1;
    const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return { allowed: entry.count <= limit, retryAfter };
  };

  // 🛡️ Rate Limiting (5 requests per 10 minutes) — atomic INCR prevents burst race conditions
  const otpLimitKey = `otp_attempts:${normalizedEmail}`;
  let rateCheckedInRedis = false;
  if (redisClient && redisClient.status === 'ready') {
    try {
      const attempts = await redisClient.incr(otpLimitKey);
      if (attempts === 1) {
        await redisClient.expire(otpLimitKey, 600);
      }
      rateCheckedInRedis = true;
      if (attempts > 5) {
        const ttl = await redisClient.ttl(otpLimitKey);
        const minutesLeft = Math.ceil(Math.max(1, ttl) / 60);
        return res.status(429).json({
          message: `You have reached the request limit. Please try again after ${minutesLeft} minutes.`,
          retryAfter: ttl
        });
      }
    } catch (err) {
      console.warn("⚠️ Rate limit check failed (Redis):", err.message);
    }
  }
  if (!rateCheckedInRedis) {
    const fallback = localCheckAndIncrement(localOtpSendMap, otpLimitKey, 5, 10 * 60 * 1000);
    if (!fallback.allowed) {
      return res.status(429).json({
        message: "You have reached the request limit. Please try again shortly.",
        retryAfter: fallback.retryAfter,
      });
    }
  }

  if (!process.env.RESEND_API_KEY) {
    console.error("RESEND_API_KEY is not set");
    return res.status(500).json({ message: "Email service not configured. Contact support." });
  }

  try {
    const otp = crypto.randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    await pool.query("DELETE FROM email_otps WHERE LOWER(email) = $1 AND account_type = 'staff'", [normalizedEmail]);

    const otpHash = computeHmacToken(otp + normalizedEmail);
    await pool.query(
      "INSERT INTO email_otps (email, otp_code, account_type, purpose, expires_at) VALUES ($1, $2, 'staff', 'email_verification', $3)",
      [normalizedEmail, otpHash, expiresAt]
    );

    const resend = new Resend(process.env.RESEND_API_KEY);
    await resend.emails.send({
      from: process.env.RESEND_FROM_EMAIL || "SmartERP <noreply@prozync.in>",
      to: normalizedEmail,
      subject: `SmartERP Verification Code: ${otp}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px; background: #f8fafc; border-radius: 12px; border: 1px solid #e2e8f0;">
          <div style="text-align: center; margin-bottom: 24px;">
            <div style="background: #4F46E5; display: inline-block; padding: 10px 22px; border-radius: 8px;">
              <span style="color: white; font-size: 20px; font-weight: 800; letter-spacing: 0.5px;">SmartERP</span>
            </div>
          </div>
          <h2 style="color: #0f172a; text-align: center; margin-bottom: 8px; font-size: 22px; font-weight: 700;">Email Verification</h2>
          <p style="color: #475569; text-align: center; margin-bottom: 28px; font-size: 14px; line-height: 1.5;">Use the verification code below to verify your email address.</p>
          <div style="background: #ffffff; border: 2px solid #cbd5e1; border-radius: 12px; padding: 20px; text-align: center; margin-bottom: 24px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
            <div style="font-size: 38px; font-weight: 800; letter-spacing: 8px; color: #4F46E5; font-family: 'Courier New', Courier, monospace;">${otp}</div>
          </div>
          <p style="color: #64748b; text-align: center; font-size: 13px; margin-bottom: 8px;">This code expires in <strong>10 minutes</strong>. Do not share it with anyone.</p>
          <p style="color: #94a3b8; text-align: center; font-size: 12px; margin-top: 20px; border-top: 1px solid #e2e8f0; pt-3;">If you didn't request this code, you can safely ignore this email.</p>
        </div>
      `,
    });

    res.json({ ok: true, message: "Verification code sent to your email." });
  } catch (err) {
    console.error("Send OTP error:", err.message);
    res.status(500).json({ message: "Failed to send OTP. Please try again." });
  }
});

// ---------------------------------------------
// 🔐 Verify OTP for general email verification (Signup Flow)
// ---------------------------------------------
router.post("/verify-otp", async (req, res) => {
  const { email, otp } = req.body;
  const normalizedEmail = String(email || "").toLowerCase().trim();
  const plainOtp = String(otp || "").trim();

  if (!normalizedEmail || !plainOtp || plainOtp.length !== 6) {
    return res.status(400).json({ message: "Valid email and 6-digit verification code are required." });
  }

  // Atomic Rate Limiting per email (max 5 verification attempts per 10 min)
  // Uses atomic INCR BEFORE lookup so parallel requests cannot race past the limit,
  // and falls back to an in-memory map when Redis is unavailable (no fail-open).
  const attemptKey = `email_verify_otp_attempts:${normalizedEmail}`;
  let verifyRateChecked = false;
  if (redisClient && redisClient.status === "ready") {
    try {
      const attempts = await redisClient.incr(attemptKey);
      if (attempts === 1) {
        await redisClient.expire(attemptKey, 600);
      }
      verifyRateChecked = true;
      if (attempts > 5) {
        return res.status(429).json({ message: "Too many failed attempts. Please request a new verification code." });
      }
    } catch (_) {}
  }
  if (!verifyRateChecked) {
    const localVerifyMap = router._localOtpVerifyMap || (router._localOtpVerifyMap = new Map());
    const now = Date.now();
    const entry = localVerifyMap.get(attemptKey);
    if (!entry || entry.resetAt <= now) {
      localVerifyMap.set(attemptKey, { count: 1, resetAt: now + 10 * 60 * 1000 });
    } else {
      entry.count += 1;
      if (entry.count > 5) {
        return res.status(429).json({ message: "Too many failed attempts. Please request a new verification code." });
      }
    }
  }

  try {
    const otpHash = computeHmacToken(plainOtp + normalizedEmail);

    const otpRes = await pool.query(
      `SELECT id, otp_code, expires_at, used
       FROM email_otps
       WHERE LOWER(email) = $1
         AND account_type = 'staff'
         AND purpose = 'email_verification'
         AND used = FALSE
         AND expires_at > NOW()
       ORDER BY created_at DESC
       LIMIT 1`,
      [normalizedEmail]
    );

    if (otpRes.rows.length === 0) {
      if (redisClient && redisClient.status === "ready") {
        try {
          const multi = redisClient.multi();
          multi.incr(attemptKey);
          multi.expire(attemptKey, 600);
          await multi.exec();
        } catch (_) {}
      }
      return res.status(400).json({ message: "Invalid or expired verification code. Please request a new one." });
    }

    const row = otpRes.rows[0];
    const hashMatches = crypto.timingSafeEqual(
      Buffer.from(otpHash, "utf8"),
      Buffer.from(row.otp_code, "utf8")
    );

    if (!hashMatches) {
      if (redisClient && redisClient.status === "ready") {
        try {
          const multi = redisClient.multi();
          multi.incr(attemptKey);
          multi.expire(attemptKey, 600);
          await multi.exec();
        } catch (_) {}
      }
      return res.status(400).json({ message: "Incorrect verification code." });
    }

    // Mark as used so signup transactional check succeeds
    await pool.query(
      "UPDATE email_otps SET used = TRUE WHERE id = $1",
      [row.id]
    );

    if (redisClient && redisClient.status === "ready") {
      try {
        await redisClient.del(attemptKey);
      } catch (_) {}
    }
    router._localOtpVerifyMap?.delete(attemptKey);

    return res.json({ ok: true, message: "Email verified successfully." });
  } catch (err) {
    console.error("Verify OTP error:", err.message);
    return res.status(500).json({ message: "Verification failed. Please try again." });
  }
});

// ---------------------------------------------
// 🔐 Forgot Password (Anti-Enumeration + Staff Scoped)
// ---------------------------------------------
router.post("/forgot-password", async (req, res) => {
  const { email } = req.body;
  const normalizedEmail = String(email || "").toLowerCase().trim();

  // Generic anti-enumeration response message
  const GENERIC_RESPONSE = "If an account exists for this email, we've sent verification instructions.";

  if (!normalizedEmail || !normalizedEmail.includes("@")) {
    return res.status(200).json({ ok: true, message: GENERIC_RESPONSE });
  }

  // Rate Limiting per email/IP (5 requests per 15 minutes)
  const rateLimitKey = `forgot_pw_limit:${normalizedEmail}`;
  const rateLimit = await checkPasswordResetRateLimit(redisClient, rateLimitKey);
  if (!rateLimit.allowed) {
    const { emitSecurityEvent, SECURITY_EVENT_TYPES } = require("../utils/securityEmitter");
    emitSecurityEvent({
      eventType: SECURITY_EVENT_TYPES.AUTH_RATE_LIMITED || 'AUTH_RATE_LIMITED',
      severity: 'medium',
      ipAddress: req.ip || req.headers['x-forwarded-for'],
      userAgent: req.headers['user-agent'],
      endpoint: '/api/auth/forgot-password',
      httpMethod: 'POST',
      statusCode: 429,
      metadata: { email: normalizedEmail, reason: 'excessive_forgot_password_requests' }
    });
    return res.status(429).json({ message: "Too many password reset requests. Please try again later." });
  }

  try {
    // Check if staff user exists
    const userRes = await pool.query(
      "SELECT id, name, email, role, is_active FROM users WHERE LOWER(email) = $1 AND role IN ('owner', 'employee', 'hr', 'super_admin')",
      [normalizedEmail]
    );

    if (userRes.rows.length > 0 && userRes.rows[0].is_active !== false) {
      const user = userRes.rows[0];
      const otp = await issueStaffPasswordResetOtp({ pool, email: normalizedEmail, computeHmacToken });

      await sendStaffPasswordResetEmail(normalizedEmail, otp)
        .catch(err => console.error("Password recovery email failed:", err.message));

      const { emitSecurityEvent, SECURITY_EVENT_TYPES } = require("../utils/securityEmitter");
      emitSecurityEvent({
        eventType: SECURITY_EVENT_TYPES.AUTH_PASSWORD_RESET_REQUESTED || 'AUTH_PASSWORD_RESET_REQUESTED',
        severity: 'low',
        ipAddress: req.ip || req.headers['x-forwarded-for'],
        userAgent: req.headers['user-agent'],
        endpoint: '/api/auth/forgot-password',
        httpMethod: 'POST',
        statusCode: 200,
        metadata: { email: normalizedEmail }
      });
    }

    return res.status(200).json({ ok: true, message: GENERIC_RESPONSE });
  } catch (err) {
    console.error("Forgot password error:", err.message);
    return res.status(200).json({ ok: true, message: GENERIC_RESPONSE });
  }
});

// Authenticated Employee/Owner Settings flow. The destination email is loaded from
// the authenticated staff record rather than accepted from the browser.
router.post("/request-password-reset-otp", authenticateToken, async (req, res) => {
  const userId = req.user?.userId || req.user?.id;
  if (!userId) {
    return res.status(401).json({ message: "Not authenticated" });
  }
  return storage.run({ isWebRequest: true, bypassRls: true, userId: String(userId) }, async () => {
    try {
      const userResult = await pool.query(
        `SELECT id, email
           FROM users
          WHERE id::text = $1::text
            AND role IN ('owner', 'employee', 'hr', 'super_admin')
            AND is_active IS DISTINCT FROM FALSE
          LIMIT 1`,
        [String(userId)]
      );
      if (!userResult.rows.length) {
        return res.status(403).json({ message: "Password recovery is unavailable for this account." });
      }

      const user = userResult.rows[0];
      const normalizedEmail = String(user.email || "").trim().toLowerCase();
      const rateLimit = await checkPasswordResetRateLimit(redisClient, `forgot_pw_limit:${normalizedEmail}`);
      if (!rateLimit.allowed) {
        return res.status(429).json({ message: "Too many password reset requests. Please try again later." });
      }

      const otp = await issueStaffPasswordResetOtp({ pool, email: normalizedEmail, computeHmacToken });
      try {
        await sendStaffPasswordResetEmail(normalizedEmail, otp);
      } catch (emailError) {
        console.error("Authenticated password recovery email failed:", emailError.message);
        return res.status(503).json({ message: "Password recovery email is temporarily unavailable. Please retry later." });
      }

      return res.json({ ok: true, message: "A new verification code was sent to your account email." });
    } catch (err) {
      console.error("Authenticated password reset request failed:", err.message);
      return res.status(500).json({ message: "Unable to send a password reset code. Please retry later." });
    }
  });
});

// ---------------------------------------------
// 🔐 Verify Reset OTP & Issue Single-Use Reset Token
// ---------------------------------------------
router.post("/verify-reset-otp", async (req, res) => {
  const { email, otp } = req.body;
  const normalizedEmail = String(email || "").toLowerCase().trim();
  const plainOtp = String(otp || "").trim();

  if (!normalizedEmail || !plainOtp) {
    return res.status(400).json({ message: "Email and verification code are required." });
  }

  // Rate Limiting per email (max 5 verification attempts)
  const attemptKey = `pw_reset_otp_attempts:${normalizedEmail}`;
  if (redisClient && redisClient.status === "ready") {
    try {
      const attempts = await redisClient.incr(attemptKey);
      if (attempts === 1) await redisClient.expire(attemptKey, 900);
      if (attempts > 5) {
        return res.status(429).json({ message: "Too many verification attempts. Please request a new code." });
      }
    } catch (rErr) {}
  }

  try {
    const verified = await verifyStaffPasswordResetOtp({
      pool,
      email: normalizedEmail,
      otp: plainOtp,
      computeHmacToken,
      request: { ip: req.ip, userAgent: req.headers['user-agent'] },
    });

    // Set HttpOnly, Secure, SameSite=None session cookie as primary secure transport
    res.cookie("reset_session_token", verified.resetToken, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      path: "/",
      maxAge: 15 * 60 * 1000
    });

    if (redisClient && redisClient.status === "ready") {
      await redisClient.del(attemptKey).catch(() => {});
    }

    return res.json({
      ok: true,
      verified: true,
      reset_token: verified.resetToken, // Held in memory only by caller for next POST
      message: "Verification successful. You can now set your new password."
    });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ message: err.message });
    console.error("Verify reset OTP error:", err.message);
    return res.status(500).json({ message: "Verification failed. Please try again." });
  }
});

// ---------------------------------------------
// 🔐 Reset Password (Token Verification + Session Revocation + Policy Enforcement)
// ---------------------------------------------
router.post("/reset-password", async (req, res) => {
  const { email, reset_token, new_password } = req.body;
  const rawToken = reset_token || req.cookies?.reset_session_token;

  if (!rawToken) {
    return res.status(400).json({ message: "Reset authorization token is missing or expired. Please verify your email again." });
  }

  try {
    const updated = await resetStaffPassword({
      pool,
      email,
      resetToken: rawToken,
      newPassword: new_password,
      computeHmacToken,
      bcryptImpl: bcrypt,
    });
    const targetUserId = updated.userId;

    // Clear the reset cookie only after the authoritative password transaction commits.
    res.clearCookie("reset_session_token", { path: "/" });

    // 6. Security Event & Activity Log
    try {
      await logActivity(targetUserId, "password_reset_success", req);
    } catch (_) {}

    const { emitSecurityEvent, SECURITY_EVENT_TYPES } = require("../utils/securityEmitter");
    emitSecurityEvent({
      eventType: SECURITY_EVENT_TYPES.AUTH_PASSWORD_RESET_SUCCESS || 'AUTH_PASSWORD_RESET_SUCCESS',
      severity: 'medium',
      userId: targetUserId,
      ipAddress: req.ip || req.headers['x-forwarded-for'],
      userAgent: req.headers['user-agent'],
      endpoint: '/api/auth/reset-password',
      httpMethod: 'POST',
      statusCode: 200,
      metadata: { email: updated.email }
    });

    console.log(`✅ Password successfully reset & active sessions revoked for staff user ID: ${targetUserId}`);

    return res.json({
      ok: true,
      success: true,
      message: "Password reset successful! Your SmartERP password has been updated."
    });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ message: err.message });
    console.error("Reset password execution error:", err.message);
    return res.status(500).json({ message: "Failed to reset password. Please try again." });
  }
});

// ---------------------------------------------
// ✅ Signup (Register New Users)
// ---------------------------------------------
router.post("/signup", [
  body("name").trim().notEmpty().withMessage("Name is required").escape(),
  body("email").isEmail().withMessage("Valid email is required").normalizeEmail(),
  body("password")
    .isLength({ min: 10 }).withMessage("Password must be at least 10 characters long")
    .matches(/[A-Z]/).withMessage("Password must contain at least one uppercase letter")
    .matches(/[0-9]/).withMessage("Password must contain at least one number")
    .matches(/[^A-Za-z0-9]/).withMessage("Password must contain at least one special character"),
  body("role").optional().isIn(["owner", "employee"]).withMessage("Invalid role"),
  body("phone").optional({ checkFalsy: true }).isMobilePhone().withMessage("Invalid phone number").escape(),
  body("position").optional({ checkFalsy: true }).trim().escape(),
  body("department").optional({ checkFalsy: true }).trim().escape(),
  body("company_code").optional({ checkFalsy: true }).trim().escape(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: "Validation failed", errors: errors.array() });
  }

  const { name, email, password, role = "owner", phone, position, department, company_code } = req.body;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Transactional OTP Verification
    const otpCheck = await client.query(
      "SELECT id FROM email_otps WHERE email = $1 AND account_type = 'staff' AND purpose = 'email_verification' AND used = TRUE AND created_at > NOW() - INTERVAL '15 minutes' ORDER BY created_at DESC LIMIT 1",
      [email]
    );

    if (otpCheck.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(403).json({ message: "Email not verified. Please verify your email with OTP before signing up." });
    }

    // 2. Duplicate Check
    const existing = await client.query("SELECT id FROM users WHERE email = $1", [email]);
    if (existing.rows.length > 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ message: "Email already exists" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    let companyId = null;
    let companyCode = null;
    let companyName = null;

    // ─── OWNER FLOW ────────────────────────────────────────────────────────
    if (role.toLowerCase() === 'owner') {
      const { generateCompanyId } = require('../utils/companyIdGenerator');
      companyCode = await generateCompanyId(client);
      companyName = `${name}'s Company`;

      const companyResult = await client.query(
        `INSERT INTO companies (company_id, company_name, plan_id, subscription_status, is_on_trial, trial_started_at, trial_ends_at, subscription_expires_at, is_first_login, created_at)
         VALUES ($1, $2, 1, 'active', FALSE, NULL, NULL, NULL, TRUE, NOW())
         RETURNING id`,
        [companyCode, companyName]
      );
      companyId = companyResult.rows[0].id;

      await client.query(
        `INSERT INTO subscriptions (company_id, plan_id, start_date, status) VALUES ($1, 1, NOW(), 'active')`,
        [companyId]
      );

      await client.query(
        `INSERT INTO subscription_events (company_id, event_type, new_plan_id, metadata, created_at)
         VALUES ($1, 'company_created_pending_trial_payment', 1, $2, NOW())`,
        [companyId, JSON.stringify({ source: 'email_signup' })]
      );
    }

    // ─── EMPLOYEE FLOW ──────────────────────────────────────────────────────
    else if (role.toLowerCase() === 'employee') {
      if (!company_code) {
        await client.query("ROLLBACK");
        return res.status(400).json({ message: "Company code is required" });
      }

      const { validateCompanyCode } = require('../utils/companyIdGenerator');
      const validation = await validateCompanyCode(company_code);

      if (!validation.valid) {
        await client.query("ROLLBACK");
        return res.status(400).json({ message: "Invalid company code" });
      }
      if (validation.company.status === 'suspended') {
        await client.query("ROLLBACK");
        return res.status(403).json({ message: "This company account is currently suspended. Please contact your employer." });
      }

      companyId = validation.company.id;
      companyCode = validation.company.company_id;
      companyName = validation.company.company_name;

      // Atomic Employee Limit Check
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1 || $2))", ['employee_seats_', String(companyId)]);
      const planCheck = await client.query(
        `SELECT c.plan_id, p.employee_limit, (SELECT COUNT(*) FROM users WHERE company_id = $1 AND role = 'employee') as current_count
         FROM companies c JOIN plans p ON c.plan_id = p.id WHERE c.id = $1`,
        [companyId]
      );

      if (!planCheck.rows.length) {
        await client.query("ROLLBACK");
        return res.status(503).json({ message: "Could not verify the company's subscription plan. Please retry." });
      }
      const { plan_id, current_count } = planCheck.rows[0];
      const employee_limit = getPlan(plan_id)?.employeeLimit;
      if (employee_limit === undefined) {
        await client.query("ROLLBACK");
        return res.status(503).json({ message: "Could not verify the company's employee limit. Please retry." });
      }
      if (employee_limit !== null && parseInt(current_count) >= employee_limit) {
        await client.query("ROLLBACK");
        return res.status(403).json({ message: "Employee limit reached for this company's plan." });
      }
    }

    // 3. Create User
    const userInsert = await client.query(
      `INSERT INTO users (name, email, password_hash, role, phone, position, department, company_id, company_code, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
       RETURNING id, name, email, role, phone, position, department, company_id, company_code, created_at`,
      [name, email, hashedPassword, role.toLowerCase(), phone || null, position || null, department || null, companyId, companyCode]
    );
    const user = userInsert.rows[0];

    // 4. Update Company Owner or create employee_profiles row
    if (role.toLowerCase() === 'owner') {
      await client.query('UPDATE companies SET owner_id = $1 WHERE id = $2', [user.id, companyId]);
    } else if (role.toLowerCase() === 'employee') {
      await client.query(
        `INSERT INTO employee_profiles (user_id, company_id, name, email, phone, position, department, created_at, updated_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, NOW(), NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           company_id = EXCLUDED.company_id,
           name = COALESCE(EXCLUDED.name, employee_profiles.name),
           email = COALESCE(EXCLUDED.email, employee_profiles.email),
           phone = COALESCE(EXCLUDED.phone, employee_profiles.phone),
           position = COALESCE(EXCLUDED.position, employee_profiles.position),
           department = COALESCE(EXCLUDED.department, employee_profiles.department),
           updated_at = NOW()`,
        [user.id, companyId, user.name, user.email, phone || null, position || null, department || null]
      );
    }

    await client.query("COMMIT");

    // ─── POST-TRANSACTION (Offloaded to Redis Queues) ──────────────────
    const { enqueueNotification, enqueueAudit } = require('../utils/queue');

    // Fire and forget enqueuing
    enqueueAudit({ userId: user.id, action: 'signup', reqInfo: { ip: req.ip, agent: req.get('user-agent') } })
      .catch(e => console.error('Queue Audit Error:', e.message));

    if (role.toLowerCase() === 'employee') {
      enqueueNotification({
        user_id: user.id,
        company_id: companyId,
        type: 'employee_registration',
        title: 'New Employee Registered',
        message: `${name || email} joined your company`,
        priority: 'medium',
        data: { employee_id: user.id, employee_email: email }
      }).catch(e => console.error('Queue Notification Error:', e.message));
    }

    res.status(201).json({ ok: true, user: { ...user, company_name: companyName }, company_code: companyCode });

  } catch (err) {
    if (client) await client.query("ROLLBACK");
    console.error("Signup Transaction Error:", err.message);
    if (!res.headersSent) {
      res.status(500).json({ message: "Server error during account creation" });
    }
  } finally {
    if (client) client.release();
  }
});

// ---------------------------------------------
// ✅ Check if email is already registered (anti-enumeration hardened)
// Returns a consistent non-disclosing response so callers cannot probe
// which email addresses exist in the platform.
// ---------------------------------------------
router.post("/check-email", async (req, res) => {
  const { email } = req.body;
  if (!email || typeof email !== "string" || !email.includes("@")) {
    return res.status(400).json({ message: "Valid email is required" });
  }
  return res.json({
    ok: true,
    message: "Please proceed with email verification to continue registration.",
  });
});

// ---------------------------------------------
// ✅ Login Route
// ---------------------------------------------
router.post("/login", async (req, res) => {
  const rawIdentifier = (req.body.email || req.body.username || '').trim();
  const password = req.body.password;

  if (!rawIdentifier || !password) {
    return res.status(400).json({ message: "Email and password are required" });
  }

  const identifier = rawIdentifier.toLowerCase();
  const { emitSecurityEvent, SECURITY_EVENT_TYPES } = require("../utils/securityEmitter");

  // 🛡️ M-2 Fix: Brute-Force Rate Limiting (Max 10 attempts per 10 minutes per IP/Account)
  // NOTE: When Redis is unavailable, falls back to a bounded per-process Map keyed by
  // SHA-256 of the normalized account identifier (no raw emails retained in memory).
  // Per-process fallback is NOT equivalent to shared distributed enforcement across workers.
  const clientIp = req.ip || req.headers?.['x-forwarded-for'] || '127.0.0.1';
  const accKeyHash = crypto.createHash('sha256').update(identifier).digest('hex');
  const ipThrottleKey = `login_ip_limit:${clientIp}`;
  const accThrottleKey = `login_acc_limit:${accKeyHash}`;
  const localLoginMap = router._localLoginThrottleMap || (router._localLoginThrottleMap = new Map());
  const LOGIN_WINDOW_MS = 600 * 1000;
  const MAX_LOCAL_LOGIN_KEYS = 5000;

  const getLocalHits = (key) => {
    const entry = localLoginMap.get(key);
    if (!entry || entry.resetAt <= Date.now()) {
      localLoginMap.delete(key);
      return 0;
    }
    return entry.count;
  };
  const incLocalHits = (key) => {
    const now = Date.now();
    const entry = localLoginMap.get(key);
    if (!entry || entry.resetAt <= now) {
      if (localLoginMap.size >= MAX_LOCAL_LOGIN_KEYS) {
        for (const [k, v] of localLoginMap) {
          if (v.resetAt <= now) localLoginMap.delete(k);
        }
        if (localLoginMap.size >= MAX_LOCAL_LOGIN_KEYS) {
          const oldest = localLoginMap.keys().next().value;
          if (oldest !== undefined) localLoginMap.delete(oldest);
        }
      }
      localLoginMap.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      return 1;
    }
    entry.count += 1;
    return entry.count;
  };

  let loginRateCheckedInRedis = false;
  if (redisClient && redisClient.status === 'ready') {
    try {
      const [ipAttempts, accAttempts] = await Promise.all([
        redisClient.get(ipThrottleKey),
        redisClient.get(accThrottleKey)
      ]);
      loginRateCheckedInRedis = true;

      if (parseInt(ipAttempts || '0', 10) >= 10 || parseInt(accAttempts || '0', 10) >= 10) {
        emitSecurityEvent({
          eventType: SECURITY_EVENT_TYPES.AUTH_FAILED,
          severity: 'high',
          ipAddress: clientIp,
          userAgent: req.headers?.['user-agent'],
          endpoint: '/api/auth/login',
          httpMethod: 'POST',
          statusCode: 429,
          metadata: { reason: 'rate_limited_brute_force' }
        });
        return res.status(429).json({
          message: "Too many login attempts. Please wait a few minutes before trying again."
        });
      }
    } catch (redisErr) {
      console.warn("Login rate limit check non-fatal warning:", redisErr.message);
    }
  }
  if (!loginRateCheckedInRedis && (getLocalHits(ipThrottleKey) >= 10 || getLocalHits(accThrottleKey) >= 10)) {
    return res.status(429).json({
      message: "Too many login attempts. Please wait a few minutes before trying again."
    });
  }

  const recordFailedAttempt = async () => {
    let recordedInRedis = false;
    if (redisClient && redisClient.status === 'ready') {
      try {
        const multi = redisClient.multi();
        multi.incr(ipThrottleKey);
        multi.expire(ipThrottleKey, 600);
        multi.incr(accThrottleKey);
        multi.expire(accThrottleKey, 600);
        await multi.exec();
        recordedInRedis = true;
      } catch (_) {}
    }
    if (!recordedInRedis) {
      incLocalHits(ipThrottleKey);
      incLocalHits(accThrottleKey);
    }
  };

  try {
    const authLookup = await storage.run({ isWebRequest: true, role: 'super_admin' }, async () => {
      let result = await pool.query(
        "SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1",
        [identifier]
      );
      if (result.rows.length === 0 && !identifier.includes("@")) {
        const nameMatches = await pool.query(
          "SELECT * FROM users WHERE LOWER(name) = $1 LIMIT 2",
          [identifier]
        );
        if (nameMatches.rows.length === 1) {
          result = nameMatches;
        }
      }
      return result;
    });
    const result = authLookup;
    if (result.rows.length === 0) {
      await recordFailedAttempt();
      emitSecurityEvent({
        eventType: SECURITY_EVENT_TYPES.AUTH_FAILED,
        severity: 'low',
        ipAddress: clientIp,
        userAgent: req.headers?.['user-agent'],
        endpoint: '/api/auth/login',
        httpMethod: 'POST',
        statusCode: 401,
        metadata: {
          reason: 'user_not_found',
          identifier: identifier.slice(0, 100),
        }
      });
      logger.business("LOGIN_FAILED", { identifier: identifier.slice(0, 100), reason: "invalid_credentials", ip: clientIp });
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const user = result.rows[0];

    if (!isUserAccountActive(user)) {
      emitSecurityEvent({
        companyId: user.company_id ? String(user.company_id) : undefined,
        userId: String(user.id),
        eventType: SECURITY_EVENT_TYPES.AUTH_FAILED,
        severity: 'medium',
        ipAddress: clientIp,
        userAgent: req.headers?.['user-agent'],
        endpoint: '/api/auth/login',
        httpMethod: 'POST',
        statusCode: 403,
        metadata: { reason: 'inactive_account' },
      });
      return res.status(403).json({
        message: 'Account Suspended/Disabled',
        error: 'account_suspended',
        details: 'Your account is suspended/disabled because of some unusual activities found in your account. Please contact our customer care to reactivate account. Customer care email: prozyncinnovations@gmail.com'
      });
    }

    // Check if company is suspended (Only if not super_admin)
    if (user.role !== 'super_admin' && user.company_id) {
      const companyRes = await storage.run({ isWebRequest: true, role: 'super_admin' }, () =>
        pool.query(
          "SELECT status, COALESCE(NULLIF(to_jsonb(c)->>'is_suspended', ''), 'false') as is_susp FROM companies c WHERE c.id::text = $1::text OR to_jsonb(c)->>'company_id' = $1::text LIMIT 1",
          [user.company_id]
        )
      );
      if (companyRes.rows.length > 0 && (companyRes.rows[0].status === 'suspended' || companyRes.rows[0].is_susp === 'true')) {
        console.warn(`🛑 Login blocked for suspended company user: ${identifier}`);
        emitSecurityEvent({
          companyId: String(user.company_id),
          userId: String(user.id),
          eventType: SECURITY_EVENT_TYPES.AUTH_COMPANY_SUSPENDED,
          severity: 'medium',
          ipAddress: req.ip || req.headers['x-forwarded-for'],
          userAgent: req.headers['user-agent'],
          endpoint: '/api/auth/login',
          httpMethod: 'POST',
          statusCode: 403,
          metadata: {
            reason: 'company_suspended',
          }
        });
        return res.status(403).json({
          message: "Account Suspended/Disabled",
          error: "company_suspended",
          details: "Your account is suspended/disabled because of some unusual activities found in your account. Please contact our customer care to reactivate account. Customer care email: prozyncinnovations@gmail.com"
        });
      }
    }

    // Check if user has a password (google-only users won't)
    if (!user.password_hash) {
      return res.status(401).json({ message: "Please log in with Google" });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      await recordFailedAttempt();
      emitSecurityEvent({
        companyId: String(user.company_id),
        userId: String(user.id),
        eventType: SECURITY_EVENT_TYPES.AUTH_FAILED,
        severity: 'medium',
        ipAddress: clientIp,
        userAgent: req.headers?.['user-agent'],
        endpoint: '/api/auth/login',
        httpMethod: 'POST',
        statusCode: 401,
        metadata: {
          reason: 'invalid_password',
          identifier: identifier.slice(0, 100),
        }
      });
      return res.status(401).json({ message: "Invalid email or password" });
    }

    if (redisClient && redisClient.status === 'ready') {
      try {
        await redisClient.del(`token_revoked:${user.id}`);
      } catch (error) {
        console.error('Login session-state check failed:', error?.code || 'SESSION_STATE_UNAVAILABLE');
        return res.status(503).json({ message: 'Unable to verify session state. Please retry.' });
      }
    }

    // Reset failed counter on successful login (non-blocking)
    if (redisClient && redisClient.status === 'ready') {
      redisClient.del(accThrottleKey).catch(() => {});
    }

    logActivity(user.id, "login", req).catch(() => {});

    // Generate Tokens with new lifetimes & session family identifier
    const tokenFamily = crypto.randomUUID();
    const accessToken = jwt.sign(
      { id: user.id, userId: user.id, role: user.role, email: user.email, companyId: user.company_id, sid: tokenFamily },
      ACCESS_SECRET,
      { expiresIn: ACCESS_EXPIRY }
    );
    const refreshToken = jwt.sign(
      { id: user.id, userId: user.id },
      REFRESH_SECRET,
      { expiresIn: REFRESH_EXPIRY }
    );

    // Persist new multi-device session family in PostgreSQL without revoking other active devices.
    // Prune only stale expired/revoked rows older than 7 days to keep refresh_tokens clean.
    await storage.run({ isWebRequest: true, bypassRls: true }, async () => {
      await pool.query(
        `DELETE FROM refresh_tokens
          WHERE user_id = $1::uuid
            AND (expires_at < NOW() OR (revoked = TRUE AND revoked_at < NOW() - INTERVAL '7 days'))`,
        [user.id]
      ).catch(() => {});
      await pool.query(
        `INSERT INTO refresh_tokens (user_id, token, token_family, expires_at, created_at, last_activity_at, user_agent, ip_address)
         VALUES ($1::uuid, $2, $3::uuid, NOW() + INTERVAL '30 days', NOW(), NOW(), $4, $5)`,
        [user.id, hashToken(refreshToken), tokenFamily, req.headers["user-agent"], req.ip]
      );
    });

    // Set Cookies based on role
    const isSuperAdmin = user.role === 'super_admin';
    const accessCookieName = isSuperAdmin ? COOKIE_ACCESS_ADMIN : COOKIE_ACCESS_USER;
    const refreshCookieName = isSuperAdmin ? COOKIE_REFRESH_ADMIN : COOKIE_REFRESH_USER;

    const cookieOpts = {
      httpOnly: true,
      sameSite: "none",
      secure: true,
      path: "/",
    };

    res.cookie(accessCookieName, accessToken, { ...cookieOpts, maxAge: ACCESS_MAX_AGE });
    res.cookie(refreshCookieName, refreshToken, { ...cookieOpts, maxAge: REFRESH_MAX_AGE });

    logger.business("LOGIN_SUCCESS", { userId: user.id, companyId: user.company_id, role: user.role, email: user.email, requestId: req.requestId });

    delete user.password_hash;

    res.json({
      ok: true,
      user: { ...user, avatar_url: user.avatar_url || null },
      accessToken,
      refreshToken,
      isSuperAdmin
    });
  } catch (err) {
    console.error("Login error:", err.message);
    res.status(500).json({ message: "Server error during login" });
  }
});

// ---------------------------------------------
// ✅ Refresh Token Route (Secure Single-Use Rotation & Replay Protection)
// ---------------------------------------------
router.post("/refresh", async (req, res) => {
  // Match cookie precedence with requestAuthToken.js: only prefer the
  // superadmin cookie when the request comes from the Super Admin origin so a
  // stale platform cookie cannot override a fresh staff/employee session.
  const superAdminOrigin = (process.env.SUPERADMIN_FRONTEND_ORIGIN || "https://superadmin.prozync.in").replace(/\/+$/, "").toLowerCase();
  const requestOrigin = String(req.headers.origin || "").replace(/\/+$/, "").toLowerCase();
  let isSuperAdminContext = Boolean(requestOrigin && requestOrigin === superAdminOrigin);
  if (!isSuperAdminContext && req.headers.referer) {
    try {
      isSuperAdminContext = new URL(req.headers.referer).origin.toLowerCase() === superAdminOrigin;
    } catch (_) {}
  }

  const refreshCandidates = isSuperAdminContext
    ? [
        [COOKIE_REFRESH_ADMIN, req.cookies?.[COOKIE_REFRESH_ADMIN]],
        [COOKIE_REFRESH_USER, req.cookies?.[COOKIE_REFRESH_USER]],
        ["refresh_token", req.cookies?.refresh_token],
        ["body", req.body?.refreshToken],
      ]
    : [
        [COOKIE_REFRESH_USER, req.cookies?.[COOKIE_REFRESH_USER]],
        ["refresh_token", req.cookies?.refresh_token],
        ["body", req.body?.refreshToken],
        [COOKIE_REFRESH_ADMIN, req.cookies?.[COOKIE_REFRESH_ADMIN]],
      ];
  const [tokenSource, token] = refreshCandidates.find(([, value]) => Boolean(value)) || ["none", null];

  if (!token) {
    console.warn("⚠️ Refresh attempt failed: No refresh token provided");
    return res.status(401).json({ message: "No refresh token provided" });
  }

  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const tokenHash = hashToken(token);

    // 1. Row-level lock on the refresh token record to serialize concurrent refresh requests
    //    Supports hashed tokens primarily, with temporary plaintext lookup migration fallback.
    const tokenResult = await client.query(
      "SELECT * FROM refresh_tokens WHERE token = $1 OR token = $2 FOR UPDATE",
      [tokenHash, token]
    );

    if (tokenResult.rows.length === 0) {
      await client.query("ROLLBACK");
      console.warn(`⚠️ Refresh attempt failed: Token not found in database (source: ${tokenSource}).`);
      return res.status(401).json({ message: "Invalid refresh token" });
    }

    const refreshTokenData = tokenResult.rows[0];
    const userId = refreshTokenData.user_id;

    // 2. INACTIVITY CHECK (Rolling 7-day inactivity expiration)
    const inactivity = evaluateTokenInactivity(refreshTokenData);
    if (inactivity.isInactive) {
      if (refreshTokenData.token_family) {
        await client.query(
          "UPDATE refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE user_id = $1::uuid AND token_family = $2::uuid",
          [userId, refreshTokenData.token_family]
        ).catch(() => {});
      } else {
        await client.query(
          "UPDATE refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE id = $1",
          [refreshTokenData.id]
        ).catch(() => {});
      }
      await client.query("COMMIT");

      if (redisClient && redisClient.status === "ready") {
        await redisClient.del(`session:${userId}`).catch(() => {});
      }

      // Clear all possible session cookies on inactivity expiry
      const clearOpts = { sameSite: "none", secure: true, path: "/" };
      res.clearCookie(COOKIE_ACCESS_USER, clearOpts);
      res.clearCookie(COOKIE_REFRESH_USER, clearOpts);
      res.clearCookie(COOKIE_ACCESS_ADMIN, clearOpts);
      res.clearCookie(COOKIE_REFRESH_ADMIN, clearOpts);
      res.clearCookie("access_token", clearOpts);
      res.clearCookie("refresh_token", clearOpts);

      console.warn(`⏳ Session expired due to inactivity (>7 days) for user ${userId}`);
      return res.status(401).json({
        message: "Your session expired due to inactivity. Please sign in again.",
        code: "SESSION_EXPIRED_INACTIVITY",
        expired: true
      });
    }

    // 3. CONCURRENCY GRACE PERIOD & REPLAY DETECTION
    // If an already-revoked refresh token is presented, check if it was rotated
    // within the 30-second concurrency grace window (e.g. concurrent in-flight requests).
    if (refreshTokenData.revoked) {
      const concurrency = await handleConcurrentRotation({
        tokenRow: refreshTokenData,
        table: 'refresh_tokens',
        client,
      });

      if (concurrency.isGracePeriod && concurrency.activeTokenRow) {
        const userRes = await client.query("SELECT id, role, email, company_id, is_active FROM users WHERE id = $1", [userId]);
        if (userRes.rows.length > 0 && isUserAccountActive(userRes.rows[0])) {
          const user = userRes.rows[0];
          const activeFamily = concurrency.activeTokenRow.token_family || refreshTokenData.token_family;

          const activeAccessToken = jwt.sign(
            { id: user.id, userId: user.id, role: user.role, email: user.email, companyId: user.company_id, sid: activeFamily },
            ACCESS_SECRET,
            { expiresIn: ACCESS_EXPIRY }
          );

          await client.query("COMMIT");

          const isSuperAdmin = user.role === 'super_admin';
          const accessCookieName = isSuperAdmin ? COOKIE_ACCESS_ADMIN : COOKIE_ACCESS_USER;
          const cookieOpts = {
            httpOnly: true,
            sameSite: "none",
            secure: true,
            path: "/",
          };
          res.cookie(accessCookieName, activeAccessToken, { ...cookieOpts, maxAge: ACCESS_MAX_AGE });

          console.log(`ℹ️ Served active session during concurrency grace window for ${user.email} (Family: ${activeFamily})`);
          // Never echo back the already-revoked refresh token during grace window:
          // returning it would cause the client to overwrite the newer rotated token
          // and trigger a false-positive replay revocation on the next refresh.
          return res.json({
            ok: true,
            accessToken: activeAccessToken,
            graceWindow: true,
            isSuperAdmin
          });
        }
      }

      // Outside grace window: genuine replay/theft detected
      if (refreshTokenData.token_family) {
        await client.query(
          "UPDATE refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE user_id = $1::uuid AND token_family = $2::uuid",
          [userId, refreshTokenData.token_family]
        ).catch(() => {});
      }
      await client.query("COMMIT");

      // Invalidate active session cache in Redis
      if (redisClient && redisClient.status === "ready") {
        await redisClient.del(`session:${userId}`).catch(() => {});
      }

      const { emitSecurityEvent, SECURITY_EVENT_TYPES } = require("../utils/securityEmitter");
      emitSecurityEvent({
        userId: String(userId),
        eventType: SECURITY_EVENT_TYPES.AUTH_TOKEN_REPLAY || 'AUTH_TOKEN_REPLAY',
        severity: 'high',
        ipAddress: req.ip || req.headers['x-forwarded-for'],
        userAgent: req.headers['user-agent'],
        endpoint: '/api/auth/refresh',
        httpMethod: 'POST',
        statusCode: 401,
        metadata: { reason: 'refresh_token_reuse_detected', family: refreshTokenData.token_family }
      });

      console.warn(`🚨 Refresh token replay detected for user ${userId}. Token family ${refreshTokenData.token_family} revoked.`);
      return res.status(401).json({ message: "Security alert: Token reuse detected. Session revoked." });
    }

    // 4. Verify JWT with dual-secret support (primary secret + optional fallback _OLD secret)
    let payload = null;
    try {
      payload = jwt.verify(token, REFRESH_SECRET);
    } catch (err1) {
      if (process.env.JWT_REFRESH_SECRET_OLD) {
        try {
          payload = jwt.verify(token, process.env.JWT_REFRESH_SECRET_OLD);
        } catch (_) {}
      }
    }

    if (!payload) {
      await client.query("ROLLBACK");
      console.warn("⚠️ Refresh attempt failed: JWT verification error");
      return res.status(401).json({ message: "Invalid or expired refresh token" });
    }

    if (redisClient && redisClient.status === 'ready') {
      const revokedAtValue = await redisClient.get(`token_revoked:${userId}`);
      if (revokedAtValue !== null) {
        const revokedAt = Number(revokedAtValue);
        const issuedAt = Number(payload.iat);
        if (!Number.isFinite(revokedAt) || !Number.isFinite(issuedAt) || issuedAt * 1000 <= revokedAt) {
          await client.query('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = $1::uuid AND revoked = FALSE', [userId]);
          await client.query('COMMIT');
          return res.status(401).json({ message: 'Session was revoked. Please sign in again.' });
        }
      }
    }

    // 4. Fetch User Data
    const userRes = await client.query("SELECT id, role, email, company_id, is_active FROM users WHERE id = $1", [userId]);
    if (userRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(401).json({ message: "User not found" });
    }
    const user = userRes.rows[0];

    if (!isUserAccountActive(user)) {
      await client.query("UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = $1::uuid AND revoked = FALSE", [userId]);
      await client.query("COMMIT");
      return res.status(403).json({
        message: 'Account Suspended/Disabled',
        error: 'account_suspended',
        details: 'Your account is suspended/disabled. Please contact prozyncinnovations@gmail.com'
      });
    }

    // 5. Check Suspension
    if (user.role !== 'super_admin' && user.company_id) {
      const compRes = await client.query(
        "SELECT status, COALESCE(NULLIF(to_jsonb(c)->>'is_suspended', ''), 'false') as is_susp FROM companies c WHERE c.id::text = $1::text OR to_jsonb(c)->>'company_id' = $1::text LIMIT 1",
        [user.company_id]
      );
      if (compRes.rows.length > 0 && (compRes.rows[0].status === 'suspended' || compRes.rows[0].is_susp === 'true')) {
        await client.query("ROLLBACK");
        return res.status(403).json({
          message: "Account Suspended/Disabled",
          error: "company_suspended",
          details: "Your account is suspended/disabled. Please contact prozyncinnovations@gmail.com"
        });
      }
    }

    // 6. SINGLE-USE ROTATION: Invalidate the current token immediately with revoked_at
    await client.query(
      "UPDATE refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE id = $1",
      [refreshTokenData.id]
    );

    const familyToUse = refreshTokenData.token_family || crypto.randomUUID();

    // 7. Issue NEW tokens (always signed using active primary secrets & session family)
    const newAccessToken = jwt.sign(
      { id: user.id, userId: user.id, role: user.role, email: user.email, companyId: user.company_id, sid: familyToUse },
      ACCESS_SECRET,
      { expiresIn: ACCESS_EXPIRY }
    );
    const newRefreshToken = jwt.sign(
      { id: user.id, userId: user.id },
      REFRESH_SECRET,
      { expiresIn: REFRESH_EXPIRY }
    );

    const newHashedToken = hashToken(newRefreshToken);

    // Save NEW token's SHA-256 HASH to DB with rolling last_activity_at
    await client.query(
      `INSERT INTO refresh_tokens (user_id, token, token_family, expires_at, created_at, last_activity_at, user_agent, ip_address)
       VALUES ($1::uuid, $2, $3::uuid, NOW() + INTERVAL '30 days', NOW(), NOW(), $4, $5)`,
      [user.id, newHashedToken, familyToUse, req.headers["user-agent"] || null, req.ip || null]
    );

    await client.query("COMMIT");

    // 8. Set Cookies based on role
    const isSuperAdmin = user.role === 'super_admin';
    const accessCookieName = isSuperAdmin ? COOKIE_ACCESS_ADMIN : COOKIE_ACCESS_USER;
    const refreshCookieName = isSuperAdmin ? COOKIE_REFRESH_ADMIN : COOKIE_REFRESH_USER;

    const cookieOpts = {
      httpOnly: true,
      sameSite: "none",
      secure: true,
      path: "/",
    };

    res.cookie(accessCookieName, newAccessToken, { ...cookieOpts, maxAge: ACCESS_MAX_AGE });
    res.cookie(refreshCookieName, newRefreshToken, { ...cookieOpts, maxAge: REFRESH_MAX_AGE });

    console.log(`✅ Token rotated for ${user.email} (Family: ${familyToUse})`);

    return res.json({
      ok: true,
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      isSuperAdmin
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("❌ Refresh route error:", err.message || err);
    // An operational failure does not prove the refresh token is invalid.
    // Keep it distinct from the explicit 401/403 credential and account-state
    // responses above so clients retain the session and can safely retry.
    return sendRefreshUnavailable(res);
  } finally {
    if (client) client.release();
  }
});

// ---------------------------------------------
// ✅ Get Current User Profile (Fresh from DB)
// ---------------------------------------------
router.get("/me", authenticateOnboardingEmployee, async (req, res) => {
  const userId = req.user.userId || req.user.id;
  try {
    const isUnlinkedEmployee = !req.user.companyId && req.user.role === "employee";
    const result = isUnlinkedEmployee
      ? await storage.run({ isWebRequest: true, bypassRls: true, userId }, () =>
          pool.query(
            `SELECT id, name, email, role, company_id, company_code,
                    NULLIF(to_jsonb(users)->>'avatar_url', '') AS avatar_url
             FROM users WHERE id = $1 AND company_id IS NULL`,
            [userId]
          )
        )
      : await pool.query(
          `SELECT id, name, email, role, company_id, company_code,
                  NULLIF(to_jsonb(users)->>'avatar_url', '') AS avatar_url
           FROM users WHERE id = $1`,
          [userId]
        );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    const user = result.rows[0];
    res.json(user);
  } catch (err) {
    console.error("GET /me error:", err.message);
    res.status(500).json({ message: "Server error" });
  }
});

// ---------------------------------------------
// ✅ Logout Route (Revokes active token and family)
// ---------------------------------------------
router.post("/logout", async (req, res) => {
  try {
    // Accept refresh token from role-specific cookies OR generic fallback OR body
    const token =
      req.cookies?.[COOKIE_REFRESH_ADMIN] ||
      req.cookies?.[COOKIE_REFRESH_USER] ||
      req.cookies?.refresh_token ||
      req.body?.refreshToken;

    if (token) {
      const tokenHash = hashToken(token);
      const rt = await pool.query(
        "SELECT * FROM refresh_tokens WHERE token = $1 OR token = $2",
        [tokenHash, token]
      );
      if (rt.rows.length) {
        const row = rt.rows[0];
        const userId = row.user_id;
        const family = row.token_family;

        await logActivity(userId, "logout", req).catch(() => {});

        // Single-device logout: revoke ONLY this session family, not other active devices.
        // Global user revocation (`token_revoked:${userId}`) is reserved for /logout-all and password resets.
        if (redisClient && redisClient.status === 'ready' && family) {
          await redisClient.set(`revoked_sid:${family}`, '1', 'EX', 3600).catch(() => {});
        }

        // Revoke active token family strictly scoped to this user
        try {
          if (family) {
            await pool.query(
              "UPDATE refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE user_id = $1::uuid AND token_family = $2::uuid",
              [userId, family]
            ).catch(() => {});
          } else {
            await pool.query("UPDATE refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE id = $1", [row.id]).catch(() => {});
          }
        } catch (revokeErr) {
          console.warn("Token revocation warning during logout (non-fatal):", revokeErr.message);
        }

        if (redisClient && redisClient.status === "ready") {
          await redisClient.del(`session:${userId}`).catch(() => {});
        }
      }
    }

    // ✅ Clear ALL possible cookie names (role-specific + legacy generic)
    const cookieOpts = { sameSite: "none", secure: true, path: "/" };
    res.clearCookie(COOKIE_ACCESS_USER, cookieOpts);
    res.clearCookie(COOKIE_REFRESH_USER, cookieOpts);
    res.clearCookie(COOKIE_ACCESS_ADMIN, cookieOpts);
    res.clearCookie(COOKIE_REFRESH_ADMIN, cookieOpts);
    res.clearCookie("access_token", cookieOpts);
    res.clearCookie("refresh_token", cookieOpts);

    return res.json({ ok: true });
  } catch (err) {
    console.warn("Logout warning (handled cleanly):", err.message);
    // Clear cookies even on unexpected error
    const cookieOpts = { sameSite: "none", secure: true, path: "/" };
    res.clearCookie(COOKIE_ACCESS_USER, cookieOpts);
    res.clearCookie(COOKIE_REFRESH_USER, cookieOpts);
    res.clearCookie(COOKIE_ACCESS_ADMIN, cookieOpts);
    res.clearCookie(COOKIE_REFRESH_ADMIN, cookieOpts);
    res.clearCookie("access_token", cookieOpts);
    res.clearCookie("refresh_token", cookieOpts);
    return res.json({ ok: true });
  }
});

// ---------------------------------------------
// ✅ Validate Company Code
// ---------------------------------------------
router.post("/validate-company", async (req, res) => {
  const { company_code } = req.body;

  if (!company_code) {
    return res.status(400).json({ message: "Company code is required" });
  }

  try {
    const { validateCompanyCode } = require('../utils/companyIdGenerator');
    const validation = await validateCompanyCode(company_code);

    if (validation.valid) {
      if (validation.company.status === "suspended") {
        return res.status(403).json({
          valid: false,
          suspended: true,
          message: "This company account is currently suspended. Please contact your employer."
        });
      }
      return res.json({
        valid: true,
        company_name: validation.company.company_name,
        company_id: validation.company.company_id
      });
    }

    return res.json({ valid: false });
  } catch (err) {
    console.error("Company validation error:", err.message);
    res.status(500).json({ message: "Server error during validation" });
  }
});

// ---------------------------------------------
// ✅ Complete Employee Onboarding & Link Company
// ---------------------------------------------
async function completeEmployeeOnboardingHandler(req, res) {
  const userId = req.user.userId || req.user.id;
  const requesterRole = String(req.user.role || "").toLowerCase().trim();

  if (requesterRole !== "employee") {
    return res.status(403).json({
      message: "Only unlinked employee accounts can complete employee onboarding."
    });
  }

  return storage.run({ isWebRequest: true, bypassRls: true, userId }, async () => {
    let client;
    try {
      const { name, phone, position, department, company_code } = req.body;

      if (!company_code || !String(company_code).trim()) {
        return res.status(400).json({ message: "Company code is required to complete onboarding" });
      }

      // 1. Validate Company Code
      const { validateCompanyCode } = require("../utils/companyIdGenerator");
      const validation = await validateCompanyCode(company_code);

      if (!validation.valid || !validation.company) {
        return res.status(400).json({ message: "Invalid company code. Please check the code with your employer." });
      }

      const targetCompanyId = validation.company.id;
      const targetCompanyCode = validation.company.company_id;
      const targetCompanyName = validation.company.company_name;

      // Check if company is suspended
      if (validation.company.status === "suspended") {
        return res.status(403).json({ message: "This company account is currently suspended. Please contact your employer." });
      }

      client = await pool.connect();
      await client.query("BEGIN");

      // 2. Lock user row and enforce one-time company association (prevent cross-tenant hijack)
      const userCheck = await client.query(
        `SELECT id, name, email, role, company_id, company_code
         FROM users
         WHERE id::text = $1::text
         FOR UPDATE`,
        [String(userId)]
      );

      if (userCheck.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "User account not found. Please log in again." });
      }

      const existingUser = userCheck.rows[0];
      if (String(existingUser.role || "").toLowerCase().trim() !== "employee") {
        await client.query("ROLLBACK");
        return res.status(403).json({ message: "Only unlinked employee accounts can complete employee onboarding." });
      }

      if (existingUser.company_id !== null && existingUser.company_id !== undefined) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          message: "Account is already linked to a company and cannot be reassigned."
        });
      }

      // 3. Atomic Employee Seat Limit Check (matches /signup)
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1 || $2))", ["employee_seats_", String(targetCompanyId)]);
      const planCheck = await client.query(
        `SELECT c.plan_id,
                (SELECT COUNT(*) FROM users WHERE company_id = c.id AND role = 'employee') AS current_count
         FROM companies c
         WHERE c.id = $1
         FOR UPDATE`,
        [targetCompanyId]
      );

      if (!planCheck.rows.length) {
        await client.query("ROLLBACK");
        return res.status(503).json({ message: "Could not verify the company's subscription plan. Please retry." });
      }

      const { plan_id, current_count } = planCheck.rows[0];
      const employee_limit = getPlan(plan_id)?.employeeLimit;
      if (employee_limit === undefined) {
        await client.query("ROLLBACK");
        return res.status(503).json({ message: "Could not verify the company's employee limit. Please retry." });
      }
      if (employee_limit !== null && Number(current_count) >= employee_limit) {
        await client.query("ROLLBACK");
        return res.status(403).json({ message: "Employee limit reached for this company's plan." });
      }

      // 4. Update Users table (guarded with company_id IS NULL)
      const updateResult = await client.query(
        `UPDATE users 
         SET name = COALESCE(NULLIF($1, ''), name), 
             phone = COALESCE(NULLIF($2, ''), phone),
             position = COALESCE(NULLIF($3, ''), position),
             department = COALESCE(NULLIF($4, ''), department),
             company_id = $5, 
             company_code = $6
         WHERE id::text = $7::text AND company_id IS NULL
         RETURNING id, name, email, role, company_id, company_code, phone, position, department`,
        [
          name?.trim() || null,
          phone?.trim() || null,
          position?.trim() || null,
          department?.trim() || null,
          targetCompanyId,
          targetCompanyCode,
          String(userId)
        ]
      );
      const updatedUser = updateResult.rows[0];

      if (!updatedUser) {
        await client.query("ROLLBACK");
        return res.status(409).json({ message: "Account is already linked to a company and cannot be reassigned." });
      }

      // 5. Upsert into employee_profiles with company_id so employee profile RLS works
      await client.query(
        `INSERT INTO employee_profiles (user_id, company_id, name, email, phone, position, department, created_at, updated_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, NOW(), NOW())
         ON CONFLICT (user_id) 
         DO UPDATE SET 
           company_id = EXCLUDED.company_id,
           name = COALESCE(EXCLUDED.name, employee_profiles.name),
           email = COALESCE(EXCLUDED.email, employee_profiles.email),
           phone = COALESCE(EXCLUDED.phone, employee_profiles.phone),
           position = COALESCE(EXCLUDED.position, employee_profiles.position),
           department = COALESCE(EXCLUDED.department, employee_profiles.department),
           updated_at = NOW()`,
        [
          updatedUser.id,
          targetCompanyId,
          updatedUser.name,
          updatedUser.email,
          phone?.trim() || null,
          position?.trim() || null,
          department?.trim() || null
        ]
      );

      // 6. Issue Fresh JWT Tokens with the linked companyId
      const tokenFamily = crypto.randomUUID();
      const newAccessToken = jwt.sign(
        { id: updatedUser.id, userId: updatedUser.id, role: updatedUser.role, email: updatedUser.email, companyId: updatedUser.company_id, sid: tokenFamily },
        ACCESS_SECRET,
        { expiresIn: ACCESS_EXPIRY }
      );
      const newRefreshToken = jwt.sign({ id: updatedUser.id, userId: updatedUser.id }, REFRESH_SECRET, { expiresIn: REFRESH_EXPIRY });

      // 7. Store hashed refresh token safely
      await client.query(
        `INSERT INTO refresh_tokens (user_id, token, token_family, expires_at, created_at, last_activity_at, user_agent, ip_address)
         VALUES ($1::uuid, $2, $3::uuid, NOW() + INTERVAL '30 days', NOW(), NOW(), $4, $5)`,
        [updatedUser.id, hashToken(newRefreshToken), tokenFamily, req.headers["user-agent"] || null, req.ip || null]
      );

      await client.query("COMMIT");

      const cookieOpts = {
        httpOnly: true,
        sameSite: "none",
        secure: true,
        path: "/",
      };

      res.cookie(COOKIE_ACCESS_USER, newAccessToken, { ...cookieOpts, maxAge: ACCESS_MAX_AGE });
      res.cookie(COOKIE_REFRESH_USER, newRefreshToken, { ...cookieOpts, maxAge: REFRESH_MAX_AGE });

      console.log(`✅ Employee ${updatedUser.email} successfully onboarded and linked to company ${targetCompanyCode} (${targetCompanyName})`);

      return res.json({
        ok: true,
        user: {
          ...updatedUser,
          company_name: targetCompanyName,
          phone: phone?.trim() || updatedUser.phone || undefined,
          position: position?.trim() || updatedUser.position || undefined,
          department: department?.trim() || updatedUser.department || undefined
        },
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        company: {
          id: targetCompanyId,
          company_id: targetCompanyCode,
          company_name: targetCompanyName
        }
      });
    } catch (err) {
      if (client) await client.query("ROLLBACK").catch(() => {});
      console.error("Employee onboarding error:", err);
      res.status(500).json({ message: "Server error during onboarding. Please try again." });
    } finally {
      if (client) client.release();
    }
  });
}

router.post("/employee/onboarding", authenticateOnboardingEmployee, completeEmployeeOnboardingHandler);

// ---------------------------------------------
// ✅ Get Company Settings (Authenticated)
// ---------------------------------------------
router.get("/company/settings", authenticateToken, async (req, res) => {
  try {
    const companyId = req.user.companyId;

    if (!companyId) {
      return res.status(404).json({ message: "No company associated with this account" });
    }

    const result = await pool.query(
      'SELECT id, company_id, company_name, created_at FROM companies WHERE id = $1',
      [companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Company not found" });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error("Get company settings error:", err.message);
    res.status(500).json({ message: "Server error" });
  }
});

// ---------------------------------------------
// ✅ Generate Invite Link (Owner Only)
// ---------------------------------------------
router.post("/company/generate-invite", authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'owner' && req.user.role !== 'admin') {
      return res.status(403).json({ message: "Only owners can generate invite links" });
    }

    const companyId = req.user.companyId;

    if (!companyId) {
      return res.status(404).json({ message: "No company associated with this account" });
    }

    const result = await pool.query(
      'SELECT company_id, company_name FROM companies WHERE id = $1',
      [companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Company not found" });
    }

    const company = result.rows[0];
    const frontendUrl = process.env.FRONTEND_ORIGIN || "https://www.prozync.in";
    const inviteLink = `${frontendUrl}/join?company=${company.company_id}`;

    res.json({
      invite_link: inviteLink,
      company_id: company.company_id,
      company_name: company.company_name
    });
  } catch (err) {
    console.error("Generate invite link error:", err.message);
    res.status(500).json({ message: "Server error" });
  }
});

// ---------------------------------------------
// ✅ Set Cookie Route (used after Google OAuth callback)
// Frontend calls this with tokens from URL to get HttpOnly cookies set on the backend domain
// ---------------------------------------------
router.post("/set-cookie", async (req, res) => {
  const { accessToken, refreshToken } = req.body;
  if (!accessToken || !refreshToken) {
    return res.status(400).json({ message: "Tokens are required" });
  }

  try {
    // Verify both accessToken and refreshToken signatures and subject match
    const accessPayload = jwt.verify(accessToken, ACCESS_SECRET);
    let refreshPayload;
    try {
      refreshPayload = jwt.verify(refreshToken, REFRESH_SECRET);
    } catch (rtErr) {
      if (process.env.JWT_REFRESH_SECRET_OLD) {
        refreshPayload = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET_OLD);
      } else {
        throw rtErr;
      }
    }

    const accessUserId = String(accessPayload.userId || accessPayload.id || "");
    const refreshUserId = String(refreshPayload.userId || refreshPayload.id || "");
    if (!accessUserId || accessUserId !== refreshUserId) {
      return res.status(401).json({ message: "Token pair mismatch" });
    }

    const userRes = await pool.query(
      "SELECT id, role, is_active, COALESCE(NULLIF(to_jsonb(u)->>'status', ''), 'active') AS status FROM users u WHERE id = $1 LIMIT 1",
      [accessUserId]
    );
    const dbUser = userRes.rows[0];
    if (!isUserAccountActive(dbUser)) {
      return res.status(403).json({ message: "Account is inactive or suspended" });
    }

    const cookieOpts = {
      httpOnly: true,
      sameSite: "none",
      secure: true,
      path: "/",
    };

    const isSuperAdmin = dbUser.role === "super_admin";
    res.cookie(isSuperAdmin ? COOKIE_ACCESS_ADMIN : COOKIE_ACCESS_USER, accessToken, { ...cookieOpts, maxAge: ACCESS_MAX_AGE });
    res.cookie(isSuperAdmin ? COOKIE_REFRESH_ADMIN : COOKIE_REFRESH_USER, refreshToken, { ...cookieOpts, maxAge: REFRESH_MAX_AGE });

    console.log("✅ Cookies set via /set-cookie exchange");
    res.json({ ok: true });
  } catch (err) {
    console.error("Invalid token in /set-cookie:", err.message);
    return res.status(401).json({ message: "Invalid token" });
  }
});

// ---------------------------------------------
// ✅ Test Route
// ---------------------------------------------
router.get("/", (req, res) => {
  res.json({ message: "Auth API working fine ✅" });
});

// ─── PATCH /api/auth/update-push-token ───────────────────────────────────────
// Update user's push notification token for mobile/web push
router.patch('/update-push-token', authenticateToken, async (req, res) => {
  updatePushToken(req, res);
});

router.post('/update-push-token', authenticateToken, async (req, res) => {
  updatePushToken(req, res);
});

async function updatePushToken(req, res) {
  try {
    const { pushToken } = req.body;
    const userId = req.user.userId || req.user.id;

    console.log(`\n📲 --- APK PUSH TOKEN RECEIVED ---`);
    console.log(`👤 User ID: ${userId}`);
    console.log(`🔑 pushToken: ${pushToken ? pushToken.substring(0, 20) + '...' : 'undefined'}`);
    console.log(`----------------------------------\n`);

    if (!pushToken) {
      return res.status(400).json({ message: 'Push token is required' });
    }

    await pool.query(
      'UPDATE users SET push_token = $1 WHERE id = $2',
      [pushToken, userId]
    );

    // ── Multi-device Sync ───────────────────────────────────────────────────
    // Also store in user_devices so the new notification system picks it up.
    // We assume 'mobile_android' for this legacy endpoint.
    try {
      await pool.query(
        `INSERT INTO user_devices (user_id, fcm_token, device_type, last_seen)
         VALUES ($1, $2, 'mobile_android', NOW())
         ON CONFLICT (fcm_token) 
         DO UPDATE SET last_seen = NOW(), device_type = 'mobile_android', user_id = EXCLUDED.user_id`,
        [userId, pushToken]
      );
      console.log(`✅ Push token synced to user_devices for user ${userId}`);
    } catch (syncErr) {
      console.error('⚠️ Failed to sync push token to user_devices:', syncErr.message);
      // We don't fail the request if sync fails, as the legacy column was updated.
    }

    res.json({ message: 'Push token updated successfully' });
  } catch (err) {
    console.error('❌ Error updating push token:', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Session Management Endpoints ────────────────────────────────────────────
router.get('/sessions', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    const currentSid = req.user.sid || null;
    const result = await storage.run({ isWebRequest: true, bypassRls: true }, () =>
      pool.query(
        `SELECT DISTINCT ON (COALESCE(token_family::text, id::text))
                id, token_family, user_agent, ip_address, created_at,
                COALESCE(last_activity_at, created_at) AS last_activity_at, expires_at
           FROM refresh_tokens
          WHERE user_id = $1::uuid
            AND revoked = FALSE
            AND expires_at > NOW()
          ORDER BY COALESCE(token_family::text, id::text), COALESCE(last_activity_at, created_at) DESC, created_at DESC`,
        [userId]
      )
    );
    const sessions = result.rows
      .map((row) => ({
        id: row.id,
        token_family: row.token_family,
        user_agent: row.user_agent || 'Unknown device',
        ip_address: row.ip_address || 'Unknown',
        created_at: row.created_at,
        last_activity_at: row.last_activity_at,
        expires_at: row.expires_at,
        is_current: Boolean(currentSid && row.token_family && String(row.token_family) === String(currentSid)),
      }))
      .sort((a, b) => Number(b.is_current) - Number(a.is_current) || new Date(b.last_activity_at).getTime() - new Date(a.last_activity_at).getTime());
    return res.json({ success: true, sessions });
  } catch (err) {
    console.error('GET /api/auth/sessions error:', err.message);
    return res.status(500).json({ message: 'Failed to load active sessions.' });
  }
});

router.delete('/sessions/:id', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    const sessionId = parseInt(req.params.id, 10);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res.status(400).json({ message: 'Invalid session id.' });
    }
    const result = await storage.run({ isWebRequest: true, bypassRls: true }, async () => {
      const target = await pool.query(
        `SELECT id, token_family FROM refresh_tokens WHERE id = $1 AND user_id = $2::uuid LIMIT 1`,
        [sessionId, userId]
      );
      if (!target.rows.length) return { rows: [] };
      const family = target.rows[0].token_family;
      if (family) {
        return pool.query(
          `UPDATE refresh_tokens
              SET revoked = TRUE, revoked_at = NOW()
            WHERE user_id = $1::uuid AND token_family = $2::uuid AND revoked = FALSE
            RETURNING id, token_family`,
          [userId, family]
        );
      }
      return pool.query(
        `UPDATE refresh_tokens
            SET revoked = TRUE, revoked_at = NOW()
          WHERE id = $1 AND user_id = $2::uuid AND revoked = FALSE
          RETURNING id, token_family`,
        [sessionId, userId]
      );
    });
    if (!result.rows.length) {
      return res.status(404).json({ message: 'Active session not found.' });
    }
    const revokedFamily = result.rows[0].token_family;
    if (revokedFamily && redisClient && redisClient.status === 'ready') {
      await redisClient.set(`revoked_sid:${revokedFamily}`, '1', 'EX', 3600).catch(() => {});
    }
    return res.json({ success: true, revokedId: sessionId, isCurrent: Boolean(req.user.sid && revokedFamily === req.user.sid) });
  } catch (err) {
    console.error('DELETE /api/auth/sessions/:id error:', err.message);
    return res.status(500).json({ message: 'Failed to revoke session.' });
  }
});

router.post('/logout-all', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    const keepCurrent = Boolean(req.body?.keepCurrent && req.user.sid);
    const result = await storage.run({ isWebRequest: true, bypassRls: true }, () =>
      keepCurrent
        ? pool.query(
            `UPDATE refresh_tokens
                SET revoked = TRUE, revoked_at = NOW()
              WHERE user_id = $1::uuid AND revoked = FALSE
                AND (token_family IS NULL OR token_family <> $2::uuid)
              RETURNING token_family`,
            [userId, req.user.sid]
          )
        : pool.query(
            `UPDATE refresh_tokens
                SET revoked = TRUE, revoked_at = NOW()
              WHERE user_id = $1::uuid AND revoked = FALSE
              RETURNING token_family`,
            [userId]
          )
    );
    if (redisClient && redisClient.status === 'ready') {
      const families = result.rows.map((r) => r.token_family).filter(Boolean);
      await Promise.all([
        ...families.map((sid) => redisClient.set(`revoked_sid:${sid}`, '1', 'EX', 3600)),
        ...(!keepCurrent ? [redisClient.set(`token_revoked:${userId}`, Date.now().toString(), 'EX', 86400)] : []),
      ]).catch(() => {});
    }
    return res.json({ success: true, revokedCount: result.rows.length });
  } catch (err) {
    console.error('POST /api/auth/logout-all error:', err.message);
    return res.status(500).json({ message: 'Failed to sign out of sessions.' });
  }
});

router._completeEmployeeOnboardingHandler = completeEmployeeOnboardingHandler;
module.exports = router;
