/**
 * Health library (mounted under /api/v1/health-articles).
 *
 *   GET  /              published articles, without their text (public)
 *   GET  /:slug         one published article (public)
 *   GET  /admin         every article with its draft state (admin)
 *   GET  /admin/:id     one article with its approval history (admin)
 *   POST /admin         new draft (admin)
 *   PUT  /admin/:id     edit the draft; the published copy does not change (admin)
 *   POST /admin/:id/publish    record the medical reviewer and publish the current draft (admin)
 *   POST /admin/:id/withdraw   take the article off the site (admin)
 */
const express = require('express');
const Joi = require('joi');
const pool = require('../../config/db');
const { authenticate, adminOnly } = require('../../middlewares/auth');
const { apiLimiter, readLimiter } = require('../../middlewares/rateLimiter');
const { AppError } = require('../../middlewares/errorHandler');
const asyncHandler = require('../../utils/asyncHandler');
const { audit } = require('../../utils/logger');

const router = express.Router();

const SERVICE_SLUGS = [
  'medical-visits', 'home-nursing', 'physical-therapy', 'occupational-therapy', 'imaging', 'lab-diagnostics', 'packages',
];
const slug = Joi.string().trim().lowercase().pattern(/^[a-z0-9]+(-[a-z0-9]+)*$/).min(3).max(100);
const text = (max) => Joi.string().trim().max(max).allow('');
const draftFields = {
  title_ar: Joi.string().trim().min(5).max(160),
  title_en: Joi.string().trim().min(5).max(160),
  summary_ar: text(400),
  summary_en: text(400),
  body_ar: text(12000),
  body_en: text(12000),
  sources: Joi.array().max(20).items(Joi.object({
    title: Joi.string().trim().min(2).max(200).required(),
    url: Joi.string().trim().uri({ scheme: 'https' }).max(500).required(),
  })),
  author_name: text(120),
  service_slug: Joi.string().valid(...SERVICE_SLUGS).allow(null),
};
const createSchema = Joi.object({ ...draftFields, slug: slug.required() })
  .fork(['title_ar', 'title_en'], (field) => field.required());
const updateSchema = Joi.object(draftFields).min(1);
const publishSchema = Joi.object({
  reviewer_name: Joi.string().trim().min(3).max(120).required(),
  reviewer_title: Joi.string().trim().min(3).max(160).required(),
  // Amman is ahead of UTC, so its "today" may still be tomorrow here.
  reviewed_on: Joi.date().iso().required().custom((value, helpers) => (
    value > Date.now() + 86_400_000 ? helpers.message('reviewed_on cannot be in the future') : value
  )),
  review_due_on: Joi.date().iso().greater(Joi.ref('reviewed_on')).required(),
  // The admin states that this reviewer read this exact text and agreed to be named on it.
  reviewer_confirmed: Joi.boolean().valid(true).required(),
  // updated_at of the text the admin had on screen: a newer edit was not the one reviewed.
  updated_at: Joi.date().iso().required(),
});

// Not middlewares/validate: it rewrites "<", which medical text needs ("less than 7"). Nothing here is ever
// rendered as HTML: the site prints it as plain text.
function check(schema, value) {
  const { error, value: clean } = schema.validate(value, { abortEarly: false, stripUnknown: true });
  if (error) throw new AppError(error.message, 400, 'VALIDATION_ERROR');
  return clean;
}

async function findArticle(id) {
  check(Joi.string().uuid().required(), id);
  const { rows } = await pool.query('SELECT * FROM health_articles WHERE id = $1', [id]);
  if (!rows[0]) throw new AppError('Article not found', 404, 'NOT_FOUND');
  return rows[0];
}

const admin = express.Router();
admin.use(authenticate, adminOnly, apiLimiter);

