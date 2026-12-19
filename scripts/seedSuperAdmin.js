/**
 * scripts/seedSuperAdmin.js
 *
 * Safe provisioning for platform Super Admin accounts.
 * Runs during controlled database maintenance only.
 *
 * Security invariants:
 *  - NEVER uses hardcoded default/fallback passwords.
 *  - Fails safely (skips provisioning) when SUPER_ADMIN_PASSWORD is missing or weak.
 *  - NEVER silently resets an existing Super Admin's password.
 *  - Only creates missing accounts or ensures role='super_admin' when explicitly configured.
 */

const { pool } = require('../db');
const bcrypt = require('bcrypt');
require('dotenv').config();

function isStrongPassword(password) {
  return (
    typeof password === 'string' &&
    password.length >= 12 &&
    /[A-Z]/.test(password) &&
    /[a-z]/.test(password) &&
    /[0-9]/.test(password) &&
    /[^A-Za-z0-9]/.test(password)
  );
}

function getConfiguredSuperAdminPassword() {
  const configured = process.env.SUPER_ADMIN_PASSWORD;
  if (!isStrongPassword(configured)) {
    return null;
  }
  return configured;
}

async function seedSuperAdmin() {
  const rawPassword = getConfiguredSuperAdminPassword();
  if (!rawPassword) {
    console.warn(
      '⚠️ Super Admin seeding skipped: SUPER_ADMIN_PASSWORD is missing or does not meet complexity requirements (>=12 chars, upper, lower, number, special).'
    );
    return { skipped: true, reason: 'missing_or_weak_password' };
  }

  const configuredEmails = [
    process.env.SUPER_ADMIN_EMAIL,
    ...(process.env.SUPER_ADMIN_SEED_EMAILS || '').split(','),
  ]
    .map((e) => String(e || '').toLowerCase().trim())
    .filter((e) => e && e.includes('@'));

  const uniqueEmails = [...new Set(configuredEmails)];
  if (uniqueEmails.length === 0) {
    console.warn('⚠️ Super Admin seeding skipped: SUPER_ADMIN_EMAIL is not configured.');
    return { skipped: true, reason: 'missing_email' };
  }

  try {
    let created = 0;
    let verified = 0;

    for (const email of uniqueEmails) {
      const existing = await pool.query(
        'SELECT id, role, is_active, (password_hash IS NOT NULL) AS has_password FROM users WHERE LOWER(email) = $1',
        [email]
      );

      if (existing.rows.length > 0) {
        // Never overwrite an existing Super Admin's password automatically.
        verified += 1;
        const user = existing.rows[0];
        console.log(
          `🛡️ Super Admin account (${email}) already exists (role=${user.role}, active=${user.is_active}, hasPassword=${user.has_password}); password left unchanged.`
        );
      } else {
        const hash = await bcrypt.hash(rawPassword, 12);
        await pool.query(
          "INSERT INTO users (email, password_hash, role, name, is_active, password_set) VALUES ($1, $2, 'super_admin', $3, TRUE, TRUE)",
          [email, hash, 'Platform Administrator']
        );
        created += 1;
        console.log(`🛡️ Created platform Super Admin account (${email})`);
      }
    }

    return { skipped: false, created, verified };
  } catch (err) {
    console.warn('⚠️ Super Admin seeding skipped:', err.message);
    return { skipped: true, reason: 'db_error' };
  }
}

module.exports = { seedSuperAdmin, isStrongPassword, getConfiguredSuperAdminPassword };
