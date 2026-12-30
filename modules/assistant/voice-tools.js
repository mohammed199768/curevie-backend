/**
 * Business tools of the voice assistant (study §6.7), run by the backend for the voice worker. The worker never
 * talks to the database or the existing HTTP routes; every call is re-checked here.
 *
 * - The model never sees catalog or area ids: results carry short refs (S1, P2, A3) mapped in the session draft.
 * - Prices come from the catalog, as in createCase; amounts carry `spoken` words (speech.js), never digits to read.
 * - Proof tokens (phone code, ID photo) stay in the draft and are never returned to the worker or the model.
 * - send_order is the only write that creates an order. It needs the current draft's summary hash (a summary given
 *   and not changed since), the worker's word that the summary was heard, and a clear yes in the visitor's next
 *   answer, judged again here (confirm-gate.js). Then it takes the same path as POST /cases/public.
 */
const crypto = require('crypto');
const Joi = require('joi');
const pool = require('../../config/db');
const SettingsRepository = require('../../repositories/SettingsRepository');
const { AppError } = require('../../middlewares/errorHandler');
const verification = require('../verification/verification.service');
const caseService = require('../cases/case.service');
const { ITEM_CATALOG, MAX_ITEMS_PER_CASE, RECIPIENT_GENDERS, RECIPIENT_AGE_GROUPS } = require('../cases/case.constants');
const messaging = require('../../utils/messaging');
const speech = require('./speech');
const confirmGate = require('./confirm-gate');
const knowledge = require('./knowledge');

const settingsRepo = new SettingsRepository(pool);

const fail = (status, guidance, data = {}) => ({ ok: false, status, guidance, data });
const ok = (data) => ({ ok: true, data });
const money = (value) => Math.round(Number(value) * 1000) / 1000;
const priceView = (amount) => ({ amount: money(amount), spoken: speech.spokenJod(amount) });

async function rules() {
  const [labFee, verificationRules, cliq] = await Promise.all([
    settingsRepo.get('lab.home_visit_fee'),
    verification.requirements(),
    settingsRepo.get('payments.cliq'),
  ]);
  return {
    require_phone: verificationRules.require_phone,
    require_id: verificationRules.require_id,
    lab_home_visit_fee: Number(labFee?.amount ?? 5),
    cliq_available: Boolean(cliq?.enabled && cliq.alias),
  };
}

// Area search words: alef forms are equal.
const searchPattern = (query) => `%${String(query).trim().replace(/[أإآ]/g, 'ا').replace(/[%_]/g, '')}%`;

function addRefs(draft, prefix, rows, toTarget) {
  const refs = { ...(draft.refs || {}) };
  let next = Number(draft.next_ref || 1);
  const out = rows.map((row) => {
    const target = toTarget(row);
    const existing = Object.entries(refs).find(([, value]) => value.type === target.type && value.id === target.id);
    const ref = existing ? existing[0] : `${prefix}${next++}`;
    refs[ref] = target;
    return { ref, row };
  });
  return { draft: { ...draft, refs, next_ref: next }, out };
}

function localizedName(row, language) {
  return (language === 'en' ? row.name_en : row.name_ar) || row.name || row.name_en || row.name_ar;
}

/** Who is ordering: a signed-in patient (with VIP discount) or a guest. */
async function orderer(session) {
  if (!session.patient_id) return null;
  const { rows } = await pool.query(
    'SELECT id, full_name, phone, address, area_id, is_vip, vip_discount, deleted_at FROM patients WHERE id = $1',
    [session.patient_id]
  );
  return rows[0] && !rows[0].deleted_at ? rows[0] : null;
}

