/**
 * The messages Curevie sends: to patients, the phone verification code and "we received your order" with the
 * order number and tracking link; to the admin's own number (setting admin.alerts), an alert when a patient asks
 * for help with an ID that was not accepted.
 *
 * Order of channels: the admin's primary WhatsApp (setting whatsapp.primary: QR or OFFICIAL), then the other
 * WhatsApp if it is connected, then SMS when configured, otherwise the "log" driver (nothing leaves the
 * server; the message is written to the log and to outbound_messages).
 *   QR       utils/whatsapp/qr.js        company number linked from the admin by scanning a QR code
 *   OFFICIAL utils/whatsapp/official.js  Meta account; approved templates
 *   SMS      any HTTP gateway that accepts JSON { to, from, text } with a Bearer key: SMS_API_URL,
 *            SMS_API_KEY, SMS_SENDER_ID (adjust sendSms() to the provider chosen)
 * Every attempt is recorded in outbound_messages (QR also records delivered / read receipts).
 */
const pool = require('../config/db');
const { logger } = require('./logger');
const SettingsRepository = require('../repositories/SettingsRepository');
const qr = require('./whatsapp/qr');
const official = require('./whatsapp/official');

const TIMEOUT_MS = 8000;
const settingsRepo = new SettingsRepository(pool);

/** Jordanian numbers in international form without "+": 0791234567 -> 962791234567. */
function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 10) digits = `962${digits.slice(1)}`;
  if (digits.startsWith('7') && digits.length === 9) digits = `962${digits}`;
  return digits;
}

const smsConfigured = () => Boolean(process.env.SMS_API_URL && process.env.SMS_API_KEY);

/** True when a real channel exists, i.e. phone codes can actually reach people. */
function canDeliver() {
  return qr.isConnected() || official.isConnected() || smsConfigured();
}

/** Plain-text messages (QR and SMS). The official account uses its approved templates instead. */
const TEXTS = {
  PHONE_CODE: (p) => `رمز التحقق من كيورفي: ${p.code}\nصالح لمدة 10 دقائق. لا تشارك هذا الرمز مع أحد.`,
  ORDER_TRACKING: (p) => `كيورفي: استلمنا طلبك رقم #${p.reference}.\nتابع طلبك من هنا: ${p.link}`,
  ADMIN_ALERT: (p) => `تنبيه من كيورفي: ${p.name} طلب مساعدة في التحقق من الهوية.\nرقم الهاتف: ${p.phone}\nافتح لوحة الإدارة ثم رسائل التواصل للمراجعة.`,
};
const KINDS = Object.freeze(Object.keys(TEXTS));

function textFor(kind, params) {
  if (!TEXTS[kind]) throw new Error(`UNKNOWN_MESSAGE_KIND ${kind}`);
  return TEXTS[kind](params);
}

async function sendSms(to, kind, params) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(process.env.SMS_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.SMS_API_KEY}` },
      body: JSON.stringify({ to, from: process.env.SMS_SENDER_ID || 'Curevie', text: textFor(kind, params) }),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    return data?.id || data?.message_id || null;
  } finally {
    clearTimeout(timer);
  }
}

async function record(entry) {
  await pool.query(
    `INSERT INTO outbound_messages (kind, channel, provider, recipient, status, provider_message_id, error, case_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [entry.kind, entry.channel, entry.provider || null, entry.recipient, entry.status, entry.providerMessageId || null,
      entry.error ? String(entry.error).slice(0, 1000) : null, entry.caseId || null]
  ).catch((err) => logger.warn('MESSAGE_LOG_FAILED', { message: err.message }));
}

// QR delivery receipts move the logged message forward (never backwards: READ beats DELIVERED).
qr.onReceipt((providerMessageId, status) => {
  pool.query(
    `UPDATE outbound_messages SET status = $2, status_updated_at = NOW()
     WHERE provider_message_id = $1 AND (status = 'SENT' OR (status = 'DELIVERED' AND $2 = 'READ'))`,
    [providerMessageId, status]
  ).catch((err) => logger.warn('MESSAGE_RECEIPT_FAILED', { message: err.message }));
});

async function primaryProvider() {
  const value = await settingsRepo.get('whatsapp.primary').catch(() => null);
  return value?.provider === 'OFFICIAL' ? 'OFFICIAL' : 'QR';
}

