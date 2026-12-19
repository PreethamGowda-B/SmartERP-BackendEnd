/**
 * routes/customer/auth.js
 *
 * Customer Portal authentication routes:
 *   GET  /csrf              â€” issue CSRF token
 *   POST /send-otp          â€” send OTP to email
 *   POST /verify-otp        â€” verify OTP
 *   POST /signup            â€” register new customer
 *   POST /login             â€” authenticate customer
 *   POST /refresh           â€” rotate refresh token
 *   POST /logout            â€” revoke refresh token + clear cookies
 *   GET  /google            â€” initiate Google OAuth (customer-specific strategy)
 *   GET  /google/callback   â€” handle Google OAuth callback
 *   POST /onboarding        â€” complete onboarding (set company_id + phone)
 *   GET  /validate-company  â€” check if a company code is valid
 */

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { body, validationResult } = require('express-validator');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const { Resend } = require('resend');

const { pool } = require('../../db');
const { redisClient } = require('../../utils/redis');
const { validateCompanyCode } = require('../../utils/companyIdGenerator');
const { storage } = require('../../middleware/als');
const { hashToken } = require('../../utils/tokenHash');
const { createAuthRouteRlsScope, CUSTOMER_IDENTITY_LOOKUP_ROUTES } = require('../../middleware/authRouteRlsScope');
const {
  isSessionInactive,
  evaluateTokenInactivity,
  handleConcurrentRotation,
} = require('../../services/sessionLifecycleService');

// Only unauthenticated identity lookup and account bootstrap endpoints receive
// cross-company context. Unknown methods/paths fail closed.
router.use(createAuthRouteRlsScope({ storage, crossTenantRoutes: CUSTOMER_IDENTITY_LOOKUP_ROUTES }));


// â”€â”€â”€ Constants â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const CUSTOMER_PORTAL_ORIGIN = process.env.CUSTOMER_PORTAL_ORIGIN || 'http://localhost:3001';
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;

const cookieOpts = {
  httpOnly: true,
  sameSite: 'none',
  secure: true,
  path: '/',
  ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : (process.env.NODE_ENV === 'production' ? { domain: '.prozync.in' } : {}))
};
const ACCESS_MAX_AGE = 60 * 60 * 1000;        // 1 hour
const REFRESH_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 days

// â”€â”€â”€ Resend client â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const resend = new Resend(process.env.RESEND_API_KEY);

