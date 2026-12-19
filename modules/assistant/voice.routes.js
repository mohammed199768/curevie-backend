/**
 * Voice engine routes (R-013 phase 1c), mounted under /api/v1/assistant BEFORE the admin router (which requires an
 * admin for everything after it).
 *
 * Visitors (www.curevie.net):
 *   GET  /status                          is the voice button shown? { available, max_minutes }
 *   POST /sessions                        start a call after consent → { session_id, url, token, max_minutes }
 *                                         body: { consent, page, language, page_tools } (page_tools: see brain.js modes)
 *
 * Voice worker only (Bearer ASSISTANT_WORKER_TOKEN; nginx also refuses /api/v1/assistant/worker/ from outside):
 *   POST /worker/sessions/:id/claim       take the session once → the served brain (prompt, providers, keys)
 *   POST /worker/sessions/:id/tools/:name run a business tool (voice-tools.js)
 *   POST /worker/sessions/:id/usage       record metered usage (priced here) → { stop, reason }
 *   POST /worker/sessions/:id/end         end the call with its reason and transcript
 */
const crypto = require('crypto');
const express = require('express');
const Joi = require('joi');
const { guestOrAuthenticated } = require('../../middlewares/auth');
const { readLimiter, guestRequestLimiter } = require('../../middlewares/rateLimiter');
const validate = require('../../middlewares/validate');
const asyncHandler = require('../../utils/asyncHandler');
const { isOriginAllowed } = require('../../config/cors');
const { AppError } = require('../../middlewares/errorHandler');
const voice = require('./voice.service');
const voiceTools = require('./voice-tools');

const router = express.Router();

// ------------------------------------------------------------------ visitors

router.get('/status', readLimiter, asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ data: await voice.status() });
}));

const startSchema = Joi.object({
  // The visitor tapped «موافق» on the consent text (study §7.2) before the microphone opened.
  consent: Joi.boolean().valid(true).required(),
  page: Joi.string().trim().max(200).allow(''),
  language: Joi.string().valid('ar', 'en').default('ar'),
  // The version of the page tools this page understands (the assistant can then work the booking form on screen).
  page_tools: Joi.number().integer().min(0).max(9).default(0),
});

router.post(
  '/sessions',
  guestOrAuthenticated,
  guestRequestLimiter,
  validate(startSchema),
  asyncHandler(async (req, res) => {
    // Browsers only, from our own site.
    if (!isOriginAllowed(req.headers.origin)) throw new AppError('Origin not allowed', 403, 'CORS_BLOCKED');
    const patientId = req.user?.role === 'PATIENT' ? req.user.id : null;
    const data = await voice.startSession({
      ip: req.ip, patientId, page: req.body.page, language: req.body.language, pageTools: req.body.page_tools,
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json({ data });
  })
);

// ------------------------------------------------------------------ voice worker

function workerOnly(req, res, next) {
  const expected = process.env.ASSISTANT_WORKER_TOKEN || '';
  const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (expected.length < 32 || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ message: 'Not authorized', code: 'NO_TOKEN' });
  }
  return next();
}

const sessionParams = Joi.object({ id: Joi.string().uuid().required() });
const toolParams = Joi.object({ id: Joi.string().uuid().required(), name: Joi.string().valid(...voiceTools.TOOL_NAMES).required() });

const usageSchema = Joi.object({
  items: Joi.array().items(Joi.object({
    provider: Joi.string().valid('SONIOX', 'ELEVENLABS', 'ANTHROPIC', 'OPENAI', 'GOOGLE', 'LIVEKIT').required(),
    kind: Joi.string().valid('STT', 'LLM', 'TTS', 'ROOM').required(),
    model: Joi.string().max(80).allow(null, ''),
    quantity: Joi.number().min(0).max(1e9).required(),
    unit: Joi.string().valid('SECONDS', 'INPUT_TOKENS', 'OUTPUT_TOKENS', 'CACHED_TOKENS', 'CHARACTERS', 'MINUTES').required(),
  })).min(1).max(200).required(),
});

const endSchema = Joi.object({
  reason: Joi.string().trim().max(40).required(),
  failed: Joi.boolean().default(false),
  transcript: Joi.array().items(Joi.object({
    role: Joi.string().valid('user', 'assistant').required(),
    text: Joi.string().max(4000).allow('').required(),
    at: Joi.string().max(40),
  })).max(400),
});

router.post('/worker/sessions/:id/claim', workerOnly, validate(sessionParams, 'params'), asyncHandler(async (req, res) => (
  res.json({ data: await voice.claimSession(req.params.id) })
)));

router.post('/worker/sessions/:id/tools/:name', workerOnly, validate(toolParams, 'params'), asyncHandler(async (req, res) => (
  res.json({ data: await voiceTools.runTool(req.params.id, req.params.name, req.body?.args || {}) })
)));

router.post(
  '/worker/sessions/:id/usage',
  workerOnly,
  validate(sessionParams, 'params'),
  validate(usageSchema),
  asyncHandler(async (req, res) => res.json({ data: await voice.recordUsage(req.params.id, req.body.items) }))
);

router.post(
  '/worker/sessions/:id/end',
  workerOnly,
  validate(sessionParams, 'params'),
  validate(endSchema),
  asyncHandler(async (req, res) => res.json({ data: await voice.endSession(req.params.id, req.body) }))
);

module.exports = router;