/** Prices of the draft's items as createCase would charge them (VIP discount, lab home-visit fee). */
async function quote(draft, patient, labFee) {
  const items = draft.items || [];
  const lines = [];
  for (const type of Object.keys(ITEM_CATALOG)) {
    const ids = items.filter((item) => item.type === type).map((item) => item.id);
    if (!ids.length) continue;
    const { rows } = await pool.query(ITEM_CATALOG[type].sql, [ids]);
    rows.forEach((row) => lines.push({ type, ...row }));
  }
  const discount = patient?.is_vip ? Math.min(Math.max(Number(patient.vip_discount) || 0, 0), 100) : 0;
  const priced = items.map((item) => {
    const row = lines.find((line) => line.type === item.type && line.id === item.id);
    if (!row || row.system_key || !row.is_active || row.coming_soon) return { item, unavailable: true, name: row?.item_name || '' };
    if (row.is_vip_exclusive && !patient?.is_vip) return { item, unavailable: true, name: row.item_name };
    return { item, row, price: money((Number(row.price) * (100 - discount)) / 100) };
  });
  // The fee rule of createCase (applyPartnerRules): lab work without a lab package adds the home-visit fee once.
  // A package is lab work when all its services are lab tests (case.constants SERVICE_KIND_SQL).
  const packageIds = priced.filter((line) => line.row && line.item.type === 'PACKAGE').map((line) => line.item.id);
  let labPackageIds = [];
  if (packageIds.length) {
    const { rows } = await pool.query(
      `SELECT ps.package_id FROM package_services ps JOIN services s ON s.id = ps.service_id
        WHERE ps.package_id = ANY($1::uuid[])
        GROUP BY ps.package_id HAVING COUNT(*) > 0 AND BOOL_AND(s.service_kind = 'LAB')`,
      [packageIds]
    );
    labPackageIds = rows.map((row) => row.package_id);
  }
  const labServices = priced.filter((line) => line.row && line.item.type === 'SERVICE' && line.row.kind === 'LAB');
  const needsFee = labServices.length + labPackageIds.length > 0 && labPackageIds.length === 0 && labFee > 0;
  const subtotal = priced.reduce((sum, line) => sum + (line.price || 0), 0);
  return { priced, subtotal: money(subtotal), fee: needsFee ? money(labFee) : 0, discount };
}