// â”€â”€â”€ Audit log helper (non-blocking) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function auditLog(req, customerId, action, details, companyId) {
  pool.query(
    `INSERT INTO activities (user_id, action, activity_type, details, ip_address, user_agent, company_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
    [
      customerId || null,
      action,
      'customer_auth',
      JSON.stringify(details || {}),
      req.ip,
      req.get('user-agent'),
      companyId || null,
    ]
  ).catch(e => console.error('Audit log error:', e.message));
}

// â”€â”€â”€ Issue full JWT cookies helper â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function issueTokens(res, req, customer, existingFamily = null) {
  const tokenFamily = existingFamily || crypto.randomUUID();
  const accessToken = jwt.sign(
    { id: customer.id, role: 'customer', companyId: customer.company_id, email: customer.email, sid: tokenFamily },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  const refreshToken = jwt.sign(
    { id: customer.id },
    JWT_REFRESH_SECRET,
    { expiresIn: '30d' }
  );

  // Store refresh token in dedicated customer_refresh_tokens table (Hashed at rest)
  await pool.query(
    `INSERT INTO customer_refresh_tokens
       (customer_id, token, token_family, expires_at, created_at, last_activity_at, user_agent, ip_address)
     VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NOW(), NOW(), $4, $5)`,
    [
      customer.id,
      hashToken(refreshToken),
      tokenFamily,
      req.get('user-agent') || null,
      req.ip || null,
    ]
  );

  // Set cookies
  res.cookie('customer_access_token', accessToken, {
    ...cookieOpts,
    maxAge: ACCESS_MAX_AGE,
  });
  res.cookie('customer_refresh_token', refreshToken, {
    ...cookieOpts,
    maxAge: REFRESH_MAX_AGE,
  });

  // Rotate CSRF token
  const newCsrf = crypto.randomBytes(32).toString('hex');
  res.cookie('csrf_token', newCsrf, {
    httpOnly: false,
    sameSite: 'none',
    secure: true,
    path: '/',
    maxAge: ACCESS_MAX_AGE,
  });

  return { accessToken, refreshToken, tokenFamily };
}

// â”€â”€â”€ CSRF validation middleware â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Applied to all non-GET routes in this router.
// Skipped for: /csrf endpoint, SSE routes, requests with Authorization: Bearer header.
router.use((req, res, next) => {
  // Only protect mutating methods
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }

  // Skip CSRF for the /csrf endpoint itself
  if (req.path === '/csrf') {
    return next();
  }

  // Skip if Authorization: Bearer is present (API clients)
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return next();
  }

  const csrfHeader = req.headers['x-csrf-token'];
  const csrfCookie = req.cookies && req.cookies['csrf_token'];

  // If no cookie yet (unauthenticated pre-auth request), allow through — client must call /csrf first
  // If an authenticated session cookie is already present, require csrf_token cookie + header
  const hasSessionCookie = Boolean(req.cookies?.['customer_access_token'] || req.cookies?.['customer_refresh_token']);
  if (!csrfCookie) {
    if (hasSessionCookie) {
      return res.status(403).json({ message: 'Invalid CSRF token' });
    }
    return next();
  }

  if (!csrfHeader) {
    return res.status(403).json({ message: 'Invalid CSRF token' });
  }

  try {
    const headerBuf = Buffer.from(csrfHeader, 'utf8');
    const cookieBuf = Buffer.from(csrfCookie, 'utf8');

    if (
      headerBuf.length !== cookieBuf.length ||
      !crypto.timingSafeEqual(headerBuf, cookieBuf)
    ) {
      return res.status(403).json({ message: 'Invalid CSRF token' });
    }
  } catch {
    return res.status(403).json({ message: 'Invalid CSRF token' });
  }

  next();
});

// â”€â”€â”€ GET /csrf â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.get('/csrf', (req, res) => {
  const csrfToken = crypto.randomBytes(32).toString('hex');
  res.cookie('csrf_token', csrfToken, {
    httpOnly: false,   // Must be readable by JS
    sameSite: 'none',
    secure: true,
    path: '/',
    maxAge: ACCESS_MAX_AGE,
  });
  return res.json({ csrfToken });
});

// â”€â”€â”€ POST /send-otp â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.post('/send-otp', [
  body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: 'Valid email required', errors: errors.array() });
  }

  const { email } = req.body;

  try {
    // Email conflict check â€” block if email already exists in users table (owner/employee)
    const userConflict = await pool.query(
      'SELECT id FROM users WHERE email = $1 LIMIT 1',
      [email]
    );
    if (userConflict.rows.length > 0) {
      auditLog(req, null, 'email_conflict_blocked', { email, source: 'customer_signup' }, null);
      return res.status(409).json({
        message: 'This email is already registered as an employee or owner. Please use a different email to create a customer account.',
      });
    }

    // Redis rate limiting (only if Redis is available)
    if (redisClient && redisClient.status === 'ready') {
      try {
        // 60-second cooldown between requests (Requirement 2.3)
        const cooldownKey = `otp_cooldown:${email}`;
        const cooldown = await redisClient.get(cooldownKey);
        if (cooldown) {
          const ttl = await redisClient.ttl(cooldownKey);
          return res.status(429).json({
            message: 'Please wait before requesting another OTP.',
            retryAfter: ttl > 0 ? ttl : 60,
          });
        }

        // Max 5 OTPs per 10-minute window (Requirement 2.2)
        const countKey = `otp_attempts:${email}`;
        const count = await redisClient.get(countKey);
        if (count && parseInt(count, 10) >= 5) {
          const ttl = await redisClient.ttl(countKey);
          return res.status(429).json({
            message: 'Too many OTP requests. Please try again later.',
            retryAfter: ttl > 0 ? ttl : 600,
          });
        }
      } catch (redisErr) {
        // Redis failure must NOT block OTP sending
        console.warn('OTP rate limit Redis check failed (non-fatal):', redisErr.message);
      }
    }

    // Generate 6-digit OTP using CSPRNG and store hashed at rest
    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = hashToken(`${email}:customer:${otp}`);

    // Delete old customer OTPs for this email, then insert new hashed one
    await pool.query("DELETE FROM email_otps WHERE LOWER(email) = $1 AND account_type = 'customer'", [email.toLowerCase()]);
    await pool.query(
      `INSERT INTO email_otps (email, otp_code, account_type, purpose, expires_at, used, created_at)
       VALUES ($1, $2, 'customer', 'email_verification', NOW() + INTERVAL '10 minutes', FALSE, NOW())`,
      [email.toLowerCase(), otpHash]
    );

    // Set Redis cooldown and increment count (after DB insert to avoid counting failed sends)
    if (redisClient && redisClient.status === 'ready') {
      try {
        const cooldownKey = `otp_cooldown:${email}`;
        const countKey = `otp_attempts:${email}`;
        await redisClient.set(cooldownKey, '1', 'EX', 60);
        await redisClient.incr(countKey);
        await redisClient.expire(countKey, 600);
      } catch (redisErr) {
        console.warn('OTP Redis counter update failed (non-fatal):', redisErr.message);
      }
    }

    // Send OTP via Resend
    await resend.emails.send({
      from: 'SmartERP <noreply@prozync.in>',
      to: email,
      subject: 'Your SmartERP Verification Code',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px; background: #f8fafc; border-radius: 12px;">
          <h2 style="color: #1e293b; text-align: center;">Email Verification</h2>
          <p style="color: #64748b; text-align: center;">Use the code below to verify your email.</p>
          <div style="background: white; border: 2px solid #e2e8f0; border-radius: 12px; padding: 24px; text-align: center; margin-bottom: 24px;">
            <div style="font-size: 42px; font-weight: bold; letter-spacing: 10px; color: #4F46E5; font-family: monospace;">${otp}</div>
          </div>
          <p style="color: #94a3b8; text-align: center; font-size: 13px;">This code expires in <strong>10 minutes</strong>. Do not share it with anyone.</p>
        </div>
      `,
    });

    // Non-blocking audit log
    pool.query(
      `INSERT INTO activities (user_id, activity_type, details, ip_address, created_at)
       VALUES ($1, $2, $3, $4, NOW())`,
      [null, 'otp_request', JSON.stringify({ email }), req.ip]
    ).catch(e => console.error('Audit log error:', e.message));

    return res.json({ ok: true, message: 'OTP sent' });
  } catch (err) {
    console.error('send-otp error:', err.message);
    return res.status(500).json({ message: 'Failed to send OTP. Please try again.' });
  }
});

