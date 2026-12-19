'use strict';

const crypto = require('crypto');

const DEFAULT_TTL_SECONDS = Math.max(
  300,
  Number.parseInt(process.env.INVOICE_DOWNLOAD_TOKEN_TTL_SEC || String(7 * 24 * 60 * 60), 10) || 7 * 24 * 60 * 60
);
const KEY_PREFIX = 'invoice_dl:';
const INDEX_PREFIX = 'invoice_dl_idx:';

function hashDownloadToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function indexKeyForInvoice(companyId, invoiceId) {
  return `${INDEX_PREFIX}${String(companyId)}:${String(invoiceId)}`;
}

function isOpaqueTokenFormat(rawToken) {
  return typeof rawToken === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(rawToken);
}

/**
 * Create a cryptographically random opaque download credential bound to one
 * invoice and tenant. Only its SHA-256 hash is persisted in Redis.
 */
async function createInvoiceDownloadToken({
  redisClient,
  invoiceId,
  companyId,
  purpose = 'invoice_pdf',
  ttlSeconds = DEFAULT_TTL_SECONDS,
}) {
  if (!invoiceId || companyId == null || companyId === '') {
    throw new Error('invoiceId and companyId are required');
  }
  if (!redisClient || redisClient.status !== 'ready') {
    const err = new Error('Secure invoice link service is temporarily unavailable');
    err.code = 'DOWNLOAD_TOKEN_STORE_UNAVAILABLE';
    throw err;
  }

  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashDownloadToken(rawToken);
  const record = JSON.stringify({
    invoiceId: String(invoiceId),
    companyId: String(companyId),
    purpose: String(purpose),
    createdAt: Date.now(),
  });

  const effectiveTtl = Math.max(60, Math.floor(ttlSeconds));
  await redisClient.set(`${KEY_PREFIX}${tokenHash}`, record, 'EX', effectiveTtl);
  // Track active token hashes per invoice so reissue/cancellation can revoke them all.
  const idxKey = indexKeyForInvoice(companyId, invoiceId);
  if (typeof redisClient.sadd === 'function' && typeof redisClient.expire === 'function') {
    await redisClient.sadd(idxKey, tokenHash);
    await redisClient.expire(idxKey, effectiveTtl);
  }
  return rawToken;
}

/**
 * Look up an opaque download credential by its SHA-256 hash without logging it.
 */
async function resolveInvoiceDownloadToken({ redisClient, rawToken }) {
  if (!isOpaqueTokenFormat(rawToken)) return null;
  if (!redisClient || redisClient.status !== 'ready') return null;

  try {
    const tokenHash = hashDownloadToken(rawToken);
    const stored = await redisClient.get(`${KEY_PREFIX}${tokenHash}`);
    if (!stored) return null;
    const parsed = JSON.parse(stored);
    if (!parsed || !parsed.invoiceId || !parsed.companyId || parsed.purpose !== 'invoice_pdf') {
      return null;
    }
    return {
      invoiceId: String(parsed.invoiceId),
      companyId: String(parsed.companyId),
      purpose: String(parsed.purpose),
      tokenHash,
    };
  } catch {
    return null;
  }
}

/**
 * Verify that an opaque download credential matches the target invoice & tenant.
 */
async function verifyInvoiceDownloadToken({ redisClient, rawToken, invoice }) {
  if (!invoice || !invoice.id || invoice.company_id == null) return false;
  const resolved = await resolveInvoiceDownloadToken({ redisClient, rawToken });
  if (!resolved) return false;
  return (
    resolved.invoiceId === String(invoice.id) &&
    resolved.companyId === String(invoice.company_id)
  );
}

/**
 * Revoke an opaque download credential immediately.
 */
async function revokeInvoiceDownloadToken({ redisClient, rawToken }) {
  if (!isOpaqueTokenFormat(rawToken)) return false;
  if (!redisClient || redisClient.status !== 'ready') return false;
  try {
    const tokenHash = hashDownloadToken(rawToken);
    const deleted = await redisClient.del(`${KEY_PREFIX}${tokenHash}`);
    return deleted > 0;
  } catch {
    return false;
  }
}

/**
 * Revoke all active opaque download credentials for a given invoice and tenant
 * (e.g., on reissue, cancellation, or deletion).
 */
async function revokeAllInvoiceDownloadTokens({ redisClient, companyId, invoiceId }) {
  if (companyId == null || companyId === '' || !invoiceId) return 0;
  if (!redisClient || redisClient.status !== 'ready') return 0;
  if (typeof redisClient.smembers !== 'function') return 0;

  try {
    const idxKey = indexKeyForInvoice(companyId, invoiceId);
    const hashes = await redisClient.smembers(idxKey);
    let revoked = 0;
    if (Array.isArray(hashes) && hashes.length > 0) {
      const ops = hashes.map((h) => redisClient.del(`${KEY_PREFIX}${h}`));
      const results = await Promise.all(ops);
      revoked = results.reduce((sum, n) => sum + (Number(n) > 0 ? 1 : 0), 0);
    }
    await redisClient.del(idxKey);
    return revoked;
  } catch {
    return 0;
  }
}

module.exports = {
  createInvoiceDownloadToken,
  resolveInvoiceDownloadToken,
  verifyInvoiceDownloadToken,
  revokeInvoiceDownloadToken,
  revokeAllInvoiceDownloadTokens,
  hashDownloadToken,
  isOpaqueTokenFormat,
  DEFAULT_TTL_SECONDS,
};
