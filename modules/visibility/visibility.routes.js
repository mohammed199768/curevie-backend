/**
 * Search visibility (mounted under /api/v1/visibility, admin only).
 *
 *   GET    /questions          the benchmark questions with the date each was last checked
 *   POST   /questions          add a question
 *   PATCH  /questions/:id      pause or resume a question (its wording never changes, so results stay comparable)
 *   GET    /checks             recorded answers, newest first
 *   POST   /checks             record one or many answers read by a person or exported from an official service
 *   DELETE /checks/:id         remove an answer recorded by mistake
 *   GET    /report             rates computed from the recorded answers only
 *   POST   /site-check         read the public site now, as a search engine does
 */
const express = require('express');
const Joi = require('joi');
const pool = require('../../config/db');
const { authenticate, adminOnly } = require('../../middlewares/auth');
const { apiLimiter } = require('../../middlewares/rateLimiter');
const validate = require('../../middlewares/validate');
const { AppError } = require('../../middlewares/errorHandler');
const asyncHandler = require('../../utils/asyncHandler');
const { audit } = require('../../utils/logger');
const { buildReport } = require('./metrics');
const { checkSite } = require('./site-check');

const ENGINES = ['GOOGLE', 'GOOGLE_AI', 'BING', 'CHATGPT', 'GEMINI', 'COPILOT', 'PERPLEXITY', 'CLAUDE'];
const KINDS = ['BRAND', 'DISCOVERY', 'LOCAL', 'PRICE', 'CONVERSATIONAL', 'COMPARISON', 'CAREGIVER'];

const router = express.Router();
router.use(authenticate, adminOnly, apiLimiter);

const idParams = Joi.object({ id: Joi.string().uuid().required() });
const day = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => (
  Number.isNaN(Date.parse(value)) || Date.parse(value) > Date.now() + 86_400_000 ? helpers.message('checked_on must be a real, past date') : value
));
const questionSchema = Joi.object({
  locale: Joi.string().valid('ar', 'en').required(),
  kind: Joi.string().valid(...KINDS).required(),
  question: Joi.string().trim().min(5).max(300).required(),
});
const checkSchema = Joi.object({
  // Either the id, or the exact wording (an imported file has the wording).
  question_id: Joi.string().uuid(),
  question: Joi.string().trim().max(300),
  engine: Joi.string().valid(...ENGINES).required(),
  model: Joi.string().trim().max(80).allow('').default(''),
  mode: Joi.string().valid('SEARCH', 'NO_SEARCH').default('SEARCH'),
  source: Joi.string().valid('WEBSITE', 'API').default('WEBSITE'),
  checked_on: day.required(),
  named_brands: Joi.array().items(Joi.string().trim().min(1).max(120)).max(30).default([]),
  cited_urls: Joi.array().items(Joi.string().trim().uri({ scheme: ['https', 'http'] }).max(500)).max(30).default([]),
  wrong_claims: Joi.string().trim().max(1000).allow('').default(''),
  note: Joi.string().trim().max(1000).allow('').default(''),
}).xor('question_id', 'question');
const checksSchema = Joi.object({ checks: Joi.array().items(checkSchema).min(1).max(100).required() });
const windowQuery = Joi.object({ days: Joi.number().integer().min(1).max(1095).default(90) });

const CHECKS_SQL = `
  SELECT c.id, c.question_id, q.question, q.locale, q.kind, c.engine, c.model, c.mode, c.source,
         to_char(c.checked_on, 'YYYY-MM-DD') AS checked_on, c.named_brands, c.cited_urls, c.wrong_claims, c.note
  FROM visibility_checks c JOIN visibility_questions q ON q.id = c.question_id
  WHERE c.checked_on > CURRENT_DATE - $1::int
  ORDER BY c.checked_on DESC, c.created_at DESC`;