// â”€â”€â”€ POST /verify-otp â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.post('/verify-otp', [
  body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
  body('otp').isLength({ min: 6, max: 6 }).withMessage('OTP must be 6 digits'),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: 'Invalid or expired code.' });
  }

  const normalizedEmail = String(req.body.email || '').toLowerCase().trim();
  const plainOtp = String(req.body.otp || '').trim();
  const verifyAttemptKey = `customer_email_verify_otp_attempts:${normalizedEmail}`;

  if (redisClient && redisClient.status === 'ready') {
    try {
      const attempts = await redisClient.get(verifyAttemptKey);
      if (attempts && parseInt(attempts, 10) >= 5) {
        return res.status(429).json({ message: 'Too many failed attempts. Please request a new verification code.' });
      }
    } catch (_) {}
  }

  try {
    const otpHash = hashToken(`${normalizedEmail}:customer:${plainOtp}`);
    const result = await pool.query(
      `SELECT id FROM email_otps
       WHERE LOWER(email) = $1
         AND account_type = 'customer'
         AND otp_code = $2
         AND used = FALSE
         AND expires_at > NOW()
       LIMIT 1`,
      [normalizedEmail, otpHash]
    );

    if (result.rows.length === 0) {
      if (redisClient && redisClient.status === 'ready') {
        try {
          await redisClient.incr(verifyAttemptKey);
          await redisClient.expire(verifyAttemptKey, 600);
        } catch (_) {}
      }
      // Non-blocking audit log for OTP failure
      pool.query(
        `INSERT INTO activities (user_id, activity_type, details, ip_address, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [null, 'otp_failure', JSON.stringify({ email: normalizedEmail }), req.ip]
      ).catch(e => console.error('Audit log error:', e.message));
      return res.status(400).json({ message: 'Invalid or expired code.' });
    }

    if (redisClient && redisClient.status === 'ready') {
      await redisClient.del(verifyAttemptKey).catch(() => {});
    }

    // Mark OTP as used
    await pool.query('UPDATE email_otps SET used = TRUE WHERE id = $1', [result.rows[0].id]);

    return res.json({ ok: true, verified: true });
  } catch (err) {
    console.error('verify-otp error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// â”€â”€â”€ POST /signup â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.post('/signup', [
  body('name').trim().notEmpty().withMessage('Name is required'),
  body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
  body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
  body('phone').trim().notEmpty().withMessage('Phone is required'),
  body('company_code').trim().notEmpty().withMessage('Company code is required'),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: 'Validation failed', errors: errors.array() });
  }

  const { name, email, password, phone, company_code } = req.body;

  try {
    // Check verified OTP within 15 minutes
    const otpCheck = await pool.query(
      `SELECT id FROM email_otps
       WHERE LOWER(email) = LOWER($1)
         AND account_type = 'customer'
         AND purpose = 'email_verification'
         AND used = TRUE
         AND created_at > NOW() - INTERVAL '15 minutes'
       LIMIT 1`,
      [email]
    );

    if (otpCheck.rows.length === 0) {
      return res.status(403).json({ message: 'Email not verified. Please verify your email first.' });
    }

    // Validate company code
    const companyResult = await validateCompanyCode(company_code);
    if (!companyResult.valid) {
      return res.status(400).json({ message: 'Invalid company code' });
    }

    const companyId = companyResult.company.id;

    // Check email uniqueness in customers table
    const existingCustomer = await pool.query(
      'SELECT id FROM customers WHERE email = $1',
      [email]
    );
    if (existingCustomer.rows.length > 0) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }

    // Re-check users table (final guard before account creation)
    const userConflictFinal = await pool.query(
      'SELECT id FROM users WHERE email = $1 LIMIT 1',
      [email]
    );
    if (userConflictFinal.rows.length > 0) {
      auditLog(req, null, 'email_conflict_blocked', { email, source: 'customer_signup' }, null);
      return res.status(409).json({
        message: 'This email is already registered as an employee or owner. Please use a different email to create a customer account.',
      });
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, 10);

    // Insert customer
    const insertResult = await pool.query(
      `INSERT INTO customers (name, email, password_hash, phone, company_id, auth_provider, is_verified)
       VALUES ($1, $2, $3, $4, $5, 'manual', TRUE)
       RETURNING id`,
      [name, email, passwordHash, phone, companyId]
    );

    const customerId = insertResult.rows[0].id;

    // Non-blocking audit log
    auditLog(req, customerId, 'customer_signup', { email, company_id: companyId }, companyId);

    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('signup error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// â”€â”€â”€ POST /login â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.post('/login', [
  body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
  body('password').notEmpty().withMessage('Password is required'),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: 'Invalid credentials' });
  }

  const { email, password } = req.body;
  const ip = req.ip;

  try {
    // Check Redis lockout by email
    if (redisClient && redisClient.status === 'ready') {
      try {
        const emailLockKey = `customer_login_lock:${email}`;
        const ipLockKey = `customer_login_lock_ip:${ip}`;

        const emailLocked = await redisClient.get(emailLockKey);
        if (emailLocked) {
          const ttl = await redisClient.ttl(emailLockKey);
          return res.status(429).json({
            message: 'Too many failed attempts. Please try again in 15 minutes.',
            retryAfter: ttl,
          });
        }

        const ipLocked = await redisClient.get(ipLockKey);
        if (ipLocked) {
          const ttl = await redisClient.ttl(ipLockKey);
          return res.status(429).json({
            message: 'Too many failed attempts. Please try again in 15 minutes.',
            retryAfter: ttl,
          });
        }
      } catch (redisErr) {
        // Redis failure must NOT block login
        console.warn('Login lockout Redis check failed (non-fatal):', redisErr.message);
      }
    }

    // Look up customer
    const customerResult = await pool.query(
      'SELECT * FROM customers WHERE email = $1',
      [email]
    );

    // Helper: increment failure counters
    async function incrementFailures() {
      if (!redisClient || redisClient.status !== 'ready') return;
      try {
        const emailCountKey = `customer_login_fail_count:${email}`;
        const ipCountKey = `customer_login_fail_count_ip:${ip}`;

        const emailCount = await redisClient.incr(emailCountKey);
        await redisClient.expire(emailCountKey, 900);
        if (emailCount >= 5) {
          await redisClient.set(`customer_login_lock:${email}`, '1', 'EX', 900);
        }

        const ipCount = await redisClient.incr(ipCountKey);
        await redisClient.expire(ipCountKey, 900);
        if (ipCount >= 5) {
          await redisClient.set(`customer_login_lock_ip:${ip}`, '1', 'EX', 900);
        }
      } catch (redisErr) {
        console.warn('Login failure counter Redis error (non-fatal):', redisErr.message);
      }
    }

    if (customerResult.rows.length === 0) {
      await incrementFailures();
      // Non-blocking audit log
      pool.query(
        `INSERT INTO activities (user_id, activity_type, details, ip_address, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [null, 'login_failure', JSON.stringify({ email, reason: 'user_not_found' }), req.ip]
      ).catch(e => console.error('Audit log error:', e.message));
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const customer = customerResult.rows[0];

    // Compare password
    const passwordMatch = await bcrypt.compare(password, customer.password_hash || '');
    if (!passwordMatch) {
      await incrementFailures();
      // Non-blocking audit log
      pool.query(
        `INSERT INTO activities (user_id, activity_type, details, ip_address, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [customer.id, 'login_failure', JSON.stringify({ email, reason: 'wrong_password' }), req.ip]
      ).catch(e => console.error('Audit log error:', e.message));
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    // Check is_verified BEFORE company status (Requirement 3.6)
    if (!customer.is_verified) {
      return res.status(403).json({ message: 'Please verify your email before logging in.' });
    }

    // Check company status — suspended OR inactive subscription
    if (customer.company_id) {
      const companyCheck = await pool.query(
        "SELECT status, subscription_status FROM companies WHERE id = $1",
        [customer.company_id]
      );
      const company = companyCheck.rows[0];
      if (company) {
        if (company.status === 'suspended') {
          return res.status(403).json({ message: 'Account Suspended/Disabled' });
        }
        if (company.subscription_status === 'expired' || company.subscription_status === 'cancelled') {
          return res.status(403).json({ message: 'Company subscription inactive' });
        }
      }
    }

    // Clear failure counters on success
    if (redisClient && redisClient.status === 'ready') {
      try {
        await redisClient.del(`customer_login_fail_count:${email}`);
        await redisClient.del(`customer_login_fail_count_ip:${ip}`);
        await redisClient.del(`customer_login_lock:${email}`);
        await redisClient.del(`customer_login_lock_ip:${ip}`);
      } catch (redisErr) {
        console.warn('Login counter clear Redis error (non-fatal):', redisErr.message);
      }
    }

    // Issue tokens
    await issueTokens(res, req, customer);

    // Non-blocking audit log
    auditLog(req, customer.id, 'customer_login_success', { email }, customer.company_id);

    return res.json({
      ok: true,
      user: {
        id: customer.id,
        name: customer.name,
        email: customer.email,
        company_id: customer.company_id,
      },
    });
  } catch (err) {
    console.error('login error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /refresh ────────────────────────────────────────────────────────────
router.post('/refresh', async (req, res) => {
  const refreshToken = req.cookies && req.cookies['customer_refresh_token'];

  if (!refreshToken) {
    return res.status(401).json({ message: 'No refresh token provided' });
  }

  let client = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const hashedToken = hashToken(refreshToken);
    // Look up token in dedicated customer_refresh_tokens table (support both hashed and legacy unhashed)
    const tokenResult = await client.query(
      `SELECT * FROM customer_refresh_tokens WHERE token = $1 OR token = $2 FOR UPDATE`,
      [hashedToken, refreshToken]
    );

    if (tokenResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(401).json({ message: 'Invalid refresh token' });
    }

    const storedToken = tokenResult.rows[0];

    // 1. INACTIVITY CHECK (Rolling 7-day inactivity expiration)
    const inactivity = evaluateTokenInactivity(storedToken);
    if (inactivity.isInactive) {
      if (storedToken.token_family) {
        await client.query(
          'UPDATE customer_refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE customer_id = $1 AND token_family = $2::uuid',
          [storedToken.customer_id, storedToken.token_family]
        ).catch(() => {});
      } else {
        await client.query(
          'UPDATE customer_refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE id = $1',
          [storedToken.id]
        ).catch(() => {});
      }
      await client.query('COMMIT');

      // Clear customer session cookies on inactivity expiry
      const clearOpts = { path: '/', sameSite: 'none', secure: true };
      res.clearCookie('customer_access_token', clearOpts);
      res.clearCookie('customer_refresh_token', clearOpts);
      res.clearCookie('csrf_token', clearOpts);

      auditLog(req, storedToken.customer_id, 'customer_session_expired_inactivity', {}, null);
      return res.status(401).json({
        message: 'Your session expired due to inactivity. Please sign in again.',
        code: 'SESSION_EXPIRED_INACTIVITY',
        expired: true,
      });
    }

    // 2. CONCURRENCY GRACE PERIOD & REPLAY DETECTION
    if (storedToken.revoked) {
      const concurrency = await handleConcurrentRotation({
        tokenRow: storedToken,
        table: 'customer_refresh_tokens',
        client,
      });

      if (concurrency.isGracePeriod && concurrency.activeTokenRow) {
        const customerRes = await client.query('SELECT * FROM customers WHERE id = $1', [storedToken.customer_id]);
        if (customerRes.rows.length > 0) {
          const customer = customerRes.rows[0];
          const activeFamily = concurrency.activeTokenRow.token_family || storedToken.token_family;

          const activeAccessToken = jwt.sign(
            { id: customer.id, role: 'customer', companyId: customer.company_id, email: customer.email, sid: activeFamily },
            JWT_SECRET,
            { expiresIn: '1h' }
          );

          await client.query('COMMIT');

          res.cookie('customer_access_token', activeAccessToken, {
            ...cookieOpts,
            maxAge: ACCESS_MAX_AGE,
          });

          return res.json({ ok: true });
        }
      }

      // Beyond grace period - genuine replay attack
      await client.query(
        'UPDATE customer_refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE token_family = $1::uuid',
        [storedToken.token_family]
      ).catch(() => {});
      await client.query('COMMIT');

      const clearOpts = { path: '/', sameSite: 'none', secure: true };
      res.clearCookie('customer_access_token', clearOpts);
      res.clearCookie('customer_refresh_token', clearOpts);
      res.clearCookie('csrf_token', clearOpts);

      auditLog(req, storedToken.customer_id, 'customer_token_replay', {}, null);
      return res.status(401).json({ message: 'Security alert: Token reuse detected.' });
    }

    // 3. Verify JWT
    let payload;
    try {
      payload = jwt.verify(refreshToken, JWT_REFRESH_SECRET);
    } catch {
      await client.query('ROLLBACK');
      return res.status(401).json({ message: 'Invalid refresh token' });
    }

    // 4. Fetch customer
    const customerResult = await client.query(
      'SELECT * FROM customers WHERE id = $1',
      [payload.id]
    );

    if (customerResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(401).json({ message: 'Customer not found' });
    }

    const customer = customerResult.rows[0];

    // 5. Revoke old token with revoked_at timestamp
    await client.query(
      'UPDATE customer_refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE id = $1',
      [storedToken.id]
    );

    // 6. Issue new tokens
    const newAccessToken = jwt.sign(
      { id: customer.id, role: 'customer', companyId: customer.company_id, email: customer.email, sid: storedToken.token_family },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    const newRefreshToken = jwt.sign(
      { id: customer.id },
      JWT_REFRESH_SECRET,
      { expiresIn: '30d' }
    );

    await client.query(
      `INSERT INTO customer_refresh_tokens
         (customer_id, token, token_family, expires_at, created_at, last_activity_at, user_agent, ip_address)
       VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NOW(), NOW(), $4, $5)`,
      [
        customer.id,
        hashToken(newRefreshToken),
        storedToken.token_family,
        req.get('user-agent') || null,
        req.ip || null,
      ]
    );

    await client.query('COMMIT');

    // Set cookies
    res.cookie('customer_access_token', newAccessToken, {
      ...cookieOpts,
      maxAge: ACCESS_MAX_AGE,
    });
    res.cookie('customer_refresh_token', newRefreshToken, {
      ...cookieOpts,
      maxAge: REFRESH_MAX_AGE,
    });

    const newCsrf = crypto.randomBytes(32).toString('hex');
    res.cookie('csrf_token', newCsrf, {
      httpOnly: false,
      sameSite: 'none',
      secure: true,
      path: '/',
      maxAge: ACCESS_MAX_AGE,
    });

    auditLog(req, customer.id, 'customer_token_refresh', {}, customer.company_id);
    return res.json({ ok: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('refresh error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  } finally {
    if (client) client.release();
  }
});

// ─── POST /logout ─────────────────────────────────────────────────────────────
async function customerLogoutHandler(req, res) {
  const refreshToken =
    (req.cookies && req.cookies['customer_refresh_token']) ||
    (req.body && typeof req.body.refreshToken === 'string' ? req.body.refreshToken.trim() : null);

  let revokedCustomerId = null;

  if (refreshToken) {
    try {
      const tokenHash = hashToken(refreshToken);
      const rtRes = await pool.query(
        'SELECT id, customer_id, token_family FROM customer_refresh_tokens WHERE token = $1 OR token = $2 LIMIT 1',
        [tokenHash, refreshToken]
      );

      if (rtRes.rows.length > 0) {
        const row = rtRes.rows[0];
        revokedCustomerId = row.customer_id;

        if (row.token_family) {
          await pool.query(
            'UPDATE customer_refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE customer_id = $1 AND token_family = $2::uuid AND revoked = FALSE',
            [row.customer_id, row.token_family]
          );
        } else {
          await pool.query(
            'UPDATE customer_refresh_tokens SET revoked = TRUE, revoked_at = NOW() WHERE id = $1 AND revoked = FALSE',
            [row.id]
          );
        }

        // Immediately invalidate active customer access tokens in Redis
        if (redisClient && redisClient.status === 'ready') {
          const ops = [
            redisClient.set(`customer_token_revoked:${row.customer_id}`, Date.now().toString(), 'EX', 86400),
          ];
          if (row.token_family) {
            ops.push(redisClient.set(`revoked_sid:${row.token_family}`, '1', 'EX', 86400));
          }
          await Promise.all(ops).catch(() => {});
        }
      }
    } catch (e) {
      console.error('Logout revoke error:', e.message);
    }
  }

  // Fallback revocation path: if no refresh cookie/token matched, safely verify
  // the access cookie or Authorization Bearer token so access-cookie-only logout
  // still revokes the session immediately in Redis.
  if (!revokedCustomerId) {
    const accessToken =
      (req.cookies && req.cookies['customer_access_token']) ||
      (req.headers?.authorization && req.headers.authorization.startsWith('Bearer ')
        ? req.headers.authorization.slice('Bearer '.length).trim()
        : null);
    if (accessToken) {
      const secrets = [process.env.JWT_SECRET, process.env.JWT_SECRET_OLD].filter(Boolean);
      let decoded = null;
      for (const secret of secrets) {
        try {
          decoded = jwt.verify(accessToken, secret);
          break;
        } catch (_) {}
      }
      if (decoded && decoded.role === 'customer') {
        const cid = decoded.id || decoded.customerId || decoded.userId;
        if (cid) {
          revokedCustomerId = cid;
          if (redisClient && redisClient.status === 'ready') {
            const ops = [
              redisClient.set(`customer_token_revoked:${cid}`, Date.now().toString(), 'EX', 86400),
            ];
            if (decoded.sid) {
              ops.push(redisClient.set(`revoked_sid:${decoded.sid}`, '1', 'EX', 86400));
            }
            await Promise.all(ops).catch(() => {});
          }
        }
      }
    }
  }

  // Clear cookies
  res.clearCookie('customer_access_token', { path: '/', sameSite: 'none', secure: true });
  res.clearCookie('customer_refresh_token', { path: '/', sameSite: 'none', secure: true });
  res.clearCookie('customer_onboarding_token', { path: '/', sameSite: 'none', secure: true });
  res.clearCookie('csrf_token', { path: '/', sameSite: 'none', secure: true });

  // Non-blocking audit log
  auditLog(req, revokedCustomerId, 'customer_logout', {}, null);

  return res.json({ ok: true });
}

router.post('/logout', customerLogoutHandler);

// â”€â”€â”€ Google OAuth â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The unified Google OAuth strategy now lives in routes/auth.js.
// Customer portal Google sign-in is initiated via:
//   GET /api/v1/auth/google?type=customer
// The single callback URL is: /api/v1/auth/google/callback
// No routes needed here â€” keeping this comment so it's clear the removal was intentional.


// â”€â”€â”€ POST /onboarding â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.post('/onboarding', [
  body('company_code').trim().notEmpty().withMessage('Company code is required'),
  body('phone').optional().trim(),
], async (req, res) => {
  // Read tempToken from HttpOnly onboarding cookie (primary), Authorization header, or request body
  let tempToken = req.cookies?.customer_onboarding_token || null;
  if (!tempToken) {
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      tempToken = authHeader.split(' ')[1];
    } else if (req.body && req.body.tempToken) {
      tempToken = req.body.tempToken;
    }
  }

  if (!tempToken) {
    return res.status(401).json({ message: 'Session expired. Please sign in again.' });
  }

  let payload;
  try {
    payload = jwt.verify(tempToken, JWT_SECRET);
  } catch {
    return res.status(401).json({ message: 'Session expired. Please sign in again.' });
  }

  if (payload.purpose !== 'onboarding') {
    return res.status(401).json({ message: 'Session expired. Please sign in again.' });
  }

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: 'Validation failed', errors: errors.array() });
  }

  const { company_code, phone } = req.body;

  try {
    // Validate company code
    const companyResult = await validateCompanyCode(company_code);
    if (!companyResult.valid) {
      return res.status(400).json({ message: 'Invalid company code' });
    }

    const companyId = companyResult.company.id;

    // Check company subscription status
    const companyCheck = await pool.query(
      'SELECT status, subscription_status FROM companies WHERE id = $1',
      [companyId]
    );
    const company = companyCheck.rows[0];
    if (company) {
      if (company.status === 'suspended') {
        return res.status(403).json({ message: 'Account Suspended/Disabled' });
      }
      if (company.subscription_status === 'expired' || company.subscription_status === 'cancelled') {
        return res.status(403).json({ message: 'Company subscription inactive' });
      }
    }

    // Update customer only if not already linked to a company
    const updateResult = await pool.query(
      `UPDATE customers SET company_id = $1, phone = $2 WHERE id = $3 AND company_id IS NULL RETURNING *`,
      [companyId, phone || null, payload.id]
    );

    if (updateResult.rows.length === 0) {
      return res.status(409).json({ message: 'Customer account not found or already onboarded to a company.' });
    }

    const customer = updateResult.rows[0];

    // Issue full JWT cookies
    await issueTokens(res, req, customer);
    res.clearCookie('customer_onboarding_token', { path: '/', sameSite: 'none', secure: true });

    auditLog(req, customer.id, 'customer_onboarding_complete', { company_id: companyId }, companyId);

    return res.json({ ok: true });
  } catch (err) {
    console.error('onboarding error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// â”€â”€â”€ GET /validate-company â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.get('/validate-company', async (req, res) => {
  const { code } = req.query;

  if (!code) {
    return res.json({ valid: false });
  }

  try {
    const result = await pool.query(
      'SELECT company_name FROM companies WHERE company_id = $1',
      [code]
    );

    if (result.rows.length === 0) {
      return res.json({ valid: false });
    }

    return res.json({ valid: true, company_name: result.rows[0].company_name });
  } catch (err) {
    console.error('validate-company error:', err.message);
    return res.status(500).json({ valid: false });
  }
});

// â”€â”€â”€ Password Recovery Helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function computeCustomerHmac(data, secretSalt = process.env.JWT_SECRET) {
  if (!secretSalt || String(secretSalt).trim().length < 32) {
    const error = new Error('Password reset security configuration is unavailable.');
    error.code = 'SECURITY_CONFIGURATION_ERROR';
    throw error;
  }
  return crypto.createHmac('sha256', secretSalt).update(String(data)).digest('hex');
}

const CUSTOMER_GENERIC_RESPONSE = "If an account exists for this email, we've sent verification instructions.";

// â”€â”€â”€ POST /forgot-password â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Anti-enumeration forgot password scoped strictly to customer accounts
router.post('/forgot-password', async (req, res) => {
  const { email } = req.body;
  const normalizedEmail = String(email || '').toLowerCase().trim();

  if (!normalizedEmail || !normalizedEmail.includes('@')) {
    return res.status(200).json({ ok: true, message: CUSTOMER_GENERIC_RESPONSE });
  }

  // Rate Limiting
  const rateLimitKey = `customer_forgot_pw_limit:${normalizedEmail}`;
  if (redisClient && redisClient.status === 'ready') {
    try {
      const count = await redisClient.incr(rateLimitKey);
      if (count === 1) await redisClient.expire(rateLimitKey, 900);
      if (count > 5) {
        return res.status(429).json({ message: 'Too many password reset requests. Please try again later.' });
      }
    } catch (_) {}
  }

  try {
    const custRes = await pool.query(
      'SELECT id, name, email FROM customers WHERE LOWER(email) = $1 AND is_deleted = FALSE',
      [normalizedEmail]
    );

    if (custRes.rows.length > 0) {
      const customer = custRes.rows[0];
      const otp = crypto.randomInt(100000, 999999).toString();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 min

      await pool.query("DELETE FROM email_otps WHERE LOWER(email) = $1 AND account_type = 'customer'", [normalizedEmail]);

      const otpHash = computeCustomerHmac(otp + normalizedEmail);
      await pool.query(
        "INSERT INTO email_otps (email, otp_code, account_type, expires_at) VALUES ($1, $2, 'customer', $3)",
        [normalizedEmail, otpHash, expiresAt]
      );

      if (process.env.RESEND_API_KEY) {
        const resendClient = new Resend(process.env.RESEND_API_KEY);
        await resendClient.emails.send({
          from: process.env.RESEND_FROM_EMAIL || 'SmartERP Customer Portal <noreply@prozync.in>',
          to: normalizedEmail,
          subject: `SmartERP Customer Portal Password Reset Code: ${otp}`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px; background: #f8fafc; border-radius: 12px; border: 1px solid #e2e8f0;">
              <div style="text-align: center; margin-bottom: 24px;">
                <div style="background: #2563EB; display: inline-block; padding: 10px 22px; border-radius: 8px;">
                  <span style="color: white; font-size: 20px; font-weight: 800; letter-spacing: 0.5px;">SmartERP Customer Portal</span>
                </div>
              </div>
              <h2 style="color: #0f172a; text-align: center; margin-bottom: 8px; font-size: 22px; font-weight: 700;">Password Reset Request</h2>
              <p style="color: #475569; text-align: center; margin-bottom: 28px; font-size: 14px; line-height: 1.5;">We received a request to reset your customer account password. Use the verification code below to set a new password.</p>
              <div style="background: #ffffff; border: 2px solid #cbd5e1; border-radius: 12px; padding: 20px; text-align: center; margin-bottom: 24px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
                <div style="font-size: 38px; font-weight: 800; letter-spacing: 8px; color: #2563EB; font-family: 'Courier New', Courier, monospace;">${otp}</div>
              </div>
              <p style="color: #64748b; text-align: center; font-size: 13px; margin-bottom: 8px;">This code expires in <strong>10 minutes</strong>. Single-use only.</p>
              <p style="color: #ef4444; text-align: center; font-size: 12px; margin-top: 12px; font-weight: 600;">Security Warning: Never share this code with anyone.</p>
              <p style="color: #94a3b8; text-align: center; font-size: 12px; margin-top: 20px; border-top: 1px solid #e2e8f0; padding-top: 16px;">If you didn't request a password reset, you can safely ignore this email.</p>
            </div>
          `,
        }).catch(err => console.error('Resend customer reset email failed:', err.message));
      }

      auditLog(req, customer.id, 'customer_password_reset_requested', { email: normalizedEmail });
    }

    return res.status(200).json({ ok: true, message: CUSTOMER_GENERIC_RESPONSE });
  } catch (err) {
    console.error('Customer forgot-password error:', err.message);
    return res.status(200).json({ ok: true, message: CUSTOMER_GENERIC_RESPONSE });
  }
});

