/**
 * routes/customer/index.js
 *
 * Root router for all /api/customer/* routes.
 * Mounts sub-routers and applies authenticateCustomer to protected routes.
 */

const express = require('express');
const router = express.Router();
const { authenticateCustomer } = require('../../middleware/customerAuthMiddleware');

// ── Public auth routes (no JWT required — handles its own auth internally) ────
router.use('/auth', require('./auth'));

// ── SSE route — authenticateCustomer is applied inside sse.js
// (SSE uses ?token= query param which requires auth inside the handler)
// MUST BE MOUNTED BEFORE '/jobs' to avoid authenticateCustomer interception
router.use('/', require('./sse'));

// ── Protected routes — require valid customer JWT ─────────────────────────────
router.use('/jobs', authenticateCustomer, require('./jobs'), require('../proofOfWork').customerRouter);
router.use('/manufacturing-requests', authenticateCustomer, require('./manufacturingRequests'));
router.use('/jobs/:id/messages', authenticateCustomer, require('./chat'));
router.use('/jobs/:id/review', authenticateCustomer, require('./reviews'));
router.use('/profile', authenticateCustomer, require('./profile'));
router.use('/recurring', authenticateCustomer, require('./recurring'));
router.use('/notifications', authenticateCustomer, require('./notifications'));
router.use('/machines', authenticateCustomer, require('./machines'));
router.use('/documents', authenticateCustomer, require('./documents'));


// ── Validate company — public convenience endpoint (also on auth router) ──────
// Mounted here so /api/customer/validate-company works without /auth prefix
router.get('/validate-company', async (req, res) => {
  const { pool } = require('../../db');
  const { storage } = require('../../middleware/als');
  const { code } = req.query;

  if (!code) {
    return res.json({ valid: false });
  }

  try {
    const result = await storage.run({ isWebRequest: true, bypassRls: true }, () =>
      pool.query(
        'SELECT company_name FROM companies WHERE company_id = $1',
        [String(code).trim()]
      )
    );

    if (result.rows.length === 0) {
      return res.json({ valid: false });
    }

    return res.json({ valid: true, companyName: result.rows[0].company_name });
  } catch (err) {
    console.error('validate-company error:', err.message);
    return res.json({ valid: false });
  }
});

module.exports = router;
