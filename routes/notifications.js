// cspell:words hset hdel
const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { registerSSEConnection, unregisterSSEConnection, broadcastToUser } = require('../utils/notificationHelpers');
const { redisClient } = require('../utils/redis'); // shared singleton — never create extra connections for non-pubsub ops

const INTERNAL_ROLES = new Set(['owner', 'employee', 'hr', 'admin', 'super_admin']);
// A browser may briefly overlap old and replacement EventSource connections.
// Presence notifications should be emitted only on the first connection and
// the final disconnect, not once per overlapping stream.
const ssePresenceConnections = new Map();

// In-memory short-lived cache (60s) to eliminate redundant database round-trips
// on every notification poll or drawer open, while preserving strict staff role checks.
const principalCache = new Map();
const PRINCIPAL_CACHE_TTL_MS = parseInt(process.env.PRINCIPAL_CACHE_TTL_MS || '60000', 10);

const companyPeersCache = new Map();
const COMPANY_PEERS_CACHE_TTL_MS = parseInt(process.env.COMPANY_PEERS_CACHE_TTL_MS || '60000', 10);

async function getCachedCompanyPeerIds(companyId) {
  const key = String(companyId);
  const cached = companyPeersCache.get(key);
  if (cached && Date.now() - cached.cachedAt < COMPANY_PEERS_CACHE_TTL_MS) {
    return cached.ids;
  }
  const isNumComp = /^[0-9]+$/.test(key);
  const peers = isNumComp
    ? await pool.query(
        `SELECT id FROM users WHERE company_id = $1 AND role IN ('owner', 'employee', 'hr', 'admin')`,
        [parseInt(key, 10)]
      )
    : await pool.query(
        `SELECT id FROM users WHERE company_id::text = $1 AND role IN ('owner', 'employee', 'hr', 'admin')`,
        [key]
      );
  const ids = peers.rows.map(r => String(r.id));
  companyPeersCache.set(key, { ids, cachedAt: Date.now() });
  return ids;
}

// Resolve notification authority from the persisted staff record, never from
// request parameters or an unverified role/company claim supplied by a client.
async function requireInternalNotificationPrincipal(req, res, next) {
  try {
    const claimedId = String(req.user?.userId || req.user?.id || '');
    if (!claimedId) return res.status(403).json({ message: 'Internal account required' });

    // Check cache first to avoid redundant 5-round-trip DB query per request
    const cached = principalCache.get(claimedId);
    if (cached && (Date.now() - cached.cachedAt < PRINCIPAL_CACHE_TTL_MS) && cached.principal?.role === req.user.role && String(cached.principal?.company_id ?? "") === String(req.user.companyId ?? req.user.company_id ?? "")) {
      const principal = cached.principal;
      if (!principal || !INTERNAL_ROLES.has(String(principal.role || '').toLowerCase())) {
        return res.status(403).json({ message: 'Internal account required' });
      }
      req.notificationPrincipal = {
        id: String(principal.id),
        role: String(principal.role).toLowerCase(),
        companyId: principal.company_id == null ? null : String(principal.company_id),
      };
      return next();
    }

    const result = await pool.query(
      'SELECT id, role, company_id FROM users WHERE id = $1::uuid LIMIT 1',
      [claimedId]
    );
    const principal = result.rows[0];
    if (principal) {
      principalCache.set(claimedId, { principal, cachedAt: Date.now() });
      if (principalCache.size > 2000) {
        const now = Date.now();
        for (const [k, v] of principalCache.entries()) {
          if (now - v.cachedAt > PRINCIPAL_CACHE_TTL_MS) principalCache.delete(k);
        }
      }
    }

    if (!principal || !INTERNAL_ROLES.has(String(principal.role || '').toLowerCase())) {
      return res.status(403).json({ message: 'Internal account required' });
    }
    req.notificationPrincipal = {
      id: String(principal.id),
      role: String(principal.role).toLowerCase(),
      companyId: principal.company_id == null ? null : String(principal.company_id),
    };
    next();
  } catch (error) {
    console.error('Notification principal lookup failed:', error.message);
    return res.status(500).json({ message: 'Unable to authorize notification access' });
  }
}

function notificationScope(req) {
  return req.notificationPrincipal;
}

function beginSsePresence(userId) {
  const key = String(userId);
  const count = (ssePresenceConnections.get(key) || 0) + 1;
  ssePresenceConnections.set(key, count);
  return count === 1;
}

