/**
 * Voice assistant (mounted under /api/v1/assistant). Admin routes for now; visitor sessions come with the voice engine.
 *
 *   GET    /admin                        configuration, key status (never the keys), readiness, spend, choices
 *   PUT    /admin/config                 save providers, models, voice, persona, limits and the on/off switch
 *   PUT    /admin/keys/:provider         test a new key with the provider, then store it sealed
 *   POST   /admin/keys/:provider/test    test the stored key again
 *   DELETE /admin/keys/:provider         remove a key (switches the assistant off if it needed it)
 *   GET    /admin/sessions               voice conversations, newest first
 *
 * Keys are write-only: no route returns them, and they are never written to logs or the audit trail.
 */
const express = require('express');
const Joi = require('joi');
const { authenticate, adminOnly } = require('../../middlewares/auth');
const { apiLimiter, readLimiter } = require('../../middlewares/rateLimiter');
const validate = require('../../middlewares/validate');
const asyncHandler = require('../../utils/asyncHandler');
const { paginationMeta } = require('../../utils/pagination');
const { audit } = require('../../utils/logger');
const catalog = require('./catalog');
const service = require('./assistant.service');

const router = express.Router();

const auditAction = (req, action, details) => audit(action, {
  userId: req.user.id, role: req.user.role, targetType: 'assistant', ip: req.ip, details,
});

const llmChoice = Joi.object({
  provider: Joi.string().valid(...catalog.LLM_PROVIDERS).required(),
  model: Joi.string().required(),
}).custom((value, helpers) => (
  catalog.llmModel(value.provider, value.model) ? value : helpers.message(`${value.model} is not a ${value.provider} model we allow`)
));

const modelIds = (list, provider) => list.filter((m) => !provider || m.provider === provider).map((m) => m.id);

const configSchema = Joi.object({
  enabled: Joi.boolean().required(),
  stt: Joi.object({
    mode: Joi.string().valid(...catalog.STT_MODES).required(),
    soniox_model: Joi.string().valid(...modelIds(catalog.STT_MODELS, 'SONIOX')).required(),
    elevenlabs_model: Joi.string().valid(...modelIds(catalog.STT_MODELS, 'ELEVENLABS')).required(),
  }).required(),
  llm: Joi.object({
    primary: llmChoice.required(),
    fallback: llmChoice.allow(null).required(),
  }).custom((value, helpers) => (
    value.fallback && value.fallback.provider === value.primary.provider && value.fallback.model === value.primary.model
      ? helpers.message('The backup model must differ from the main one')
      : value
  )).required(),
  tts: Joi.object({
    model: Joi.string().valid(...modelIds(catalog.TTS_MODELS)).required(),
    fallback_model: Joi.string().valid(...modelIds(catalog.TTS_MODELS)).allow(null).required(),
    voice_id: Joi.string().trim().pattern(/^[A-Za-z0-9]{10,40}$/).allow('').required(),
    voice_name: Joi.string().trim().max(60).allow('').required(),
    speed: Joi.number().min(0.7).max(1.2).precision(2).required(),
    stability: Joi.number().min(0).max(1).precision(2).required(),
  }).required(),
  persona: Joi.object({
    name: Joi.string().trim().max(40).allow('').required(),
    tone: Joi.string().valid(...catalog.TONES).required(),
    greeting: Joi.string().trim().max(300).allow('').required(),
    instructions: Joi.string().trim().max(2000).allow('').required(),
  }).required(),
  limits: Joi.object({
    daily_usd: Joi.number().min(0).max(1000).precision(2).required(),
    monthly_usd: Joi.number().min(0).max(10000).precision(2).required(),
    max_minutes_per_session: Joi.number().integer().min(1).max(30).required(),
    max_concurrent: Joi.number().integer().min(1).max(50).required(),
    sessions_per_ip_per_hour: Joi.number().integer().min(1).max(20).required(),
  }).custom((value, helpers) => (
    value.daily_usd > value.monthly_usd ? helpers.message('The daily budget cannot be more than the monthly budget') : value
  )).required(),
});

const providerParams = Joi.object({ provider: Joi.string().valid(...catalog.PROVIDERS).required() });

// Field names contain "token" so validation keeps the value byte-for-byte (see middlewares/validate.js).
const keyBody = Joi.object({
  api_token: Joi.string().trim().min(8).max(500).pattern(/^\S+$/).required(),
  // LIVEKIT only: the API key id and the project URL (wss://<project>.livekit.cloud).
  api_key: Joi.string().trim().pattern(/^[A-Za-z0-9_-]{4,100}$/),
  url: Joi.string().trim().max(200).uri({ scheme: ['wss', 'https'] }),
});

function livekitFields(req, res, next) {
  if (req.params.provider !== 'LIVEKIT') {
    delete req.body.api_key;
    delete req.body.url;
    return next();
  }
  const missing = ['api_key', 'url'].filter((field) => !req.body[field]);
  if (missing.length) {
    return res.status(400).json({ message: `${missing.join(' and ')} required for LiveKit`, code: 'VALIDATION_ERROR' });
  }
  return next();
}

router.use(authenticate, adminOnly);

router.get('/admin', readLimiter, asyncHandler(async (req, res) => res.json({ data: await service.overview() })));

router.put('/admin/config', apiLimiter, validate(configSchema), asyncHandler(async (req, res) => {
  const before = await service.getConfig();
  const config = await service.saveConfig(req.body, req.user.id);
  auditAction(req, 'ASSISTANT_CONFIG_UPDATED', {
    enabled: config.enabled,
    switched: before.enabled !== config.enabled ? (config.enabled ? 'ON' : 'OFF') : undefined,
    llm: `${config.llm.primary.model}${config.llm.fallback ? ` > ${config.llm.fallback.model}` : ''}`,
    stt: config.stt.mode,
    daily_usd: config.limits.daily_usd,
    monthly_usd: config.limits.monthly_usd,
  });
  return res.json({ data: await service.overview() });
}));

router.put(
  '/admin/keys/:provider',
  apiLimiter,
  validate(providerParams, 'params'),
  validate(keyBody),
  livekitFields,
  asyncHandler(async (req, res) => {
    const result = await service.saveKey(req.params.provider, req.body, req.user.id);
    auditAction(req, 'ASSISTANT_KEY_SAVED', { provider: req.params.provider });
    return res.json({ data: { ...(await service.overview()), saved: result.key, voice: result.voice } });
  })
);

router.post('/admin/keys/:provider/test', apiLimiter, validate(providerParams, 'params'), asyncHandler(async (req, res) => {
  const result = await service.retestKey(req.params.provider);
  auditAction(req, 'ASSISTANT_KEY_TESTED', { provider: req.params.provider, ok: result.ok, reason: result.reason });
  return res.json({ data: { ...(await service.overview()), test: { ok: result.ok, reason: result.reason, voice: result.voice } } });
}));

router.delete('/admin/keys/:provider', apiLimiter, validate(providerParams, 'params'), asyncHandler(async (req, res) => {
  const result = await service.deleteKey(req.params.provider, req.user.id);
  auditAction(req, 'ASSISTANT_KEY_REMOVED', { provider: req.params.provider, switched_off: result.switched_off });
  return res.json({ data: { ...(await service.overview()), switched_off: result.switched_off } });
}));

router.get(
  '/admin/sessions',
  readLimiter,
  validate(Joi.object({
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(20),
  }), 'query'),
  asyncHandler(async (req, res) => {
    const { page, limit } = req.query;
    const result = await service.listSessions({ page, limit });
    return res.json({ data: result.data, pagination: paginationMeta(result.total, page, limit) });
  })
);

module.exports = router;
