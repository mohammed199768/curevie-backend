/**
 * Read-only feed for the owner's local hiring system (R-016):
 *
 *   GET /api/v1/integrations/hiring/online-providers
 *
 * Who has the provider app open right now. Guarded by its own fixed key, `Authorization: Bearer <HIRING_SYNC_TOKEN>`
 * (at least 32 characters; while the variable is unset every call is refused), because an admin access token lives
 * only a few minutes. A call changes nothing on the server.
 *
 * "Online" = an enabled provider with a live socket now, or one that had a socket within the last
 * ONLINE_GRACE_SECONDS: the socket is dropped and reopened every time the access token expires, so a provider who is
 * still in the app is briefly without one.
 */
const crypto = require('crypto');
const express = require('express');
const pool = require('../../config/db');
const ProviderRepository = require('../../repositories/ProviderRepository');
const { readLimiter } = require('../../middlewares/rateLimiter');
const asyncHandler = require('../../utils/asyncHandler');
const { connectedUserIds } = require('../../utils/socket');

const ONLINE_GRACE_SECONDS = 120;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const router = express.Router();
const providerRepo = new ProviderRepository(pool);

function hiringSyncOnly(req, res, next) {
  const expected = process.env.HIRING_SYNC_TOKEN || '';
  const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (expected.length < 32 || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ message: 'Not authorized', code: 'NO_TOKEN' });
  }
  return next();
}

router.get('/online-providers', readLimiter, hiringSyncOnly, asyncHandler(async (req, res) => {
  const connected = new Set((await connectedUserIds('PROVIDER')).filter((id) => UUID_PATTERN.test(id)));
  const rows = await providerRepo.listOnline([...connected], ONLINE_GRACE_SECONDS);
  const now = new Date().toISOString();

  res.setHeader('Cache-Control', 'no-store');
  return res.json({
    data: rows.map((row) => {
      const live = connected.has(row.id);
      return {
        id: row.id,
        full_name: row.full_name,
        phone: row.phone,
        type: row.type,
        is_available: row.is_available !== false,
        connected: live,
        last_seen_at: live ? now : row.last_seen_at,
        areas: row.areas,
      };
    }),
    generated_at: now,
    grace_seconds: ONLINE_GRACE_SECONDS,
  });
}));

module.exports = router;
module.exports.hiringSyncOnly = hiringSyncOnly;
module.exports.ONLINE_GRACE_SECONDS = ONLINE_GRACE_SECONDS;
