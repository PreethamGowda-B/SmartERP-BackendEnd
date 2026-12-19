/**
 * routes/customer/profile.js
 *
 * Customer Portal profile routes — all protected by authenticateCustomer.
 *
 *   GET /  — get own profile
 *   PUT /  — update name and/or phone (email is immutable)
 */

const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const { pool } = require('../../db');

// ─── GET / — get own profile ──────────────────────────────────────────────────
router.get('/', async (req, res) => {
  const customerId = req.customer.id;

  try {
    const result = await pool.query(
      `SELECT
         id, name, email, phone, company_id,
         auth_provider, is_verified, created_at,
         NULLIF(to_jsonb(customers)->>'avatar_url', '') AS avatar_url
       FROM customers
       WHERE id = $1`,
      [customerId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    // password_hash is never returned
    return res.json(result.rows[0]);
  } catch (err) {
    console.error('customer profile GET error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// ─── PUT / — update name and/or phone ────────────────────────────────────────
router.put('/', [
  body('name').optional({ checkFalsy: true }).trim().notEmpty().withMessage('Name cannot be empty'),
  body('phone').optional({ checkFalsy: true }).trim(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: 'Validation failed', errors: errors.array() });
  }

  const customerId = req.customer.id;

  // Strip email from body — email changes are not permitted
  const { name, phone } = req.body;

  // Build parameterized UPDATE dynamically
  const setClauses = [];
  const values = [];
  let idx = 1;

  if (name !== undefined) {
    setClauses.push('name = $' + idx);
    values.push(name);
    idx++;
  }
  if (phone !== undefined) {
    setClauses.push('phone = $' + idx);
    values.push(phone);
    idx++;
  }

  if (setClauses.length === 0) {
    return res.status(400).json({ message: 'No fields to update' });
  }

  // customer id is the last parameter
  values.push(customerId);
  const whereClause = '$' + idx;

  try {
    const result = await pool.query(
      'UPDATE customers SET ' + setClauses.join(', ') +
      ' WHERE id = ' + whereClause +
      ' RETURNING id, name, email, phone, company_id, auth_provider, is_verified, created_at',
      values
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    return res.json(result.rows[0]);
  } catch (err) {
    console.error('customer profile PUT error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /deletion/request ──────────────────────────────────────────────────
// Step 1: Customer Deletion Challenge Request
const AccountDeletionService = require('../../services/accountDeletionService');

router.post('/deletion/request', async (req, res) => {
  try {
    const customerId = req.customer?.id || req.customer?.userId;
    const companyId = req.customer?.companyId || req.customer?.company_id;
    if (!customerId) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Missing customer session' });
    }
    const { password, is_oauth } = req.body;

    const result = await AccountDeletionService.requestCustomerDeletion({
      customerId,
      companyId,
      password,
      isOAuth: is_oauth || false,
      ipAddress: req.ip || req.headers['x-forwarded-for'],
      userAgent: req.headers['user-agent']
    });

    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    console.error('❌ Error requesting customer deletion:', err.message);
    res.status(500).json({ success: false, message: 'Server error requesting account deletion' });
  }
});

// ─── POST /deletion/confirm ──────────────────────────────────────────────────
// Step 2: Confirm Customer Deletion
router.post('/deletion/confirm', async (req, res) => {
  try {
    const customerId = req.customer?.id || req.customer?.userId;
    const companyId = req.customer?.companyId || req.customer?.company_id;
    if (!customerId) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Missing customer session' });
    }
    const { challenge_token, confirmation_phrase, reason } = req.body;

    const result = await AccountDeletionService.confirmCustomerDeletion({
      customerId,
      companyId,
      challengeToken: challenge_token,
      confirmationPhrase: confirmation_phrase,
      ipAddress: req.ip || req.headers['x-forwarded-for'],
      userAgent: req.headers['user-agent'],
      reason
    });

    // Clear customer cookies
    res.clearCookie('customer_access_token', { path: '/' });
    res.clearCookie('customer_refresh_token', { path: '/' });

    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    console.error('❌ Error executing customer deletion:', err.message);
    res.status(500).json({ success: false, message: 'Server error executing account deletion' });
  }
});

// ─── POST /avatar — Customer profile photo upload (self-only) ────────────────
const multer = require('multer');
const crypto = require('crypto');
const { cloudinary, hasCloudinaryConfig, deleteCloudinaryAsset } = require('../../config/cloudinary');
const { requireValidFileSignature } = require('../../utils/fileValidation');

const AVATAR_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AVATAR_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'];
    if (allowed.includes(String(file.mimetype || '').toLowerCase())) {
      return cb(null, true);
    }
    return cb(new Error('Only JPG, PNG, and WebP profile images are allowed.'));
  },
});

router.post(
  '/avatar',
  (req, res, next) => {
    avatarUpload.single('avatar')(req, res, (err) => {
      if (err) {
        return res.status(400).json({ message: err.message || 'Invalid profile image upload.' });
      }
      next();
    });
  },
  requireValidFileSignature({
    allowedMimes: ['image/jpeg', 'image/png', 'image/webp'],
    fieldName: 'avatar',
    required: true,
  }),
  async (req, res) => {
    const customerId = req.customer.id;
    const companyId = req.customer.companyId || req.customer.company_id || 'customers';
    if (!hasCloudinaryConfig) {
      return res.status(503).json({ message: 'Image storage is not configured.' });
    }
    try {
      const oldRes = await pool.query(
        "SELECT NULLIF(to_jsonb(c)->>'avatar_url', '') AS avatar_url FROM customers c WHERE c.id = $1 LIMIT 1",
        [customerId]
      );
      const oldUrl = oldRes.rows[0]?.avatar_url || null;

      const uploadResult = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: `smarterp/avatars/customers/${companyId}`,
            resource_type: 'image',
            public_id: `cust_avatar_${customerId}_${crypto.randomUUID()}`,
            transformation: [{ width: 400, height: 400, crop: 'fill', gravity: 'face', quality: 'auto' }],
          },
          (error, result) => {
            if (error) reject(error);
            else resolve(result);
          }
        );
        stream.end(req.file.buffer);
      });

      const avatarUrl = uploadResult.secure_url;
      await pool.query(
        'UPDATE customers SET avatar_url = $1 WHERE id = $2',
        [avatarUrl, customerId]
      );

      if (oldUrl) {
        await deleteCloudinaryAsset(oldUrl).catch(() => {});
      }

      return res.json({ success: true, avatar_url: avatarUrl });
    } catch (err) {
      if (err && err.code === '42703') {
        return res.status(503).json({ message: 'Profile photo storage migration (061_user_avatar_url.sql) is pending.' });
      }
      console.error('POST /customer/profile/avatar error:', err.message);
      return res.status(500).json({ message: 'Failed to upload profile photo.' });
    }
  }
);

// ─── DELETE /avatar — Remove own customer profile photo ───────────────────────
router.delete('/avatar', async (req, res) => {
  const customerId = req.customer.id;
  try {
    const oldRes = await pool.query(
      "SELECT NULLIF(to_jsonb(c)->>'avatar_url', '') AS avatar_url FROM customers c WHERE c.id = $1 LIMIT 1",
      [customerId]
    );
    const oldUrl = oldRes.rows[0]?.avatar_url || null;

    await pool.query('UPDATE customers SET avatar_url = NULL WHERE id = $1', [customerId]);

    if (oldUrl) {
      await deleteCloudinaryAsset(oldUrl).catch(() => {});
    }
    return res.json({ success: true, avatar_url: null });
  } catch (err) {
    if (err && err.code === '42703') {
      return res.status(503).json({ message: 'Profile photo storage migration (061_user_avatar_url.sql) is pending.' });
    }
    console.error('DELETE /customer/profile/avatar error:', err.message);
    return res.status(500).json({ message: 'Failed to remove profile photo.' });
  }
});

module.exports = router;
