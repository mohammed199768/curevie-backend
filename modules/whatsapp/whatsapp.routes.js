/**
 * WhatsApp channels, for the admin (mounted under /api/v1/whatsapp). All routes: admin only.
 *
 *   GET    /status              both channels, the primary one, and whether codes can be delivered
 *   POST   /qr/connect          start linking the company number (shows a QR) { fresh? }
 *   POST   /qr/disconnect       unlink the number
 *   PUT    /official            save and check the official account details
 *   DELETE /official            remove the official account
 *   PUT    /primary             { provider: QR | OFFICIAL } which channel sends first
 *   POST   /test                { phone, provider? } send a test "order received" message
 *   GET    /messages            the message log, newest first
 */
const express = require('express');
const Joi = require('joi');
const pool = require('../../config/db');
const SettingsRepository = require('../../repositories/SettingsRepository');
const { authenticate, adminOnly } = require('../../middlewares/auth');
const { apiLimiter, readLimiter } = require('../../middlewares/rateLimiter');
const validate = require('../../middlewares/validate');
const { AppError } = require('../../middlewares/errorHandler');
const asyncHandler = require('../../utils/asyncHandler');
const { paginationMeta } = require('../../utils/pagination');
const { audit } = require('../../utils/logger');
const cache = require('../../utils/cache');
const messaging = require('../../utils/messaging');
const qr = require('../../utils/whatsapp/qr');
const official = require('../../utils/whatsapp/official');

const router = express.Router();
const settingsRepo = new SettingsRepository(pool);
const PROVIDERS = ['QR', 'OFFICIAL'];

router.use(authenticate, adminOnly);

const auditAction = (req, action, details) => audit(action, {
  userId: req.user.id, role: req.user.role, targetType: 'whatsapp', ip: req.ip, details,
});

async function fullStatus() {
  return {
    primary: await messaging.primaryProvider(),
    qr: qr.status(),
    official: official.status(),
    sms_configured: Boolean(process.env.SMS_API_URL && process.env.SMS_API_KEY),
    can_deliver: messaging.canDeliver(),
  };
}

router.get('/status', readLimiter, asyncHandler(async (req, res) => res.json({ data: await fullStatus() })));

router.post(
  '/qr/connect',
  apiLimiter,
  validate(Joi.object({ fresh: Joi.boolean().default(false) })),
  asyncHandler(async (req, res) => {
    await qr.start({ fresh: req.body.fresh });
    // The first QR usually arrives within a couple of seconds; the page keeps polling /status anyway.
    for (let i = 0; i < 16 && qr.status().status === 'CONNECTING'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    auditAction(req, 'WHATSAPP_QR_CONNECT', { fresh: req.body.fresh });
    return res.json({ data: await fullStatus() });
  })
);

router.post('/qr/disconnect', apiLimiter, asyncHandler(async (req, res) => {
  await qr.disconnect();
  auditAction(req, 'WHATSAPP_QR_DISCONNECT');
  return res.json({ data: await fullStatus() });
}));

router.put(
  '/official',
  apiLimiter,
  validate(Joi.object({
    phone_number_id: Joi.string().trim().pattern(/^\d{5,30}$/).required(),
    access_token: Joi.string().trim().min(20).max(2000).allow('', null),
    waba_id: Joi.string().trim().pattern(/^\d{5,30}$/).allow('', null),
    template_code: Joi.string().trim().pattern(/^[a-z0-9_]{1,512}$/).allow('', null),
    template_order: Joi.string().trim().pattern(/^[a-z0-9_]{1,512}$/).allow('', null),
    language: Joi.string().trim().pattern(/^[a-z]{2}(_[A-Z]{2})?$/).allow('', null),
  })),
  asyncHandler(async (req, res) => {
    try {
      await official.connect(req.body);
    } catch (err) {
      if (['TOKEN_REQUIRED', 'OFFICIAL_REJECTED'].includes(err.code)) throw new AppError(err.message, 400, err.code);
      throw err;
    }
    auditAction(req, 'WHATSAPP_OFFICIAL_SAVED', { phone_number_id: req.body.phone_number_id });
    return res.json({ data: await fullStatus() });
  })
);

router.delete('/official', apiLimiter, asyncHandler(async (req, res) => {
  await official.disconnect();
  auditAction(req, 'WHATSAPP_OFFICIAL_REMOVED');
  return res.json({ data: await fullStatus() });
}));

router.put(
  '/primary',
  apiLimiter,
  validate(Joi.object({ provider: Joi.string().valid(...PROVIDERS).required() })),
  asyncHandler(async (req, res) => {
    await settingsRepo.set('whatsapp.primary', { provider: req.body.provider }, req.user.id);
    await cache.del('settings:public');
    auditAction(req, 'WHATSAPP_PRIMARY_SET', { provider: req.body.provider });
    return res.json({ data: await fullStatus() });
  })
);

router.post(
  '/test',
  apiLimiter,
  validate(Joi.object({
    phone: Joi.string().trim().pattern(/^[0-9+\-\s()]{7,20}$/).required(),
    provider: Joi.string().valid(...PROVIDERS),
  })),
  asyncHandler(async (req, res) => {
    const site = (process.env.PUBLIC_SITE_URL || 'https://www.curevie.net').replace(/\/$/, '');
    const result = await messaging.send('ORDER_TRACKING', req.body.phone, { reference: '000000', link: `${site}/ar` }, {
      only: req.body.provider,
    });
    if (req.body.provider && result.status !== 'SENT') {
      throw new AppError('The test message was not sent from this channel. See the message log for the reason.', 502, 'TEST_NOT_SENT');
    }
    auditAction(req, 'WHATSAPP_TEST_SENT', { provider: result.provider, status: result.status });
    return res.json({ data: result });
  })
);

router.get(
  '/messages',
  readLimiter,
  validate(Joi.object({
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(20),
    status: Joi.string().valid('SENT', 'DELIVERED', 'READ', 'FAILED', 'LOGGED'),
    kind: Joi.string().valid('PHONE_CODE', 'ORDER_TRACKING'),
    provider: Joi.string().valid('QR', 'OFFICIAL', 'LOG'),
  }), 'query'),
  asyncHandler(async (req, res) => {
    const { page, limit, status, kind, provider } = req.query;
    const result = await messaging.list({ status, kind, provider }, { limit, offset: (page - 1) * limit });
    return res.json({ data: result.data, pagination: paginationMeta(result.total, page, limit) });
  })
);

module.exports = router;
