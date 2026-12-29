/**
 * Identity document and phone verification before ordering (setting "verification").
 *
 * Registered patients verify once: the ID and the verified phone stay on the account for every later
 * order (a new profile phone needs a new code). Guests verify on every order: they upload the ID first
 * (id_document_token) and confirm a code sent to their phone (verification_token), then order.
 *
 * Every uploaded ID is checked automatically (id-check.service.js). Ordering needs an ID whose check is
 * VERIFIED, APPROVED (by an admin) or UNCHECKED (reader unavailable). Patients who uploaded before checks
 * existed have no check row and keep ordering as before.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('../../config/db');
const SettingsRepository = require('../../repositories/SettingsRepository');
const { AppError } = require('../../middlewares/errorHandler');
const { savePrivateFile, deleteStoredFile } = require('../../utils/storage');
const messaging = require('../../utils/messaging');
const idChecks = require('./id-check.service');

const settingsRepo = new SettingsRepository(pool);

const CODE_TTL_SECONDS = 10 * 60;
const CODES_PER_WINDOW = 3; // per phone, per CODE_TTL window
const MAX_ATTEMPTS = 5;
const TOKEN_TTL_SECONDS = 30 * 60;
const TOKEN_AUDIENCE = 'phone-verification';
const GUEST_ID_TTL_HOURS = 24;
// An ID photo a guest uploaded and never ordered with is deleted this long after it expired.
const GUEST_ID_PURGE_AFTER_HOURS = 24;
// Guest uploads still waiting for an order, across all visitors. Beyond this no new guest upload is taken,
// so anonymous uploads can never fill the disk whatever addresses they come from.
const GUEST_ID_PENDING_MAX = Number.parseInt(process.env.GUEST_ID_UPLOADS_PENDING_MAX, 10) > 0
  ? Number.parseInt(process.env.GUEST_ID_UPLOADS_PENDING_MAX, 10)
  : 500;
const JORDAN_MOBILE = /^9627\d{8}$/;
// The ID must be a photo: the automatic check reads images only.
const ID_PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

// Phone proofs are signed with a key of their own, derived from the app secret, so a proof can never be
// read as a session token and a session token can never be read as a proof.
const proofKey = () => crypto.createHmac('sha256', process.env.JWT_SECRET).update('curevie:phone-verification-token:v1').digest();

const hashCode = (phone, code) => crypto.createHash('sha256').update(`${phone}:${code}:${process.env.JWT_SECRET}`).digest('hex');

async function requirements() {
  const value = await settingsRepo.get('verification');
  return { require_id: value?.require_id !== false, require_phone: Boolean(value?.require_phone) };
}

function jordanMobile(phone) {
  const normalized = messaging.normalizePhone(phone);
  if (!JORDAN_MOBILE.test(normalized)) {
    throw new AppError('Enter a Jordanian mobile number, e.g. 0791234567', 400, 'INVALID_PHONE');
  }
  return normalized;
}

/** Sends a 6-digit code to the phone. In development (no provider) the code is returned for testing. */
async function requestPhoneCode(phone, ip) {
  const normalized = jordanMobile(phone);
  const { rows: recent } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM phone_verifications
     WHERE phone = $1 AND created_at > NOW() - ($2::int * INTERVAL '1 second')`,
    [normalized, CODE_TTL_SECONDS]
  );
  if (recent[0].count >= CODES_PER_WINDOW) {
    throw new AppError('Too many codes were requested for this number. Try again in a few minutes.', 429, 'TOO_MANY_CODES');
  }

  const code = String(crypto.randomInt(100000, 1000000));
  await pool.query(
    `INSERT INTO phone_verifications (phone, code_hash, expires_at, ip)
     VALUES ($1, $2, NOW() + ($3::int * INTERVAL '1 second'), $4)`,
    [normalized, hashCode(normalized, code), CODE_TTL_SECONDS, ip || null]
  );
  const delivery = await messaging.send('PHONE_CODE', normalized, { code });
  if (delivery.status === 'FAILED') {
    throw new AppError('The code could not be sent. Try again shortly.', 502, 'CODE_NOT_SENT');
  }
  return {
    expires_in: CODE_TTL_SECONDS,
    channel: delivery.channel,
    // Only when nothing can deliver messages and this is not production: lets the flow be tested.
    ...(delivery.channel === 'LOG' && process.env.NODE_ENV !== 'production' ? { dev_code: code } : {}),
  };
}

/**
 * Checks the code. Returns a short-lived token proving the phone (used by guest orders); for a
 * logged-in patient whose profile phone matches, the account is marked as phone-verified.
 */
async function confirmPhoneCode(phone, code, user) {
  const normalized = jordanMobile(phone);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM phone_verifications
       WHERE phone = $1 AND verified_at IS NULL AND expires_at > NOW()
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [normalized]
    );
    const row = rows[0];
    if (!row) throw new AppError('The code expired. Ask for a new one.', 400, 'CODE_EXPIRED');
    if (row.attempts >= MAX_ATTEMPTS) throw new AppError('Too many wrong attempts. Ask for a new code.', 429, 'TOO_MANY_ATTEMPTS');

    const matches = crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(hashCode(normalized, String(code))));
    if (!matches) {
      await client.query('UPDATE phone_verifications SET attempts = attempts + 1 WHERE id = $1', [row.id]);
      await client.query('COMMIT');
      throw new AppError('The code is not correct', 400, 'INVALID_CODE');
    }
    await client.query('UPDATE phone_verifications SET verified_at = NOW() WHERE id = $1', [row.id]);

    let accountVerified = false;
    if (user?.role === 'PATIENT') {
      const { rows: patients } = await client.query('SELECT phone FROM patients WHERE id = $1', [user.id]);
      if (patients[0] && messaging.normalizePhone(patients[0].phone) === normalized) {
        await client.query(
          'UPDATE patients SET phone_verified_at = NOW(), phone_verified_number = $2, updated_at = NOW() WHERE id = $1',
          [user.id, normalized]
        );
        accountVerified = true;
      }
    }
    await client.query('COMMIT');
    return {
      verification_token: jwt.sign({ phone: normalized }, proofKey(), {
        algorithm: 'HS256',
        expiresIn: TOKEN_TTL_SECONDS,
        audience: TOKEN_AUDIENCE,
      }),
      expires_in: TOKEN_TTL_SECONDS,
      account_verified: accountVerified,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** True when the token proves this phone number. */
function phoneTokenMatches(token, phone) {
  if (!token) return false;
  try {
    const payload = jwt.verify(token, proofKey(), { audience: TOKEN_AUDIENCE, algorithms: ['HS256'] });
    return payload.phone === messaging.normalizePhone(phone);
  } catch (_) {
    return false;
  }
}

/** What the uploaded ID is compared with: the patient's account, or (guests) the name given and adulthood. */
async function expectedFor(user, guestName) {
  if (user?.role !== 'PATIENT') return { name: guestName || null, requireAdult: true };
  const { rows } = await pool.query(
    `SELECT full_name, gender, to_char(date_of_birth, 'YYYY-MM-DD') AS date_of_birth FROM patients WHERE id = $1`,
    [user.id]
  );
  if (!rows[0]) throw new AppError('Patient account not found', 404, 'NOT_FOUND');
  return { name: rows[0].full_name, sex: rows[0].gender, birthDate: rows[0].date_of_birth };
}

/**
 * Checks and stores an ID photo: on the patient's account, or as a guest upload claimed by the next order.
 * The file is kept even when the check fails, so the admin can look at it if the patient asks for help.
 */
async function saveIdDocument(user, file, { guestName } = {}) {
  if (!ID_PHOTO_TYPES.has(file.mimetype)) {
    throw new AppError('Upload a photo of the ID (JPG, PNG or WebP)', 400, 'ID_PHOTO_REQUIRED');
  }
  // Read before any write: the reader can take a moment and must not hold a database connection.
  const result = await idChecks.runCheck(file.buffer, await expectedFor(user, guestName));
  const key = await savePrivateFile(file.buffer, { folder: 'id-documents', mimeType: file.mimetype });
  const name = String(file.originalname || '').slice(0, 255);
  const client = await pool.connect();
  let oldKey = null;
  try {
    await client.query('BEGIN');
    let response;
    if (user?.role === 'PATIENT') {
      const { rows } = await client.query(
        `UPDATE patients p
         SET id_document_key = $2, id_document_name = $3, id_document_mime = $4, id_document_uploaded_at = NOW(),
             updated_at = NOW()
         FROM (SELECT id, id_document_key AS old_key FROM patients WHERE id = $1 FOR UPDATE) old
         WHERE p.id = old.id
         RETURNING p.id_document_uploaded_at, old.old_key`,
        [user.id, key, name, file.mimetype]
      );
      if (!rows[0]) throw new AppError('Patient account not found', 404, 'NOT_FOUND');
      oldKey = rows[0].old_key;
      const checkId = await idChecks.insertCheck(client, result, { patientId: user.id });
      response = { uploaded_at: rows[0].id_document_uploaded_at, checkId };
    } else {
      const { rows } = await client.query(
        `INSERT INTO id_document_uploads (file_key, file_name, file_mime, expires_at)
         VALUES ($1, $2, $3, NOW() + ($4::int * INTERVAL '1 hour')) RETURNING id, expires_at`,
        [key, name, file.mimetype, GUEST_ID_TTL_HOURS]
      );
      const checkId = await idChecks.insertCheck(client, result, { uploadId: rows[0].id });
      response = { id_document_token: rows[0].id, expires_at: rows[0].expires_at, checkId };
    }
    await client.query('COMMIT');
    if (oldKey) await deleteStoredFile(oldKey).catch(() => {});
    const { checkId, ...data } = response;
    return { ...data, id_check: idChecks.patientView(await idChecks.getCheck(checkId)) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    await deleteStoredFile(key).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Refuses a new guest upload while too many unused ones are waiting (checked before the file is read). */
async function assertGuestUploadCapacity() {
  const { rows } = await pool.query(
    'SELECT COUNT(*)::int AS pending FROM id_document_uploads WHERE used_at IS NULL AND expires_at > NOW()'
  );
  if (rows[0].pending >= GUEST_ID_PENDING_MAX) {
    throw new AppError('Uploads are busy right now. Please try again in a few minutes.', 503, 'UPLOADS_BUSY');
  }
}

/**
 * Deletes guest ID photos that were never used for an order, a day after they expired: the row (its check goes
 * with it) and the file. Photos attached to an order or to an account are never touched. Returns how many.
 */
async function purgeExpiredGuestUploads() {
  const { rows } = await pool.query(
    `DELETE FROM id_document_uploads
     WHERE used_at IS NULL AND case_id IS NULL AND expires_at < NOW() - ($1::int * INTERVAL '1 hour')
     RETURNING file_key`,
    [GUEST_ID_PURGE_AFTER_HOURS]
  );
  await Promise.all(rows.map((row) => deleteStoredFile(row.file_key).catch(() => {})));
  return rows.length;
}

const idNotAccepted = () => new AppError('The ID was not accepted', 403, 'VERIFICATION_REQUIRED',
  { missing: ['id_document'], id_check: 'FAILED' });

/**
 * Moves a guest's ID upload onto their new order (inside the order's transaction). When the ID is required,
 * an upload whose check failed (and was not approved by an admin) cannot be used.
 */
async function claimGuestIdDocument(client, token, caseId, { mustBeAccepted }) {
  if (!token) return null;
  const { rows } = await client.query(
    `SELECT u.id, u.file_key, u.file_name, u.file_mime, c.id AS check_id, c.status AS check_status
     FROM id_document_uploads u LEFT JOIN id_checks c ON c.upload_id = u.id
     WHERE u.id = $1 AND u.used_at IS NULL AND u.expires_at > NOW()
     FOR UPDATE OF u`,
    [token]
  );
  const upload = rows[0];
  if (!upload) throw new AppError('Upload the ID document again', 400, 'ID_DOCUMENT_EXPIRED', { missing: ['id_document'] });
  if (mustBeAccepted && upload.check_id && !idChecks.isAccepted(upload.check_status)) throw idNotAccepted();
  await client.query('UPDATE id_document_uploads SET used_at = NOW(), case_id = $2 WHERE id = $1', [upload.id, caseId]);
  await client.query(
    `UPDATE cases SET guest_id_document_key = $2, guest_id_document_name = $3, guest_id_document_mime = $4,
       guest_id_check_id = $5
     WHERE id = $1`,
    [caseId, upload.file_key, upload.file_name, upload.file_mime, upload.check_id]
  );
  return upload;
}

async function patientStatus(patientId, db = pool) {
  const [{ rows }, check] = await Promise.all([
    db.query(
      'SELECT phone, phone_verified_at, phone_verified_number, id_document_key, id_document_uploaded_at FROM patients WHERE id = $1',
      [patientId]
    ),
    idChecks.latestPatientCheck(patientId, db),
  ]);
  const patient = rows[0];
  if (!patient) throw new AppError('Patient account not found', 404, 'NOT_FOUND');
  const uploaded = Boolean(patient.id_document_key);
  return {
    // Uploaded, and either accepted by the check or uploaded before checks existed (no check row).
    id_document_accepted: uploaded && (!check || idChecks.isAccepted(check.status)),
    id_check: uploaded ? idChecks.patientView(check) : null,
    phone: patient.phone,
    phone_verified: Boolean(patient.phone_verified_at)
      && patient.phone_verified_number === messaging.normalizePhone(patient.phone),
    id_document_uploaded: Boolean(patient.id_document_key),
    id_document_uploaded_at: patient.id_document_uploaded_at,
  };
}

/** Throws 403 VERIFICATION_REQUIRED (details.missing) when a patient cannot order yet. */
async function assertPatientCanOrder(client, patientId) {
  const [rules, status] = await Promise.all([requirements(), patientStatus(patientId, client)]);
  const missing = [];
  if (rules.require_id && !status.id_document_accepted) missing.push('id_document');
  if (rules.require_phone && !status.phone_verified) missing.push('phone');
  if (missing.length) {
    throw new AppError('Verify your identity before ordering', 403, 'VERIFICATION_REQUIRED', { missing });
  }
}

/** Checks and applies a guest's verification for a new order (inside the order's transaction). */
async function applyGuestVerification(client, caseId, { guestPhone, phoneToken, idDocumentToken }) {
  const rules = await requirements();
  const missing = [];
  const phoneOk = phoneTokenMatches(phoneToken, guestPhone);
  if (rules.require_phone && !phoneOk) missing.push('phone');
  // The ID is not asked for before the order any more: the guest sends it from the tracking page afterwards
  // (saveGuestOrderIdDocument). A token from an older page that still uploads first is honoured.
  if (missing.length) {
    throw new AppError('Verify your identity before ordering', 403, 'VERIFICATION_REQUIRED', { missing });
  }
  if (idDocumentToken) await claimGuestIdDocument(client, idDocumentToken, caseId, { mustBeAccepted: rules.require_id });
  if (phoneOk) await client.query('UPDATE cases SET guest_phone_verified_at = NOW() WHERE id = $1', [caseId]);
}

// ---------------------------------------------------------------------------------------------------------
// ID photo for a guest order that already exists (sent from the tracking page)
// ---------------------------------------------------------------------------------------------------------

/** What the tracking page may know about the order's ID: needed or not, sent or not, the check's verdict. */
async function guestOrderIdentity(caseRow) {
  const rules = await requirements();
  const uploaded = Boolean(caseRow.guest_has_id_document ?? caseRow.guest_id_document_key);
  const check = uploaded && caseRow.guest_id_check_id ? await idChecks.getCheck(caseRow.guest_id_check_id) : null;
  const view = check ? idChecks.patientView(check) : null;
  return {
    id_required: rules.require_id,
    id_uploaded: uploaded,
    // Sent, and either accepted by the check or sent before checks existed (no check row).
    id_accepted: uploaded && (!check || idChecks.isAccepted(check.status)),
    // The tracking link can be opened by whoever holds it: the names read from the document stay out.
    id_check: view ? { ...view, document: null } : null,
  };
}

async function readGuestOrder(db, caseId, lock = false) {
  const { rows } = await db.query(
    `SELECT id, patient_id, status, guest_name, guest_phone, guest_id_document_key, guest_id_check_id
     FROM cases WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [caseId]
  );
  const order = rows[0];
  if (!order || order.patient_id) throw new AppError('Order not found', 404, 'NOT_FOUND');
  return order;
}