function draftHash(draft) {
  const canonical = {
    items: [...(draft.items || [])].map((i) => `${i.type}:${i.id}`).sort(),
    area_id: draft.area_id || null,
    address: draft.address || null,
    name: draft.name || null,
    phone: draft.phone || null,
    scheduled_for: draft.scheduled_for || null,
    notes: draft.notes || null,
    recipient_gender: draft.recipient_gender || null,
    recipient_age_group: draft.recipient_age_group || null,
    phone_verified: Boolean(draft.phone_token),
    id_document: Boolean(draft.id_document_token),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function areaName(areaId, language) {
  if (!areaId) return null;
  const { rows } = await pool.query('SELECT name_ar, name_en FROM areas WHERE id = $1', [areaId]);
  return rows[0] ? (language === 'en' ? rows[0].name_en : rows[0].name_ar) : null;
}

/**
 * What is still needed before the summary can be given. A signed-in patient verifies once per account (phone and ID
 * photo, on the profile page); the call cannot do that for them, so an unverified account is named here instead of
 * failing at send time.
 */
async function missingFields(draft, patient, rulesNow) {
  const missing = [];
  if (patient && (rulesNow.require_id || rulesNow.require_phone)) {
    const status = await verification.patientStatus(patient.id);
    if ((rulesNow.require_id && !status.id_document_accepted) || (rulesNow.require_phone && !status.phone_verified)) {
      missing.push('account_verification');
    }
  }
  if (!(draft.items || []).length) missing.push('items');
  if (!patient && !draft.name) missing.push('name');
  if (!patient && !draft.phone) missing.push('phone');
  if (!draft.area_id && !patient?.area_id) missing.push('area');
  if (!draft.address && !patient?.address) missing.push('address');
  if (!patient && rulesNow.require_phone && !draft.phone_token) missing.push('phone_code');
  if (!patient && rulesNow.require_id && !draft.id_document_token) missing.push('id_photo');
  return missing;
}

async function draftView(session, draft, patient) {
  const language = session.language === 'en' ? 'en' : 'ar';
  const rulesNow = await rules();
  const q = await quote(draft, patient, rulesNow.lab_home_visit_fee);
  const refOf = (item) => Object.entries(draft.refs || {}).find(([, v]) => v.type === item.type && v.id === item.id)?.[0];
  return {
    items: q.priced.map((line) => ({
      ref: refOf(line.item),
      name: line.row ? line.row.item_name : line.name,
      ...(line.unavailable ? { unavailable: true } : { price: priceView(line.price) }),
    })),
    area: await areaName(draft.area_id || patient?.area_id, language),
    address: draft.address || patient?.address || null,
    name: patient ? patient.full_name : draft.name || null,
    phone: patient ? null : draft.phone ? { local: speech.localPhone(draft.phone), spoken: speech.spokenPhone(draft.phone) } : null,
    scheduled_for: draft.scheduled_for || null,
    notes: draft.notes || null,
    phone_verified: Boolean(draft.phone_token),
    id_photo_received: Boolean(draft.id_document_token),
    missing: await missingFields(draft, patient, rulesNow),
  };
}

// ------------------------------------------------------------------ tools

const schemas = {
  get_booking_rules: Joi.object({}),
  search_services: Joi.object({ query: Joi.string().trim().min(1).max(120).required() }),
  ask_curevie: Joi.object({ question: Joi.string().trim().min(1).max(200).required() }),
  find_area: Joi.object({ query: Joi.string().trim().min(1).max(60).required() }),
  resolve_ref: Joi.object({ ref: Joi.string().pattern(/^[SPA]\d{1,4}$/).required() }),
  update_order: Joi.object({
    add_items: Joi.array().items(Joi.string().pattern(/^[SP]\d{1,4}$/)).max(MAX_ITEMS_PER_CASE),
    remove_items: Joi.array().items(Joi.string().pattern(/^[SP]\d{1,4}$/)).max(MAX_ITEMS_PER_CASE),
    area_ref: Joi.string().pattern(/^A\d{1,4}$/),
    address: Joi.string().trim().min(3).max(500),
    name: Joi.string().trim().min(2).max(100),
    phone: Joi.string().trim().max(30),
    scheduled_for: Joi.date().iso().allow(null),
    notes: Joi.string().trim().max(1000).allow(''),
    recipient_gender: Joi.string().valid(...RECIPIENT_GENDERS).allow(null),
    recipient_age_group: Joi.string().valid(...RECIPIENT_AGE_GROUPS).allow(null),
  }).min(1),
  get_order: Joi.object({}),
  request_phone_code: Joi.object({}),
  check_phone_code: Joi.object({ code: Joi.string().trim().pattern(/^\d{6}$/).required() }),
  set_id_document: Joi.object({ token: Joi.string().uuid().required() }),
  order_summary: Joi.object({}),
  send_order: Joi.object({
    summary_id: Joi.string().hex().length(12).required(),
    summary_heard: Joi.boolean().valid(true).required(),
    yes_text: Joi.string().trim().max(300).required(),
    yes_confidence: Joi.number().min(0).max(1).allow(null),
  }),
};

const handlers = {
  async get_booking_rules() {
    const r = await rules();
    return ok({ ...r, lab_home_visit_fee: priceView(r.lab_home_visit_fee) });
  },

  // Hybrid knowledge search (knowledge.js): the caller's everyday words and their meaning meet the catalog's names.
  async search_services(session, draft, patient, { query }) {
    const language = session.language === 'en' ? 'en' : 'ar';
    const found = await knowledge.search(query, { types: ['SERVICE', 'PACKAGE'], limit: 8 });
    const rows = found.filter((d) => !d.vip || patient?.is_vip).slice(0, 6);
    // Best first; each result gets a ref (S# for a service, P# for a package) the model passes to update_order.
    let next = draft;
    const results = rows.map((row) => {
      // Shown on the site but not orderable yet: no ref, so it can never be added to an order.
      if (row.coming_soon) {
        return {
          name: localizedName({ name_ar: row.name_ar, name_en: row.name_en }, language),
          kind: row.kind,
          coming_soon: true,
          note: 'Not available yet. Say it is coming soon and offer what is available now; never add it to an order.',
        };
      }
      const added = addRefs(next, row.type === 'SERVICE' ? 'S' : 'P', [row], (r) => ({ type: r.type, id: r.id }));
      next = added.draft;
      const [nameAr, nameEn] = [row.name_ar, row.name_en];
      return {
        ref: added.out[0].ref,
        name: localizedName({ name_ar: nameAr, name_en: nameEn }, language),
        kind: row.kind,
        group: row.category ? (row.category.split(' / ')[language === 'en' ? 1 : 0] || row.category) : undefined,
        about: row.description ? row.description.slice(0, 160) : undefined,
        fasting: row.fasting ? true : undefined,
        price: priceView(row.price),
      };
    });
    if (!results.length) {
      return {
        ...fail('NOTHING_FOUND', 'Nothing matched. Ask what exactly they need in other words, or name the closest kinds from "What Curevie offers"; never invent a service.'),
        draft: next,
      };
    }
    return { ...ok({ results }), draft: next };
  },

  // Questions about Curevie itself (how it works, hours, payment, reports, insurance…): the written facts, plus the
  // booking rules' amounts when they are asked about.
  async ask_curevie(session, draft, patient, { question }) {
    const facts = await knowledge.search(question, { types: ['FACT'], limit: 2 });
    const r = await rules();
    return ok({
      answers: facts.map((f) => ({ topic: f.name_ar, text: f.description })),
      rules: {
        lab_home_visit_fee: priceView(r.lab_home_visit_fee),
        cliq_available: r.cliq_available,
        phone_code_required: r.require_phone,
        id_photo_required: r.require_id,
      },
      guidance: facts.length ? 'Answer in your own short words from these texts only.' : 'No written answer: say the team will answer this when they call.',
    });
  },

  async find_area(session, draft, patient, { query }) {
    const language = session.language === 'en' ? 'en' : 'ar';
    const { rows } = await pool.query(
      `SELECT id, name_ar, name_en FROM areas
        WHERE is_active = TRUE
          AND (translate(name_ar, 'أإآ', 'ااا') ILIKE $1 OR name_en ILIKE $1 OR slug ILIKE $1)
        ORDER BY sort_order, name_ar LIMIT 5`,
      [searchPattern(query)]
    );
    if (!rows.length) {
      return fail('AREA_NOT_FOUND', 'No served area matches. Ask for a nearby well-known area, or say the team will check it.');
    }
    const added = addRefs(draft, 'A', rows, (row) => ({ type: 'AREA', id: row.id }));
    return {
      ...ok({ areas: added.out.map(({ ref, row }) => ({ ref, name: language === 'en' ? row.name_en : row.name_ar })) }),
      draft: added.draft,
    };
  },

  // Page mode (brain.js): what a ref from search_services or find_area stands for, for the visitor's screen. The id
  // goes only in `page` (the worker hands it to the booking form and never to the model).
  async resolve_ref(session, draft, patient, { ref }) {
    const language = session.language === 'en' ? 'en' : 'ar';
    const target = (draft.refs || {})[ref];
    if (!target) return fail('UNKNOWN_REF', 'Use only refs returned by search_services or find_area in this conversation.');
    if (target.type === 'AREA') {
      const name = await areaName(target.id, language);
      if (!name) return fail('AREA_NOT_FOUND', 'This area is not served any more. Ask for a nearby area.');
      return { ...ok({ kind: 'AREA', name }), page: { area: { id: target.id, name } } };
    }
    const row = (await knowledge.index()).byKey.get(`${target.type === 'SERVICE' ? 'S' : 'P'}:${target.id}`);
    if (!row || row.coming_soon || (row.vip && !patient?.is_vip)) return fail('NOT_AVAILABLE', 'This is not available. Search again and offer another.');
    const name = localizedName({ name_ar: row.name_ar, name_en: row.name_en }, language);
    const entry = target.type === 'SERVICE'
      ? { type: 'service', id: row.id, name, price: row.price, service_kind: row.kind, requires_fasting: Boolean(row.fasting) }
      : { type: 'package', id: row.id, name, price: row.price, services_count: row.services_count || 0, is_lab: Boolean(row.is_lab) };
    return { ...ok({ kind: row.kind, name, price: priceView(row.price) }), page: { entry } };
  },

  async update_order(session, draft, patient, args) {
    const next = { ...draft, items: [...(draft.items || [])] };
    const refs = draft.refs || {};
    const resolve = (ref, types) => {
      const target = refs[ref];
      if (!target || !types.includes(target.type)) throw new AppError(`Unknown ref ${ref}`, 400, 'UNKNOWN_REF');
      return target;
    };
    try {
      for (const ref of args.add_items || []) {
        const target = resolve(ref, ['SERVICE', 'PACKAGE']);
        if (!next.items.some((i) => i.type === target.type && i.id === target.id)) next.items.push(target);
      }
      for (const ref of args.remove_items || []) {
        const target = resolve(ref, ['SERVICE', 'PACKAGE']);
        next.items = next.items.filter((i) => !(i.type === target.type && i.id === target.id));
      }
      if (args.area_ref) next.area_id = resolve(args.area_ref, ['AREA']).id;
    } catch (err) {
      if (err.code === 'UNKNOWN_REF') {
        return fail('UNKNOWN_REF', 'Use only refs returned by search_services or find_area in this conversation.');
      }
      throw err;
    }
    if (next.items.length > MAX_ITEMS_PER_CASE) return fail('TOO_MANY_ITEMS', `At most ${MAX_ITEMS_PER_CASE} items per order.`);
    if (args.address !== undefined) next.address = args.address;
    if (args.name !== undefined) next.name = args.name;
    if (args.phone !== undefined) {
      const normalized = messaging.normalizePhone(args.phone);
      if (!/^9627[789]\d{7}$/.test(normalized)) {
        return fail('INVALID_PHONE', 'That is not a Jordanian mobile number. Ask for a number that starts with 07, digit by digit.');
      }
      if (normalized !== draft.phone) delete next.phone_token;
      next.phone = normalized;
    }
    if (args.scheduled_for !== undefined) {
      if (args.scheduled_for === null) next.scheduled_for = null;
      else {
        const when = new Date(args.scheduled_for);
        const now = Date.now();
        if (!(when.getTime() > now + 30 * 60 * 1000) || when.getTime() > now + 60 * 24 * 3600 * 1000) {
          return fail('INVALID_TIME', 'The visit time must be at least half an hour from now and within 60 days.');
        }
        next.scheduled_for = when.toISOString();
      }
    }
    if (args.notes !== undefined) next.notes = args.notes || null;
    if (args.recipient_gender !== undefined) next.recipient_gender = args.recipient_gender;
    if (args.recipient_age_group !== undefined) next.recipient_age_group = args.recipient_age_group;
    return { ...ok({ order: await draftView(session, next, patient) }), draft: next };
  },

  async get_order(session, draft, patient) {
    return ok({ order: await draftView(session, draft, patient) });
  },

  async request_phone_code(session, draft, patient) {
    if (patient) return fail('NOT_NEEDED', 'The person is signed in: no phone code is needed.');
    if (!draft.phone) return fail('PHONE_MISSING', 'Ask for their mobile number first and save it with update_order.');
    try {
      const result = await verification.requestPhoneCode(draft.phone, null);
      return ok({
        sent: true,
        channel: result.channel === 'WHATSAPP' || result.channel === 'WHATSAPP_OFFICIAL' ? 'whatsapp' : 'sms',
        to: speech.spokenPhone(draft.phone),
        expires_in_minutes: Math.round(result.expires_in / 60),
      });
    } catch (err) {
      if (err.code === 'TOO_MANY_CODES') return fail('TOO_MANY_CODES', 'Too many codes were sent to this number. Ask them to wait a few minutes.');
      if (err.code === 'CODE_NOT_SENT') return fail('CODE_NOT_SENT', 'The code could not be sent. Offer to try again shortly.');
      throw err;
    }
  },

  async check_phone_code(session, draft, patient, { code }) {
    if (!draft.phone) return fail('PHONE_MISSING', 'Ask for their mobile number first.');
    try {
      const result = await verification.confirmPhoneCode(draft.phone, code, null);
      return { ...ok({ verified: true }), draft: { ...draft, phone_token: result.verification_token } };
    } catch (err) {
      const guidance = {
        INVALID_CODE: 'The code is not correct. Ask them to read it again slowly.',
        CODE_EXPIRED: 'The code expired. Offer to send a new one with request_phone_code.',
        TOO_MANY_ATTEMPTS: 'Too many wrong tries. Offer to send a new code.',
      }[err.code];
      if (guidance) return fail(err.code, guidance);
      throw err;
    }
  },

  async set_id_document(session, draft, patient, { token }) {
    const { rows } = await pool.query(
      `SELECT u.id, c.status AS check_status FROM id_document_uploads u LEFT JOIN id_checks c ON c.upload_id = u.id
        WHERE u.id = $1 AND u.used_at IS NULL AND u.expires_at > NOW()`,
      [token]
    );
    if (!rows[0]) return fail('ID_NOT_FOUND', 'The photo did not arrive. Ask them to try the camera button again.');
    return { ...ok({ received: true }), draft: { ...draft, id_document_token: token } };
  },

  async order_summary(session, draft, patient) {
    const view = await draftView(session, draft, patient);
    if (view.missing.length) {
      return fail('INCOMPLETE', `Still needed before the summary: ${view.missing.join(', ')}.`, { missing: view.missing });
    }
    if (view.items.some((item) => item.unavailable)) {
      return fail('ITEM_UNAVAILABLE', 'An item is no longer available. Tell them and remove it with update_order.');
    }
    const rulesNow = await rules();
    const q = await quote(draft, patient, rulesNow.lab_home_visit_fee);
    const total = money(q.subtotal + q.fee);
    const hash = draftHash(draft);
    return {
      sessionPatch: { summary: { hash, at: new Date().toISOString() } },
      ...ok({
      summary_id: hash.slice(0, 12),
      order: view,
      lab_home_visit_fee: q.fee ? priceView(q.fee) : null,
      total: priceView(total),
      note: 'Read this summary to the person, including the total words, then ask if you should send the order.',
      }),
    };
  },

  async send_order(session, draft, patient, { summary_id: summaryId, yes_text: yesText, yes_confidence: confidence }) {
    if (session.case_id) return fail('ALREADY_SENT', 'An order was already sent in this call. Do not send another.');
    const hash = draftHash(draft);
    if (!session.summary?.hash || session.summary.hash !== hash || hash.slice(0, 12) !== summaryId) {
      return fail('SUMMARY_OUTDATED', 'The order changed after the summary, or no summary was given. Call order_summary, read it, and ask again.');
    }
    const verdict = confirmGate.judge(yesText, typeof confidence === 'number' ? confidence : null);
    if (!verdict.allowed) {
      return fail('CONFIRMATION_UNCLEAR', 'Their answer was not a clear yes, so nothing was sent. Ask once more, clearly, whether to send the order.', { reason: verdict.reason });
    }
    const input = {
      items: draft.items.map(({ type, id }) => ({ type, id })),
      area_id: draft.area_id || patient?.area_id,
      address: draft.address || patient?.address,
      scheduled_for: draft.scheduled_for || null,
      notes: draft.notes || null,
      recipient_gender: draft.recipient_gender || null,
      recipient_age_group: draft.recipient_age_group || null,
      ...(patient ? {} : {
        guest_name: draft.name,
        guest_phone: speech.localPhone(draft.phone),
        phone_verification_token: draft.phone_token,
        id_document_token: draft.id_document_token,
      }),
    };
    let result;
    try {
      result = await caseService.createCase(patient ? { id: patient.id, role: 'PATIENT' } : null, input);
    } catch (err) {
      if (err instanceof AppError && err.statusCode < 500) {
        return fail(err.code || 'ORDER_REFUSED', `The order was not sent: ${err.message}. Explain simply and offer to finish on the screen.`);
      }
      throw err;
    }
    const caseId = patient ? result.id : result.case?.id;
    const reference = patient ? result.reference_number : result.case?.reference_number;
    const site = (process.env.PUBLIC_SITE_URL || 'https://www.curevie.net').replace(/\/$/, '');
    const locale = session.language === 'en' ? 'en' : 'ar';
    const trackUrl = patient ? `${site}/${locale}/requests/${caseId}` : `${site}/${locale}/track/${result.tracking_token}`;
    return {
      sessionPatch: { case_id: caseId },
      ...ok({
        sent: true,
        reference_spoken: reference ? String(reference).split('').join(' ') : null,
        message: 'The order was sent. A tracking link was also sent to their phone. The team will contact them to confirm the visit.',
      }),
      // For the page only (shown on screen by the worker), never spoken.
      page: { reference, track_url: trackUrl },
      draft: { ...draft, phone_token: undefined, id_document_token: undefined },
    };
  },
};

const TOOL_NAMES = Object.keys(handlers);

/**
 * Runs one tool for a claimed, active session. Returns the result for the worker; the draft is saved in the same
 * transaction as the row lock, so two calls of one session never interleave.
 */
async function runTool(sessionId, name, args) {
  if (!handlers[name]) throw new AppError('Unknown tool', 404, 'UNKNOWN_TOOL');
  const { error, value } = schemas[name].validate(args || {}, { stripUnknown: true });
  if (error) return fail('INVALID_ARGUMENTS', error.details.map((d) => d.message).join('; '));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, status, claimed_at, patient_id, language, page, draft, summary, case_id
         FROM assistant_sessions WHERE id = $1 FOR UPDATE`,
      [sessionId]
    );
    const session = rows[0];
    if (!session) throw new AppError('Session not found', 404, 'NOT_FOUND');
    if (session.status !== 'ACTIVE' || !session.claimed_at) throw new AppError('Session is not active', 409, 'SESSION_NOT_ACTIVE');
    const patient = await orderer(session);
    // The handlers use the pool for reads and createCase opens its own transaction; this row lock serialises the
    // session's tool calls.
    const result = await handlers[name](session, session.draft || {}, patient, value);
    const { draft, sessionPatch = {}, ...response } = result;
    await client.query(
      `UPDATE assistant_sessions
          SET tool_calls = tool_calls + 1, draft = COALESCE($2::jsonb, draft),
              summary = COALESCE($3::jsonb, summary), case_id = COALESCE($4::uuid, case_id)
        WHERE id = $1`,
      [
        sessionId,
        draft ? JSON.stringify(draft) : null,
        sessionPatch.summary ? JSON.stringify(sessionPatch.summary) : null,
        sessionPatch.case_id || null,
      ]
    );
    await client.query('COMMIT');
    return response;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { runTool, TOOL_NAMES, draftHash, rules };
