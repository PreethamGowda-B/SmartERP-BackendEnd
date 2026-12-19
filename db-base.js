const dns = require('dns');
if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder('ipv4first');
}

const { Pool } = require('pg');
require('dotenv').config();
const { cleanConnectionString } = require('./utils/databaseUrl');

const DEFAULT_DB_POOL_MAX = 2;

function resolvePoolMax(value = process.env.DB_POOL_MAX) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_DB_POOL_MAX;
}

const fs = require('fs');
const path = require('path');

function loadSslCa(env = process.env) {
  const inlineCa = typeof env.DB_SSL_CA === 'string' ? env.DB_SSL_CA.trim() : '';
  const caPath = typeof env.DB_SSL_CA_PATH === 'string' ? env.DB_SSL_CA_PATH.trim() : '';

  if (inlineCa) {
    // Support escaped \n sequences commonly used in PaaS env vars (e.g. Render)
    const normalized = inlineCa.replace(/\\n/g, '\n');
    if (!normalized.includes('-----BEGIN CERTIFICATE-----')) {
      throw new Error('Invalid DB_SSL_CA configuration: value must be a PEM-encoded certificate.');
    }
    return normalized;
  }

  if (caPath) {
    const resolvedPath = path.resolve(caPath);
    let content;
    try {
      content = fs.readFileSync(resolvedPath, 'utf8').trim();
    } catch {
      throw new Error('Invalid DB_SSL_CA_PATH configuration: certificate file could not be read.');
    }
    if (!content.includes('-----BEGIN CERTIFICATE-----')) {
      throw new Error('Invalid DB_SSL_CA_PATH configuration: file must contain a PEM-encoded certificate.');
    }
    return content;
  }

  return null;
}

// SSL configuration driven by explicit env vars rather than URL string matching.
// Enforces TLS certificate verification by default for cloud providers.
// Supply the provider's official Root CA via DB_SSL_CA or DB_SSL_CA_PATH.
// Use DB_SSL=no-verify ONLY if an isolated non-production environment requires it.
function resolveSsl(env = process.env) {
  if (env.DATABASE_URL?.includes('sslmode=disable')) return false;
  const flag = (env.DB_SSL || '').toLowerCase();
  const ca = loadSslCa(env);

  if (flag === 'no-verify') return { rejectUnauthorized: false };
  if (flag === 'true' || ca) {
    return ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
  }
  // Default to verified SSL for Supabase/Neon/cloud database providers
  if (env.DATABASE_URL?.includes('supabase') || env.DATABASE_URL?.includes('neon')) {
    return { rejectUnauthorized: true };
  }
  return false;
}

const pool = new Pool({
  connectionString: cleanConnectionString(process.env.DATABASE_URL),
  ssl: resolveSsl(),
  // pg Pool is process-local. With two web workers per Render instance, a
  // default of two keeps the app to four sessions per instance and leaves
  // more room under the shared Supabase session-pool limit. Override only
  // after sizing every process and service instance using the same database.
  max: resolvePoolMax(),
  idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT_MS || '60000', 10),
  connectionTimeoutMillis: parseInt(process.env.DB_CONNECTION_TIMEOUT_MS || '10000', 10), // connection queue timeout under load
  statement_timeout: 15000,       // 15s query safety limit
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle PostgreSQL client', err.message);
});

module.exports = { pool, cleanConnectionString, resolvePoolMax, DEFAULT_DB_POOL_MAX, resolveSsl, loadSslCa };