/** The channels to try, in order, for one message. */
async function plan(kind, params, to, only) {
  const whatsapp = {
    QR: qr.isConnected() && { channel: 'WHATSAPP', provider: 'QR', run: () => qr.sendText(to, textFor(kind, params)) },
    OFFICIAL: official.isConnected() && { channel: 'WHATSAPP', provider: 'OFFICIAL', run: () => official.send(kind, to, params) },
  };
  if (only) return [whatsapp[only]].filter(Boolean);
  const primary = await primaryProvider();
  const secondary = primary === 'QR' ? 'OFFICIAL' : 'QR';
  return [
    whatsapp[primary],
    whatsapp[secondary],
    smsConfigured() && { channel: 'SMS', provider: null, run: () => sendSms(to, kind, params) },
  ].filter(Boolean);
}

/**
 * Sends one message; never throws. Returns { channel, provider, status } of the attempt that counted.
 * @param {'PHONE_CODE'|'ORDER_TRACKING'|'ADMIN_ALERT'} kind
 * @param {string} phone      any format; normalised here
 * @param {{ code?, reference?, link?, name?, phone? }} params
 * @param {{ caseId?, only?: 'QR'|'OFFICIAL' }} [context]  only: test one WhatsApp channel, no fallback
 */
async function send(kind, phone, params, { caseId, only } = {}) {
  const to = normalizePhone(phone);
  const attempts = await plan(kind, params, to, only);

  for (const attempt of attempts) {
    try {
      const providerMessageId = await attempt.run();
      await record({ kind, channel: attempt.channel, provider: attempt.provider, recipient: to, status: 'SENT', providerMessageId, caseId });
      return { channel: attempt.channel, provider: attempt.provider, status: 'SENT' };
    } catch (err) {
      logger.warn('MESSAGE_SEND_FAILED', { kind, channel: attempt.channel, provider: attempt.provider, message: err.message });
      await record({ kind, channel: attempt.channel, provider: attempt.provider, recipient: to, status: 'FAILED', error: err.message, caseId });
    }
  }

  if (attempts.length) {
    const last = attempts[attempts.length - 1];
    return { channel: last.channel, provider: last.provider, status: 'FAILED' };
  }
  // No channel available: the code itself is never written to the log.
  logger.info('MESSAGE_LOGGED', { kind, to, reference: params.reference, link: params.link });
  await record({ kind, channel: 'LOG', recipient: to, status: 'LOGGED', caseId });
  return { channel: 'LOG', provider: null, status: 'LOGGED' };
}

async function listForCase(caseId) {
  const { rows } = await pool.query(
    `SELECT id, kind, channel, provider, recipient, status, error, created_at, status_updated_at
     FROM outbound_messages WHERE case_id = $1 ORDER BY created_at DESC`,
    [caseId]
  );
  return rows;
}

/** All messages, newest first, for the admin WhatsApp page. */
async function list({ status, kind, provider } = {}, { limit = 20, offset = 0 } = {}) {
  const params = [];
  const where = [];
  const add = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (status) where.push(`m.status = ${add(status)}`);
  if (kind) where.push(`m.kind = ${add(kind)}`);
  if (provider) where.push(provider === 'LOG' ? "m.channel = 'LOG'" : `m.provider = ${add(provider)}`);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const countParams = [...params];
  const [rows, count] = await Promise.all([
    pool.query(
      `SELECT m.id, m.kind, m.channel, m.provider, m.recipient, m.status, m.error, m.created_at, m.status_updated_at,
              m.case_id, c.reference_number AS case_reference_number
       FROM outbound_messages m LEFT JOIN cases c ON c.id = m.case_id
       ${whereSql} ORDER BY m.created_at DESC LIMIT ${add(limit)} OFFSET ${add(offset)}`,
      params
    ),
    pool.query(`SELECT COUNT(*)::int AS total FROM outbound_messages m ${whereSql}`, countParams),
  ]);
  return { data: rows.rows, total: count.rows[0].total };
}

/** Called once on boot: loads the official account and resumes the QR link. */
async function init() {
  await official.init();
  await qr.resumeOnBoot();
}

module.exports = { KINDS, init, send, canDeliver, normalizePhone, listForCase, list, primaryProvider };