async function assertOrderAwaitsId(db, order) {
  if (order.status === 'CANCELLED') throw new AppError('This order was cancelled', 409, 'ORDER_CANCELLED');
  if (!order.guest_id_document_key) return;
  const check = order.guest_id_check_id ? await idChecks.getCheck(order.guest_id_check_id, db) : null;
  if (!check || idChecks.isAccepted(check.status)) {
    throw new AppError('The ID for this order was already received', 409, 'ID_ALREADY_ACCEPTED');
  }
}

/** Throws unless this guest order can still take an ID photo (none yet, or one the check refused). */
async function assertGuestOrderAwaitsId(caseId) {
  await assertOrderAwaitsId(pool, await readGuestOrder(pool, caseId));
}

/**
 * Checks the photo against the name on the order and attaches it to the order. A photo the check refused can be
 * replaced; the refused one is deleted unless the guest already asked the admin to look at it.
 * @returns {{ identity: object, case_status: string }}
 */
async function saveGuestOrderIdDocument(caseId, file) {
  if (!ID_PHOTO_TYPES.has(file.mimetype)) {
    throw new AppError('Upload a photo of the ID (JPG, PNG or WebP)', 400, 'ID_PHOTO_REQUIRED');
  }
  const before = await readGuestOrder(pool, caseId);
  await assertOrderAwaitsId(pool, before);
  // Read before any write: the reader can take a moment and must not hold a database connection.
  const result = await idChecks.runCheck(file.buffer, { name: before.guest_name || null, requireAdult: true });
  const key = await savePrivateFile(file.buffer, { folder: 'id-documents', mimeType: file.mimetype });
  const client = await pool.connect();
  let replaced = [];
  try {
    await client.query('BEGIN');
    const order = await readGuestOrder(client, caseId, true);
    await assertOrderAwaitsId(client, order);
    const { rows: previous } = await client.query(
      `SELECT u.id, u.file_key, c.contact_requested_at
       FROM id_document_uploads u LEFT JOIN id_checks c ON c.upload_id = u.id
       WHERE u.case_id = $1`,
      [caseId]
    );
    const { rows } = await client.query(
      `INSERT INTO id_document_uploads (file_key, file_name, file_mime, expires_at, used_at, case_id)
       VALUES ($1, $2, $3, NOW(), NOW(), $4) RETURNING id`,
      [key, String(file.originalname || '').slice(0, 255), file.mimetype, caseId]
    );
    const checkId = await idChecks.insertCheck(client, result, { uploadId: rows[0].id });
    await client.query(
      `UPDATE cases SET guest_id_document_key = $2, guest_id_document_name = $3, guest_id_document_mime = $4,
         guest_id_check_id = $5, updated_at = NOW()
       WHERE id = $1`,
      [caseId, key, String(file.originalname || '').slice(0, 255), file.mimetype, checkId]
    );
    replaced = previous.filter((row) => !row.contact_requested_at);
    if (replaced.length) {
      await client.query('DELETE FROM id_document_uploads WHERE id = ANY($1::uuid[])', [replaced.map((row) => row.id)]);
    }
    await client.query('COMMIT');
    await Promise.all(replaced.map((row) => deleteStoredFile(row.file_key).catch(() => {})));
    const check = await idChecks.getCheck(checkId);
    const view = idChecks.patientView(check);
    return {
      case_status: order.status,
      identity: {
        id_required: (await requirements()).require_id,
        id_uploaded: true,
        id_accepted: idChecks.isAccepted(check.status),
        id_check: { ...view, document: null },
      },
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    await deleteStoredFile(key).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** "Contact the admin" for the order's refused ID, with the name and phone already on the order. */
async function requestGuestOrderIdHelp(caseId, note) {
  const order = await readGuestOrder(pool, caseId);
  const { rows } = await pool.query('SELECT upload_id FROM id_checks WHERE id = $1', [order.guest_id_check_id]);
  if (!rows[0]?.upload_id) throw new AppError('Upload the ID document first', 404, 'ID_CHECK_NOT_FOUND');
  return idChecks.contactAdmin({
    user: null, idDocumentToken: rows[0].upload_id, name: order.guest_name, phone: order.guest_phone, note,
  });
}

module.exports = {
  requirements,
  guestOrderIdentity,
  assertGuestOrderAwaitsId,
  saveGuestOrderIdDocument,
  requestGuestOrderIdHelp,
  jordanMobile,
  requestPhoneCode,
  confirmPhoneCode,
  phoneTokenMatches,
  saveIdDocument,
  assertGuestUploadCapacity,
  purgeExpiredGuestUploads,
  patientStatus,
  assertPatientCanOrder,
  applyGuestVerification,
};