admin.get('/', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, slug, title_ar, title_en, service_slug, published_at, review_due_on, created_at, updated_at,
            published IS NOT NULL AS is_published,
            published IS NOT NULL AND updated_at > published_at AS has_unpublished_changes,
            published IS NOT NULL AND review_due_on <= CURRENT_DATE AS review_overdue,
            published ->> 'reviewer_name' AS reviewer_name
     FROM health_articles ORDER BY updated_at DESC`
  );
  return res.json({ data: rows });
}));

admin.get('/:id', asyncHandler(async (req, res) => {
  const article = await findArticle(req.params.id);
  const { rows: revisions } = await pool.query(
    `SELECT r.id, r.action, r.content, r.created_at, a.full_name AS admin_name
     FROM health_article_revisions r LEFT JOIN admins a ON a.id = r.admin_id
     WHERE r.article_id = $1 ORDER BY r.created_at DESC`,
    [article.id]
  );
  return res.json({ data: { ...article, revisions } });
}));

const DRAFT_COLUMNS = Object.keys(draftFields);
const toColumn = (name, value) => (name === 'sources' ? JSON.stringify(value) : value);

admin.post('/', asyncHandler(async (req, res) => {
  const draft = check(createSchema, req.body);
  const columns = Object.keys(draft);
  const { rows } = await pool.query(
    `INSERT INTO health_articles (${columns.join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})
     ON CONFLICT (slug) DO NOTHING RETURNING *`,
    columns.map((name) => toColumn(name, draft[name]))
  );
  if (!rows[0]) throw new AppError('This address is already used by another article', 409, 'SLUG_TAKEN');
  return res.status(201).json({ data: rows[0] });
}));

admin.put('/:id', asyncHandler(async (req, res) => {
  const article = await findArticle(req.params.id);
  const draft = check(updateSchema, req.body);
  const columns = DRAFT_COLUMNS.filter((name) => name in draft);
  const { rows } = await pool.query(
    `UPDATE health_articles SET ${columns.map((name, index) => `${name} = $${index + 2}`).join(', ')}, updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [article.id, ...columns.map((name) => toColumn(name, draft[name]))]
  );
  return res.json({ data: rows[0] });
}));

/** Changes the public copy and writes the history row together, or neither. */
async function setPublished({ article, action, published, reviewDueOn, req }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // updated_at is matched so a text saved by someone else in the meantime is never published unseen.
    const { rows } = await client.query(
      `UPDATE health_articles
       SET published = $2::jsonb, published_at = CASE WHEN $2::jsonb IS NULL THEN NULL ELSE NOW() END, review_due_on = $3
       WHERE id = $1 AND date_trunc('milliseconds', updated_at) = $4 RETURNING *`,
      [article.id, published && JSON.stringify(published), reviewDueOn, article.updated_at]
    );
    if (!rows[0]) throw new AppError('The article changed; open it again', 409, 'ARTICLE_CHANGED');
    await client.query(
      'INSERT INTO health_article_revisions (article_id, action, content, admin_id) VALUES ($1, $2, $3::jsonb, $4)',
      [article.id, action, JSON.stringify(published ?? article.published), req.user.id]
    );
    await client.query('COMMIT');
    audit(`HEALTH_ARTICLE_${action}`, { userId: req.user.id, role: req.user.role, targetId: article.id, targetType: 'health_article', ip: req.ip });
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

admin.post('/:id/publish', asyncHandler(async (req, res) => {
  const review = check(publishSchema, req.body);
  const article = await findArticle(req.params.id);
  if (article.updated_at.getTime() !== review.updated_at.getTime()) {
    throw new AppError('The article changed; open it again', 409, 'ARTICLE_CHANGED');
  }
  const missing = ['summary_ar', 'summary_en', 'body_ar', 'body_en', 'author_name'].filter((name) => !article[name]);
  if (!article.sources.length) missing.push('sources');
  if (missing.length) throw new AppError(`Fill in before publishing: ${missing.join(', ')}`, 400, 'ARTICLE_INCOMPLETE');

  const now = new Date().toISOString();
  const data = await setPublished({
    article,
    action: 'PUBLISHED',
    published: {
      ...Object.fromEntries(DRAFT_COLUMNS.map((name) => [name, article[name]])),
      slug: article.slug,
      reviewer_name: review.reviewer_name,
      reviewer_title: review.reviewer_title,
      reviewed_at: review.reviewed_on.toISOString(),
      // The first publication date survives later versions; updated_at is this version's.
      published_at: article.published?.published_at ?? now,
      updated_at: now,
    },
    reviewDueOn: review.review_due_on,
    req,
  });
  return res.json({ data });
}));

admin.post('/:id/withdraw', asyncHandler(async (req, res) => {
  const article = await findArticle(req.params.id);
  if (!article.published) throw new AppError('The article is not published', 400, 'NOT_PUBLISHED');
  return res.json({ data: await setPublished({ article, action: 'WITHDRAWN', published: null, reviewDueOn: null, req }) });
}));

router.use('/admin', admin);

router.get('/', readLimiter, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT published - 'body_ar' - 'body_en' - 'sources' AS article FROM health_articles
     WHERE published IS NOT NULL ORDER BY published_at DESC`
  );
  return res.json({ data: rows.map((row) => row.article) });
}));

router.get('/:slug', readLimiter, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT published FROM health_articles WHERE slug = $1 AND published IS NOT NULL', [req.params.slug]);
  if (!rows[0]) throw new AppError('Article not found', 404, 'NOT_FOUND');
  return res.json({ data: rows[0].published });
}));

module.exports = router;