function endSsePresence(userId) {
  const key = String(userId);
  const count = ssePresenceConnections.get(key) || 0;
  if (count <= 1) {
    ssePresenceConnections.delete(key);
    return count === 1;
  }
  ssePresenceConnections.set(key, count - 1);
  return false;
}

// ─── GET /api/notifications ──────────────────────────────────────────────────
// Get all notifications for authenticated user
router.get('/', authenticateToken, requireInternalNotificationPrincipal, async (req, res) => {
  try {
    const { id: userId, companyId } = notificationScope(req);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 100));
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    const search = String(req.query.search || '').trim().slice(0, 120);

    let queryText;
    let queryParams;

    if (search) {
      queryText = `SELECT * FROM notifications
       WHERE user_id::text = $1::text
         AND (($2::text IS NULL AND company_id IS NULL) OR company_id::text = $2::text)
         AND (title ILIKE '%' || $3 || '%' OR message ILIKE '%' || $3 || '%' OR type ILIKE '%' || $3 || '%')
       ORDER BY created_at DESC 
       LIMIT $4 OFFSET $5`;
      queryParams = [userId, companyId, search, limit, offset];
    } else {
      queryText = `SELECT * FROM notifications
       WHERE user_id::text = $1::text
         AND (($2::text IS NULL AND company_id IS NULL) OR company_id::text = $2::text)
       ORDER BY created_at DESC 
       LIMIT $3 OFFSET $4`;
      queryParams = [userId, companyId, limit, offset];
    }

    const result = await pool.query(queryText, queryParams);

    res.json(result.rows || []);
  } catch (err) {
    console.error('❌ Error fetching notifications:', err);
    res.status(500).json({ message: 'Unable to fetch notifications' });
  }
});

// ─── GET /api/notifications/unread-count ─────────────────────────────────────
// ⚠️  Must come BEFORE /sse so Express doesn't treat "unread-count" as the SSE path
router.get('/unread-count', authenticateToken, requireInternalNotificationPrincipal, async (req, res) => {
  try {
    const { id: userId, companyId } = notificationScope(req);

    const result = await pool.query(
      `SELECT COUNT(*) as count 
       FROM notifications 
       WHERE user_id::text = $1::text
         AND (($2::text IS NULL AND company_id IS NULL) OR company_id::text = $2::text)
         AND read = FALSE`,
      [userId, companyId]
    );

    res.json({ count: parseInt(result.rows[0]?.count || 0) });
  } catch (err) {
    console.error('❌ Error getting unread count:', err);
    res.json({ count: 0 });
  }
});


