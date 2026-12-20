'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyAccessAccountState } = require('../middleware/authAccountState');

const authRouteSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'auth.js'), 'utf8');

test('routes/auth.js never dynamically generates JWT secrets and checks production env vars', () => {
  assert.doesNotMatch(authRouteSrc, /ACCESS_SECRET\s*=\s*.*randomBytes/);
  assert.doesNotMatch(authRouteSrc, /REFRESH_SECRET\s*=\s*.*randomBytes/);
  assert.match(authRouteSrc, /JWT_SECRET and JWT_REFRESH_SECRET must be set as persistent environment variables in production/);
});

test('login preserves existing multi-device sessions instead of revoking all active tokens', () => {
  assert.doesNotMatch(
    authRouteSrc,
    /WITH revoked AS \(\s*UPDATE refresh_tokens\s*SET revoked = TRUE, revoked_at = NOW\(\)\s*WHERE user_id = \$1::uuid AND revoked = FALSE/
  );
  assert.match(authRouteSrc, /Persist new multi-device session family in PostgreSQL/);
});

test('concurrency grace window never echoes back the old revoked refresh token', () => {
  const start = authRouteSrc.indexOf('if (concurrency.isGracePeriod && concurrency.activeTokenRow)');
  assert.ok(start > -1, 'expected concurrency grace block');
  const graceBlock = authRouteSrc.slice(start, start + 1800);
  assert.match(graceBlock, /graceWindow:\s*true/);
  assert.doesNotMatch(graceBlock, /refreshToken:\s*token\b/);
});

test('single-device logout revokes only its session family, not global token_revoked:<userId>', () => {
  const logoutStart = authRouteSrc.indexOf('router.post("/logout"');
  const logoutSection = authRouteSrc.slice(logoutStart, authRouteSrc.indexOf('res.clearCookie', logoutStart));
  assert.doesNotMatch(logoutSection, /redisClient\.set\(`token_revoked:/);
  assert.match(logoutSection, /redisClient\.set\(`revoked_sid:\$\{family\}`/);
});

test('GET /sessions deduplicates rotated tokens by token_family and DELETE revokes full family', () => {
  assert.match(authRouteSrc, /SELECT DISTINCT ON \(COALESCE\(token_family::text, id::text\)\)/);
  assert.match(authRouteSrc, /WHERE user_id = \$1::uuid AND token_family = \$2::uuid AND revoked = FALSE/);
});

test('verifyAccessAccountState stays authenticated when Redis restarts/loses cache keys', async () => {
  const coldRedis = {
    status: 'ready',
    async get() { return null; },
    async set() { return 'OK'; },
  };
  const fakePool = {
    async query() {
      return { rows: [{ is_active: true, status: 'active' }] };
    },
  };
  const result = await verifyAccessAccountState({
    pool: fakePool,
    redisClient: coldRedis,
    userId: 'user-after-redis-restart',
    tokenIssuedAt: Math.floor(Date.now() / 1000) - 300,
  });
  assert.deepEqual(result, { allowed: true, reason: null });
});
