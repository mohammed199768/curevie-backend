/**
 * Read-only feeds for the owner's local hiring system (R-016, R-018):
 *
 *   GET /api/v1/integrations/hiring/online-providers[?include=offline]
 *   GET /api/v1/integrations/hiring/cases[?days=14]
 *
 * Who has the provider app open right now and where each provider last said he was; and the cases, for the hiring
 * system's map. Guarded by its own fixed key, `Authorization: Bearer <HIRING_SYNC_TOKEN>` (at least 32 characters;
 * while the variable is unset every call is refused), because an admin access token lives only a few minutes.
 * A call changes nothing on the server.
 *
 * "Online" = an enabled provider with a live socket now, or one that had a socket within the last
 * ONLINE_GRACE_SECONDS: the socket is dropped and reopened every time the access token expires, so a provider who is
 * still in the app is briefly without one. With `include=offline` every enabled provider is listed, each with `online`.
 *
 * Cases: every case that is not closed or cancelled, plus the closed and cancelled ones changed in the last `days`
 * (1 to 90, default 14), newest first, at most CASES_LIMIT. Each carries the patient's name, phone and address
 * (the owner asked for them) and its lines with their providers. A case has no coordinates: only its area.
 */
const crypto = require('crypto');
const express = require('express');
const Joi = require('joi');
const pool = require('../../config/db');
const CaseRepository = require('../../repositories/CaseRepository');
const ProviderRepository = require('../../repositories/ProviderRepository');
const { FINAL_CASE_STATUSES } = require('../cases/case.constants');
const validate = require('../../middlewares/validate');
const { readLimiter } = require('../../middlewares/rateLimiter');
const asyncHandler = require('../../utils/asyncHandler');
const { connectedUserIds } = require('../../utils/socket');

const ONLINE_GRACE_SECONDS = 120;
const CASES_LIMIT = 2000;
const providersQuery = Joi.object({ include: Joi.string().valid('offline') });
const casesQuery = Joi.object({ days: Joi.number().integer().min(1).max(90).default(14) });
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const router = express.Router();
const providerRepo = new ProviderRepository(pool);
const caseRepo = new CaseRepository(pool);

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

router.get('/online-providers', readLimiter, hiringSyncOnly, validate(providersQuery, 'query'), asyncHandler(async (req, res) => {
  const connected = new Set((await connectedUserIds('PROVIDER')).filter((id) => UUID_PATTERN.test(id)));
  const rows = await providerRepo.listOnline([...connected], ONLINE_GRACE_SECONDS, { includeOffline: req.query.include === 'offline' });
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
        online: live || row.online === true,
        connected: live,
        last_seen_at: live ? now : row.last_seen_at,
        areas: row.areas,
        // Where the provider last said he was working: an area of his, and his point on the map when he gave one.
        current_area: row.current_area,
        location: row.current_lat === null || row.current_lng === null
          ? null
          : { lat: row.current_lat, lng: row.current_lng, at: row.current_place_at },
        place_at: row.current_place_at,
      };
    }),
    generated_at: now,
    grace_seconds: ONLINE_GRACE_SECONDS,
  });
}));

router.get('/cases', readLimiter, hiringSyncOnly, validate(casesQuery, 'query'), asyncHandler(async (req, res) => {
  const rows = await caseRepo.listForHiring(FINAL_CASE_STATUSES, req.query.days, CASES_LIMIT);
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ data: rows, generated_at: new Date().toISOString(), days: req.query.days, limit: CASES_LIMIT });
}));

module.exports = router;
module.exports.hiringSyncOnly = hiringSyncOnly;
module.exports.ONLINE_GRACE_SECONDS = ONLINE_GRACE_SECONDS;