// ─── GET /api/notifications/sse ──────────────────────────────────────────────
// C4 FIX: Each SSE connection now subscribes to its own Redis channel
// (`employee_notifications:{userId}`) so events work across cluster workers.
// Falls back to in-process Map when Redis is unavailable (dev/single-worker).
router.get('/sse', authenticateToken, requireInternalNotificationPrincipal, async (req, res) => {
  const { id: userId, companyId: authorizedCompanyId } = notificationScope(req);
  const redisUrl = process.env.REDIS_URL;
  const firstConnectionForUser = beginSsePresence(userId);
  let presenceClosed = false;
  const isFinalConnection = () => {
    if (presenceClosed) return false;
    presenceClosed = true;
    return endSsePresence(userId);
  };

  console.log(`📡 SSE connection established for user ${userId}`);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'none');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  res.write(`data: ${JSON.stringify({ type: 'connected', message: 'SSE connection established' })}\n\n`);
  if (typeof res.flush === 'function') {
    res.flush();
  }

  // Mark user as online in Redis — reuse shared singleton, no new connection needed
  const companyId = authorizedCompanyId || '';
  if (redisClient && companyId && firstConnectionForUser) {
    try {
      const hsetFn = redisClient.hset || redisClient.hSet;
      if (typeof hsetFn === 'function') {
        await hsetFn.call(redisClient, `online_users:${companyId}`, userId, '1');
      }
      if (typeof redisClient.expire === 'function') {
        await redisClient.expire(`online_users:${companyId}`, 300); // 5 min TTL
      }
    } catch (e) {
      console.warn('⚠️ Could not set online status:', e.message);
    }

    // Broadcast status_change (online) asynchronously in background so SSE handshake is immediate
    (async () => {
      try {
        const peerIds = await getCachedCompanyPeerIds(companyId);
        const payload = { type: 'status_change', data: { user_id: userId, online: true } };
        for (const peerId of peerIds) {
          if (peerId !== String(userId)) {
            broadcastToUser(peerId, payload);
          }
        }
      } catch (e) {
        console.warn('⚠️ Could not broadcast status_change (online):', e.message);
      }
    })();
  }

  // Active Keep-Alive Ping every 15 seconds to prevent Render / Cloudflare TCP reset
  const heartbeatInterval = setInterval(() => {
    try {
      res.write(`data: ${JSON.stringify({ type: 'ping', timestamp: Date.now() })}\n\n`);
      if (typeof res.flush === 'function') {
        res.flush();
      }
    } catch {
      clearInterval(heartbeatInterval);
    }
  }, 15000);

  // ── Redis path (cluster-safe) ─────────────────────────────────────────────
  const { getSharedSubscriber } = require('../utils/redis');
  const subscriber = getSharedSubscriber();

  if (subscriber) {
    registerSSEConnection(userId, res);
    const channel = `employee_notifications:${userId}`;
    if (!global._sseListeners) global._sseListeners = new Map();
    const sseListeners = global._sseListeners;

    if (!sseListeners.has(channel)) {
      sseListeners.set(channel, new Set());
    }
    const listenerSet = sseListeners.get(channel);
    listenerSet.add(res);

    if (!subscriber._handlerAttached) {
      subscriber._handlerAttached = true;
      subscriber.on('message', (ch, rawMessage) => {
        const listeners = global._sseListeners?.get(ch);
        if (listeners) {
          for (const clientRes of listeners) {
            try { clientRes.write(`data: ${rawMessage}\n\n`); }
            catch {}
          }
        }
      });
    }

    if (listenerSet.size === 1) {
      subscriber.subscribe(channel).catch((err) => {
        console.warn('SSE Redis subscribe error:', err.message);
      });
    }

    req.on('close', async () => {
      console.log(`📡 SSE connection closed for user ${userId}`);
      clearInterval(heartbeatInterval);
      unregisterSSEConnection(userId, res);

      listenerSet.delete(res);
      if (listenerSet.size === 0) {
        sseListeners.delete(channel);
        try { subscriber.unsubscribe(channel).catch(() => {}); } catch {}
      }

      if (!isFinalConnection()) return;

      // Mark user as offline in Redis — reuse shared singleton
      const companyId = authorizedCompanyId || '';
      if (redisClient && companyId) {
        try {
          await redisClient.hdel(`online_users:${companyId}`, userId);
        } catch (e) {
          console.warn('⚠️ Could not clear online status:', e.message);
        }
      }

      // Broadcast status_change (offline) to all other users in the same company
      try {
        const peers = await pool.query(
          `SELECT id FROM users WHERE company_id::text = $1 AND id::text != $2
             AND role IN ('owner', 'employee', 'hr', 'admin')`,
          [companyId, userId]
        );
        const payload = { type: 'status_change', data: { user_id: userId, online: false } };
        for (const peer of peers.rows) {
          broadcastToUser(String(peer.id), payload);
        }
      } catch (e) {
        console.warn('⚠️ Could not broadcast status_change (offline):', e.message);
      }
    });

    return; // Keep connection open — cleanup handled by req.on('close')
  }

  // ── In-process fallback (dev / no Redis) ─────────────────────────────────
  registerSSEConnection(userId, res);
  req.on('close', () => {
    console.log(`📡 SSE connection closed for user ${userId}`);
    clearInterval(heartbeatInterval);
    unregisterSSEConnection(userId, res);
    isFinalConnection();
  });
});

// Detail reads are scoped to the same persisted recipient and company as list reads.
router.get('/:id', authenticateToken, requireInternalNotificationPrincipal, async (req, res) => {
  const { id: userId, companyId } = notificationScope(req);
  try {
    const result = await pool.query(
      `SELECT * FROM notifications
       WHERE id::text = $1::text AND user_id::text = $2::text
         AND (($3::text IS NULL AND company_id IS NULL) OR company_id::text = $3::text)
       LIMIT 1`,
      [req.params.id, userId, companyId]
    );
    if (!result.rows[0]) return res.status(404).json({ message: 'Notification not found' });
    return res.json(result.rows[0]);
  } catch (err) {
    console.error('❌ Error fetching notification detail:', err);
    return res.status(500).json({ message: 'Unable to fetch notification' });
  }
});