// â”€â”€â”€ POST /verify-reset-otp â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Verify Customer OTP and Issue Single-Use Reset Token
router.post('/verify-reset-otp', async (req, res) => {
  const { email, otp } = req.body;
  const normalizedEmail = String(email || '').toLowerCase().trim();
  const plainOtp = String(otp || '').trim();

  if (!normalizedEmail || !plainOtp) {
    return res.status(400).json({ message: 'Email and verification code are required.' });
  }

  const attemptKey = `cust_pw_reset_attempts:${normalizedEmail}`;
  if (redisClient && redisClient.status === 'ready') {
    try {
      const attempts = await redisClient.incr(attemptKey);
      if (attempts === 1) await redisClient.expire(attemptKey, 900);
      if (attempts > 5) {
        return res.status(429).json({ message: 'Too many verification attempts. Please request a new code.' });
      }
    } catch (_) {}
  }

  try {
    const submittedHmac = computeCustomerHmac(plainOtp + normalizedEmail);
    const fallbackSha = crypto.createHash('sha256').update(plainOtp + normalizedEmail).digest('hex');

    const otpRes = await pool.query(
      `SELECT id, otp_code, attempts, expires_at 
       FROM email_otps 
       WHERE LOWER(email) = $1 
         AND account_type = 'customer' 
         AND used = FALSE 
         AND expires_at > NOW() 
       ORDER BY created_at DESC LIMIT 1`,
      [normalizedEmail]
    );

    if (otpRes.rows.length === 0) {
      return res.status(400).json({ message: 'Invalid or expired verification code. Please request a new code.' });
    }

    const record = otpRes.rows[0];
    const currentAttempts = (record.attempts || 0) + 1;

    let isMatch = false;
    try {
      const expectedBuffer = Buffer.from(record.otp_code);
      const hmacBuffer = Buffer.from(submittedHmac);
      const shaBuffer = Buffer.from(fallbackSha);
      if (expectedBuffer.length === hmacBuffer.length && crypto.timingSafeEqual(expectedBuffer, hmacBuffer)) {
        isMatch = true;
      } else if (expectedBuffer.length === shaBuffer.length && crypto.timingSafeEqual(expectedBuffer, shaBuffer)) {
        isMatch = true;
      }
    } catch (_) {
      isMatch = false;
    }

    if (!isMatch) {
      await pool.query('UPDATE email_otps SET attempts = $1 WHERE id = $2', [currentAttempts, record.id]);
      if (currentAttempts >= 5) {
        await pool.query('UPDATE email_otps SET used = TRUE WHERE id = $1', [record.id]);
      }
      return res.status(400).json({ message: 'Invalid verification code. Please check and try again.' });
    }

    await pool.query('UPDATE email_otps SET used = TRUE WHERE id = $1', [record.id]);

    const custRes = await pool.query(
      'SELECT id, email FROM customers WHERE LOWER(email) = $1 AND is_deleted = FALSE',
      [normalizedEmail]
    );

    if (custRes.rows.length === 0) {
      return res.status(400).json({ message: 'Invalid reset session. Please try again.' });
    }

    const customer = custRes.rows[0];

    const rawResetToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = computeCustomerHmac(rawResetToken);
    const tokenExpiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await pool.query(
      `INSERT INTO password_reset_tokens 
       (account_type, user_id, email, token_hash, expires_at, ip_address, user_agent)
       VALUES ('customer', $1, $2, $3, $4, $5, $6)`,
      [customer.id, normalizedEmail, tokenHash, tokenExpiresAt, req.ip || null, req.headers['user-agent'] || null]
    );

    res.cookie('customer_reset_session_token', rawResetToken, {
      ...cookieOpts,
      maxAge: 15 * 60 * 1000,
    });

    if (redisClient && redisClient.status === 'ready') {
      await redisClient.del(attemptKey).catch(() => {});
    }

    return res.json({
      ok: true,
      verified: true,
      reset_token: rawResetToken,
      message: 'Verification successful. You can now set your new password.'
    });
  } catch (err) {
    console.error('Customer verify-reset-otp error:', err.message);
    return res.status(500).json({ message: 'Verification failed. Please try again.' });
  }
});

