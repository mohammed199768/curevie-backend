/**
 * Automatic ID document checks (table id_checks), "contact the admin" for a failed check, and the admin's
 * manual approval. The reading itself is utils/idcheck.js; the decision rules are id-check.rules.js.
 */
const pool = require('../../config/db');
const SettingsRepository = require('../../repositories/SettingsRepository');
const { AppError } = require('../../middlewares/errorHandler');
const idcheck = require('../../utils/idcheck');
const messaging = require('../../utils/messaging');
const { t } = require('../../utils/i18n/ar');
const notificationService = require('../notifications/notification.service');
const { ID_CHECK_STATUS, isAccepted, evaluate } = require('./id-check.rules');

const settingsRepo = new SettingsRepository(pool);

const DOCUMENT_COLUMNS = ['document_type', 'document_number', 'national_number', 'surname', 'given_names',
  'nationality', 'issuing_state', 'birth_date', 'expiry_date', 'sex'];
// Dates as text: a DATE read into a JS Date would shift with the server's time zone.
const CHECK_SELECT = `c.id, c.status, c.reasons, c.patient_id, c.upload_id, c.document_type, c.document_number,
  c.national_number, c.surname, c.given_names, c.nationality, c.issuing_state,
  to_char(c.birth_date, 'YYYY-MM-DD') AS birth_date, to_char(c.expiry_date, 'YYYY-MM-DD') AS expiry_date, c.sex,
  c.contact_requested_at, c.reviewed_at, c.created_at`;

/** Reads and judges one ID photo. Never throws for a bad photo: that is a FAILED result. */
async function runCheck(buffer, expected) {
  const read = await idcheck.readMrz(buffer);
  if (!read.available) return { status: ID_CHECK_STATUS.UNCHECKED, reasons: [], document: null };
  const parsed = read.found ? await idcheck.parseMrz(read.lines) : null;
  return evaluate(parsed, expected);
}

/** Stores a check result for a patient or a guest upload; returns the new row id. */
async function insertCheck(db, result, { patientId = null, uploadId = null }) {
  const document = result.document || {};
  const values = DOCUMENT_COLUMNS.map((column) => document[column] ?? null);
  const { rows } = await db.query(
    `INSERT INTO id_checks (status, reasons, patient_id, upload_id, ${DOCUMENT_COLUMNS.join(', ')})
     VALUES ($1, $2::jsonb, $3, $4, ${DOCUMENT_COLUMNS.map((_, i) => `$${i + 5}`).join(', ')})
     RETURNING id`,
    [result.status, JSON.stringify(result.reasons || []), patientId, uploadId, ...values]
  );
  return rows[0].id;
}

/** What the patient may see about their own check. */
function patientView(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    reasons: row.reasons || [],
    contact_requested: Boolean(row.contact_requested_at),
    document: row.document_type ? {
      document_type: row.document_type,
      given_names: row.given_names,
      surname: row.surname,
      expiry_date: row.expiry_date,
    } : null,
  };
}

/** Everything the admin sees (the photo itself is served by GET /verification/id-checks/:id/document). */
function adminView(row) {
  if (!row) return null;
  const view = {
    id: row.id,
    status: row.status,
    reasons: row.reasons || [],
    contact_requested_at: row.contact_requested_at,
    reviewed_at: row.reviewed_at,
    created_at: row.created_at,
    document_path: `/verification/id-checks/${row.id}/document`,
  };
  for (const column of DOCUMENT_COLUMNS) view[column] = row[column] ?? null;
  return view;
}

async function getCheck(id, db = pool) {
  const { rows } = await db.query(`SELECT ${CHECK_SELECT} FROM id_checks c WHERE c.id = $1`, [id]);
  return rows[0] || null;
}

/** Several checks in one query (empty input → no query). */
async function getChecks(ids, db = pool) {
  if (!ids.length) return [];
  const { rows } = await db.query(`SELECT ${CHECK_SELECT} FROM id_checks c WHERE c.id = ANY($1::uuid[])`, [ids]);
  return rows;
}

async function latestPatientCheck(patientId, db = pool) {
  const { rows } = await db.query(
    `SELECT ${CHECK_SELECT} FROM id_checks c WHERE c.patient_id = $1 ORDER BY c.created_at DESC LIMIT 1`,
    [patientId]
  );
  return rows[0] || null;
}

async function uploadCheck(uploadId, db = pool) {
  const { rows } = await db.query(`SELECT ${CHECK_SELECT} FROM id_checks c WHERE c.upload_id = $1`, [uploadId]);
  return rows[0] || null;
}

const reasonsText = (reasons) => (reasons || [])
  .map((reason) => t(`notifications.id_check.reasons.${reason}`))
  .join('، ') || '-';