// ─── PATCH /api/notifications/mark-all-read ──────────────────────────────────
// ⚠️  Must come BEFORE /:id/read so Express doesn't treat "mark-all-read" as an :id param
router.patch('/mark-all-read', authenticateToken, requireInternalNotificationPrincipal, async (req, res) => {
  try {
    const { id: userId, companyId } = notificationScope(req);

    const result = await pool.query(
      `UPDATE notifications 
       SET read = TRUE 
       WHERE user_id::text = $1::text
         AND (($2::text IS NULL AND company_id IS NULL) OR company_id::text = $2::text)
         AND read = FALSE 
       RETURNING id`,
      [userId, companyId]
    );

    console.log(`✅ Marked ${result.rows.length} notifications as read`);
    res.json({ count: result.rows.length, message: 'All notifications marked as read' });
  } catch (err) {
    console.error('❌ Error marking all as read:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── PATCH /api/notifications/:id/read ───────────────────────────────────────
// Mark a single notification as read
router.patch('/:id/read', authenticateToken, requireInternalNotificationPrincipal, async (req, res) => {
  try {
    const { id } = req.params;
    const { id: userId, companyId } = notificationScope(req);

    const result = await pool.query(
      `UPDATE notifications 
       SET read = TRUE 
       WHERE id::text = $1::text AND user_id::text = $2::text
         AND (($3::text IS NULL AND company_id IS NULL) OR company_id::text = $3::text)
       RETURNING *`,
      [id, userId, companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Notification not found' });
    }

    console.log(`✅ Notification ${id} marked as read`);
    res.json(result.rows[0]);
  } catch (err) {
    console.error('❌ Error marking notification as read:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/notifications/devices ────────────────────────────────────────
// Register/Update a device token for the current user
function validDeviceToken(token) {
  return typeof token === 'string' && token.length >= 20 && token.length <= 4096 && !/\s/.test(token);
}
router.post('/devices', authenticateToken, requireInternalNotificationPrincipal, async (req, res) => {
  try {
    const userId = notificationScope(req).id;
    const { fcmToken, deviceType } = req.body || {};
    if (!validDeviceToken(fcmToken)) return res.status(400).json({message:'Valid device token required'});
    const type = deviceType || 'unknown';
    if (!['web','android','ios','mobile_android','mobile_ios','unknown'].includes(type)) return res.status(400).json({message:'Invalid device type'});
    const result = await pool.query(
      `INSERT INTO user_devices (user_id,fcm_token,device_type,last_seen)
       VALUES ($1,$2,$3,NOW())
       ON CONFLICT (fcm_token) DO UPDATE SET device_type=EXCLUDED.device_type,last_seen=NOW()
       WHERE user_devices.user_id=EXCLUDED.user_id RETURNING id`,
      [userId,fcmToken,type]);
    if(!result.rows.length)return res.status(409).json({message:'This browser registration belongs to another account. Sign out or reset browser notifications.'});
    const {isFirebasePushConfigured}=require("../services/firebaseService");
    return res.json({ok:true,pushConfigured:isFirebasePushConfigured()});
  }catch(error){
    // Do not leak registration ownership or token information.
    if(error.code==='42501'||error.code==='23505')return res.status(409).json({message:'Browser registration could not be bound. Reset browser notifications and retry.'});
    console.error('Error registering notification device:',error.message);
    return res.status(500).json({message:'Unable to register notification device'});
  }
});
router.delete('/devices', authenticateToken, requireInternalNotificationPrincipal, async(req,res)=>{
  const userId=notificationScope(req).id,token=req.body?.fcmToken;
  if(!validDeviceToken(token))return res.status(400).json({message:'Valid device token required'});
  try{
    await pool.query('DELETE FROM user_devices WHERE user_id::text=$1::text AND fcm_token=$2',[userId,token]);
    return res.json({ok:true});
  }catch(error){console.error('Device revocation failed:',error.message);return res.status(500).json({message:'Unable to revoke notification device'});}
});

router.principalCache = principalCache;
router.companyPeersCache = companyPeersCache;
router.getCachedCompanyPeerIds = getCachedCompanyPeerIds;
module.exports = router;
