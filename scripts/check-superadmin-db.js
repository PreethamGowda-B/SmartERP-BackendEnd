'use strict';

require('dotenv').config();
const { pool } = require('../db');

/**
 * Diagnostic script to inspect Super Admin account metadata without ever
 * printing or hardcoding passwords/hashes.
 */
async function main() {
  try {
    const result = await pool.query(
      "SELECT id, email, role, name, is_active, (password_hash IS NOT NULL) AS has_password FROM users WHERE role = 'super_admin' ORDER BY email ASC"
    );
    console.log('Super Admin Records:', JSON.stringify(result.rows, null, 2));
    console.log('SUPER_ADMIN_EMAIL configured:', Boolean(process.env.SUPER_ADMIN_EMAIL));
    console.log('SUPER_ADMIN_PASSWORD configured:', Boolean(process.env.SUPER_ADMIN_PASSWORD));
  } catch (err) {
    console.error('Error:', err.message);
  } finally {
    await pool.end();
  }
}

main();