// â”€â”€â”€ POST /reset-password â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Reset Customer Password with Token Verification and Session Revocation
router.post('/reset-password', async (req, res) => {
  const { email, reset_token, new_password } = req.body;
  const rawToken = reset_token || req.cookies?.customer_reset_session_token;
  const normalizedEmail = String(email || '').toLowerCase().trim();
  const rawPassword = String(new_password || '');

  if (!rawToken) {
    return res.status(400).json({ message: 'Reset authorization token is missing or expired. Please verify your email again.' });
  }

  // Password Policy
  if (rawPassword.length < 8) {
    return res.status(400).json({ message: 'Password must be at least 8 characters long.' });
  }
  if (!/[A-Z]/.test(rawPassword)) {
    return res.status(400).json({ message: 'Password must contain at least one uppercase letter.' });
  }
  if (!/[a-z]/.test(rawPassword)) {
    return res.status(400).json({ message: 'Password must contain at least one lowercase letter.' });
  }
  if (!/[0-9]/.test(rawPassword)) {
    return res.status(400).json({ message: 'Password must contain at least one number.' });
  }
  if (!/[^A-Za-z0-9]/.test(rawPassword)) {
    return res.status(400).json({ message: 'Password must contain at least one special character.' });
  }

  try {
    const tokenHash = computeCustomerHmac(rawToken);

    let tokenQuery = `
      SELECT id, user_id, email, expires_at, used 
      FROM password_reset_tokens 
      WHERE token_hash = $1 
        AND account_type = 'customer' 
        AND used = FALSE 
        AND expires_at > NOW()
    `;
    const params = [tokenHash];

    if (normalizedEmail) {
      tokenQuery += ' AND LOWER(email) = $2';
      params.push(normalizedEmail);
    }
    tokenQuery += ' ORDER BY created_at DESC LIMIT 1';

    const tokenRes = await pool.query(tokenQuery, params);

    if (tokenRes.rows.length === 0) {
      return res.status(400).json({ message: 'Invalid or already-used reset authorization token. Please request a new verification code.' });
    }

    const tokenRecord = tokenRes.rows[0];
    const customerId = tokenRecord.user_id;

    // 1. Mark token used
    await pool.query('UPDATE password_reset_tokens SET used = TRUE WHERE id = $1', [tokenRecord.id]);

    // 2. Hash new password
    const newHash = await bcrypt.hash(rawPassword, 10);

    // 3. Update customer password
    await pool.query(
      'UPDATE customers SET password_hash = $1 WHERE id = $2',
      [newHash, customerId]
    );

    // 4. Invalidate all active customer refresh tokens
    await pool.query('DELETE FROM customer_refresh_tokens WHERE customer_id = $1', [customerId]).catch(() => {});

    // 5. Clear reset cookie
    res.clearCookie('customer_reset_session_token', { path: '/' });

    auditLog(req, customerId, 'customer_password_reset_success', { email: tokenRecord.email });

    console.log(`Customer password successfully reset and sessions revoked for customer ID: ${customerId}`);

    return res.json({
      ok: true,
      success: true,
      message: 'Password reset successful! You can now sign in with your new password.'
    });
  } catch (err) {
    console.error('Customer reset-password error:', err.message);
    return res.status(500).json({ message: 'Failed to reset password. Please try again.' });
  }
});

router._customerLogoutHandler = customerLogoutHandler;
module.exports = router;