router.get('/questions', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT q.id, q.locale, q.kind, q.question, q.is_active,
            COUNT(c.id)::int AS checks_count, to_char(MAX(c.checked_on), 'YYYY-MM-DD') AS last_checked_on
     FROM visibility_questions q LEFT JOIN visibility_checks c ON c.question_id = q.id
     GROUP BY q.id ORDER BY q.locale, q.kind, q.question`
  );
  return res.json({ data: rows });
}));

router.post('/questions', validate(questionSchema), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `INSERT INTO visibility_questions (locale, kind, question) VALUES ($1, $2, $3)
     ON CONFLICT (question) DO NOTHING RETURNING id, locale, kind, question, is_active`,
    [req.body.locale, req.body.kind, req.body.question]
  );
  if (!rows[0]) throw new AppError('This question already exists', 409, 'QUESTION_EXISTS');
  return res.status(201).json({ data: rows[0] });
}));

router.patch('/questions/:id', validate(idParams, 'params'), validate(Joi.object({ is_active: Joi.boolean().required() })), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    'UPDATE visibility_questions SET is_active = $2 WHERE id = $1 RETURNING id, locale, kind, question, is_active',
    [req.params.id, req.body.is_active]
  );
  if (!rows[0]) throw new AppError('Question not found', 404, 'NOT_FOUND');
  return res.json({ data: rows[0] });
}));

router.get('/checks', validate(windowQuery, 'query'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`${CHECKS_SQL} LIMIT 500`, [req.query.days]);
  return res.json({ data: rows });
}));

router.post('/checks', validate(checksSchema), asyncHandler(async (req, res) => {
  const { checks } = req.body;
  const { rows: questions } = await pool.query(
    'SELECT id, question FROM visibility_questions WHERE id = ANY($1::uuid[]) OR question = ANY($2::text[])',
    [checks.map((check) => check.question_id).filter(Boolean), checks.map((check) => check.question).filter(Boolean)]
  );
  const known = new Map(questions.flatMap((row) => [[row.id, row.id], [row.question, row.id]]));
  const records = checks.map((check, index) => {
    const questionId = known.get(check.question_id ?? check.question);
    if (!questionId) throw new AppError(`Row ${index + 1}: this question is not in the list`, 400, 'UNKNOWN_QUESTION');
    return { ...check, question_id: questionId };
  });

  // One statement, so a file is saved whole or not at all.
  const { rowCount } = await pool.query(
    `INSERT INTO visibility_checks (question_id, engine, model, mode, source, checked_on, named_brands, cited_urls, wrong_claims, note, admin_id)
     SELECT r.question_id, r.engine, r.model, r.mode, r.source, r.checked_on, r.named_brands, r.cited_urls, r.wrong_claims, r.note, $2
     FROM jsonb_to_recordset($1::jsonb) AS r(
       question_id uuid, engine text, model text, mode text, source text, checked_on date,
       named_brands text[], cited_urls text[], wrong_claims text, note text)`,
    [JSON.stringify(records), req.user.id]
  );
  audit('VISIBILITY_CHECKS_ADDED', { userId: req.user.id, role: req.user.role, targetType: 'visibility_checks', ip: req.ip, details: { count: rowCount } });
  return res.status(201).json({ data: { saved: rowCount } });
}));

router.delete('/checks/:id', validate(idParams, 'params'), asyncHandler(async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM visibility_checks WHERE id = $1', [req.params.id]);
  if (!rowCount) throw new AppError('Check not found', 404, 'NOT_FOUND');
  audit('VISIBILITY_CHECK_DELETED', { userId: req.user.id, role: req.user.role, targetId: req.params.id, targetType: 'visibility_checks', ip: req.ip });
  return res.status(204).end();
}));

router.get('/report', validate(windowQuery, 'query'), asyncHandler(async (req, res) => {
  const { rows } = await pool.query(CHECKS_SQL, [req.query.days]);
  return res.json({ data: { days: req.query.days, ...buildReport(rows) } });
}));

let running = null;
router.post('/site-check', asyncHandler(async (req, res) => {
  const origin = (process.env.PUBLIC_SITE_URL || 'https://www.curevie.net').replace(/\/$/, '');
  // Two admins pressing the button together share one run.
  running ??= checkSite(origin).finally(() => { running = null; });
  try {
    return res.json({ data: await running });
  } catch {
    throw new AppError('The patient site did not answer', 502, 'SITE_UNREACHABLE');
  }
}));

module.exports = router;
