const { pool } = require('../db');
const { storage } = require('../middleware/als');

async function logActivity(userId, type, req = null) {
  if (!pool || !pool.query) {
    console.warn("logActivity: DB not ready");
    return;
  }

  try {
    // Extract safe fields from request (if available)
    const ip = req?.headers?.['x-forwarded-for'] || req?.socket?.remoteAddress || null;
    const userAgent = req?.headers?.['user-agent'] || null;
    const companyId = req?.user?.companyId || req?.user?.company_id || storage.getStore()?.companyId || null;

    const details = {
      ip_address: ip,
      user_agent: userAgent,
      timestamp: new Date().toISOString()
    };

    await pool.query(
      `INSERT INTO activities (user_id, company_id, activity_type, action, details, created_at)
       VALUES ($1, $2, $3, $3, $4, NOW())`,
      [userId, companyId, type, JSON.stringify(details)]
    );
  } catch (err) {
    console.error("logActivity error:", err.message);
  }
}

module.exports = logActivity;