/** Sends the admin's WhatsApp alert when an admin number is set (never throws). */
async function alertAdminByWhatsApp(name, phone) {
  const setting = await settingsRepo.get('admin.alerts').catch(() => null);
  if (!setting?.whatsapp_phone) return null;
  return messaging.send('ADMIN_ALERT', setting.whatsapp_phone, { name, phone });
}

/**
 * "Contact the admin" for a failed check: once per check. Lands in the admin's contact messages, notifies every
 * admin (bell + push) and sends a WhatsApp alert to the admin number.
 * @returns {{ sent: boolean, already_sent: boolean }}
 */
async function contactAdmin({ user, idDocumentToken, name, phone, note }) {
  let check;
  let contact;
  if (user?.role === 'PATIENT') {
    const { rows } = await pool.query('SELECT full_name, phone FROM patients WHERE id = $1', [user.id]);
    if (!rows[0]) throw new AppError('Patient account not found', 404, 'NOT_FOUND');
    check = await latestPatientCheck(user.id);
    contact = { name: rows[0].full_name, phone: rows[0].phone };
  } else {
    if (!idDocumentToken) throw new AppError('Upload the ID document first', 400, 'ID_CHECK_NOT_FOUND');
    check = await uploadCheck(idDocumentToken);
    contact = { name, phone };
  }
  if (!check) throw new AppError('Upload the ID document first', 404, 'ID_CHECK_NOT_FOUND');
  if (check.status !== ID_CHECK_STATUS.FAILED) {
    throw new AppError('This ID does not need the admin', 409, 'ID_CHECK_NOT_FAILED');
  }

  const client = await pool.connect();
  let messageId;
  try {
    await client.query('BEGIN');
    // Claims the request atomically: a double click or a second tab cannot send it twice.
    const claimed = await client.query(
      'UPDATE id_checks SET contact_requested_at = NOW() WHERE id = $1 AND contact_requested_at IS NULL RETURNING id',
      [check.id]
    );
    if (!claimed.rowCount) {
      await client.query('ROLLBACK');
      return { sent: false, already_sent: true };
    }
    const noteText = note ? `\n${note}` : '';
    const { rows } = await client.query(
      `INSERT INTO contact_messages (name, email, phone, message, source, id_check_id)
       VALUES ($1, NULL, $2, $3, 'ID_CHECK', $4) RETURNING id`,
      [String(contact.name || '').slice(0, 150), contact.phone || null,
        t('notifications.id_check.contact_message', { reasons: reasonsText(check.reasons), note: noteText }), check.id]
    );
    messageId = rows[0].id;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  notificationService.notifySafely('id_check_help', () => notificationService.notifyAdmins({
    type: 'ID_CHECK_HELP',
    title: t('notifications.id_check.help_title', { name: contact.name }),
    body: t('notifications.id_check.help_body', { reasons: reasonsText(check.reasons), phone: contact.phone || '-' }),
    data: { contact_message_id: messageId, id_check_id: check.id },
  }));
  notificationService.notifySafely('id_check_whatsapp', () => alertAdminByWhatsApp(contact.name, contact.phone || '-'));
  return { sent: true, already_sent: false };
}

/** The admin accepts a failed check by hand; the patient (or guest, with the same upload) can then order. */
async function approve(checkId, adminId) {
  const { rows } = await pool.query(
    `UPDATE id_checks SET status = 'APPROVED', reviewed_by = $2, reviewed_at = NOW()
     WHERE id = $1 AND status = 'FAILED' RETURNING id`,
    [checkId, adminId]
  );
  if (!rows[0]) {
    const existing = await getCheck(checkId);
    if (!existing) throw new AppError('ID check not found', 404, 'NOT_FOUND');
    throw new AppError('Only an ID that was not accepted can be approved', 409, 'ID_CHECK_NOT_FAILED');
  }
  return adminView(await getCheck(checkId));
}

/** The stored file a check was made on (null once the patient replaced it with a newer upload). */
async function documentFor(checkId) {
  const check = await getCheck(checkId);
  if (!check) return null;
  if (check.upload_id) {
    const { rows } = await pool.query(
      'SELECT file_key AS key, file_name AS name, file_mime AS mime FROM id_document_uploads WHERE id = $1',
      [check.upload_id]
    );
    return rows[0] || null;
  }
  const latest = await latestPatientCheck(check.patient_id);
  if (latest?.id !== check.id) return null;
  const { rows } = await pool.query(
    'SELECT id_document_key AS key, id_document_name AS name, id_document_mime AS mime FROM patients WHERE id = $1',
    [check.patient_id]
  );
  return rows[0] || null;
}

module.exports = {
  runCheck,
  insertCheck,
  patientView,
  adminView,
  getCheck,
  getChecks,
  latestPatientCheck,
  uploadCheck,
  contactAdmin,
  approve,
  documentFor,
  isAccepted,
};
