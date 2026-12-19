/**
 * Patient accounts that are just a phone number: made in one tap from a guest order, signed in with a
 * one-time code (WhatsApp, then SMS). No email and no password, so nothing has to be typed or remembered.
 *
 *   sendOrderAccountCode   code to the phone of a guest order (the phone itself is never sent to the browser)
 *   createAccountFromOrder the order's name, phone, area and address become an account; a verified phone and
 *                          an accepted ID carry over; the order moves onto the account; a session starts
 *   phoneLogin             a code sent to the phone signs the patient in
 *
 * Phone proof: a code confirmed here, or (only when a brand new account is made) the phone check the guest
 * passed while ordering, if it was within the last ORDER_PROOF_MINUTES. Adding an order to an account that
 * already exists always needs a fresh code, because it opens that account's history.
 */
const pool = require('../../config/db');
const { AppError } = require('../../middlewares/errorHandler');
const { readStoredFile, savePrivateFile, deleteStoredFile } = require('../../utils/storage');
const { logger } = require('../../utils/logger');
const verification = require('../verification/verification.service');
const idChecks = require('../verification/id-check.service');
const caseService = require('../cases/case.service');

const ORDER_PROOF_MINUTES = 30;
const NAME_MAX = 100;
const ID_CHECK_COPY_COLUMNS = ['status', 'reasons', 'document_type', 'document_number', 'national_number', 'surname',
  'given_names', 'nationality', 'issuing_state', 'birth_date', 'expiry_date', 'sex'];

const codeRequired = (phoneHint) => new AppError('Confirm the code sent to your phone', 403, 'CODE_REQUIRED',
  { phone_hint: phoneHint });

/** 962791234567 → "079****567": enough for the person to recognise their number, not enough to learn it. */
function phoneHint(normalized) {
  const local = `0${String(normalized).slice(3)}`;
  return `${local.slice(0, 3)}****${local.slice(-3)}`;
}

/** The ways a Jordanian mobile may have been typed into a profile, as digits only. */
function storedPhoneForms(normalized) {
  const national = normalized.slice(3);
  return [normalized, `00${normalized}`, `0${national}`, national];
}

/**
 * Live accounts for a phone. When several share it, the one whose phone was verified wins; still more than
 * one means the number alone cannot say which account is meant.
 */
async function findAccountForPhone(db, normalized) {
  const { rows } = await db.query(
    `SELECT id, phone_verified_number FROM patients
     WHERE deleted_at IS NULL
       AND (phone_verified_number = $1 OR regexp_replace(phone, '\\D', '', 'g') = ANY($2::text[]))
     ORDER BY created_at`,
    [normalized, storedPhoneForms(normalized)]
  );
  if (rows.length <= 1) return rows[0] || null;
  const verified = rows.filter((row) => row.phone_verified_number === normalized);
  if (verified.length === 1) return verified[0];
  throw new AppError('More than one account uses this number. Sign in with your email.', 409, 'MULTIPLE_ACCOUNTS');
}

async function markPhoneVerified(db, patientId, normalized) {
  await db.query(
    'UPDATE patients SET phone_verified_at = NOW(), phone_verified_number = $2, updated_at = NOW() WHERE id = $1',
    [patientId, normalized]
  );
}

/** Serialises account creation per phone so two orders cannot each make an account for the same number. */
async function lockPhone(client, normalized) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`patient-phone:${normalized}`]);
}

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Reads the guest order behind a tracking token without changing anything. */
async function readGuestOrder(trackingToken) {
  return withTransaction((client) => caseService.lockGuestCaseByTrackingToken(client, trackingToken));
}

async function sendOrderAccountCode(trackingToken, ip) {
  const order = await readGuestOrder(trackingToken);
  const normalized = verification.jordanMobile(order.guest_phone);
  const sent = await verification.requestPhoneCode(normalized, ip);
  return { ...sent, phone_hint: phoneHint(normalized) };
}

/**
 * The guest's ID goes onto the new account as its own copy (the account may replace its ID later, which
 * deletes the account's file; the order keeps its own). Only an ID whose check was accepted is carried over.
 */
async function copyAcceptedGuestId(order) {
  if (!order.guest_id_document_key || !order.guest_id_check_id) return null;
  const check = await idChecks.getCheck(order.guest_id_check_id);
  if (!check || !idChecks.isAccepted(check.status)) return null;
  try {
    const buffer = await readStoredFile(order.guest_id_document_key);
    const key = await savePrivateFile(buffer, { folder: 'id-documents', mimeType: order.guest_id_document_mime });
    return { key, name: order.guest_id_document_name, mime: order.guest_id_document_mime, checkId: check.id };
  } catch (err) {
    // The account still works without it; the patient is asked for the ID before their next order.
    logger.warn('ORDER_ACCOUNT_ID_COPY_FAILED', { message: err.message });
    return null;
  }
}

async function insertPhonePatient(client, order, normalized, idCopy) {
  const { rows } = await client.query(
    `INSERT INTO patients (full_name, email, password, phone, address, area_id, phone_verified_at, phone_verified_number,
       id_document_key, id_document_name, id_document_mime, id_document_uploaded_at)
     VALUES ($1, NULL, NULL, $2, $3, $4, NOW(), $5, $6, $7, $8, CASE WHEN $6::text IS NULL THEN NULL ELSE NOW() END)
     RETURNING id`,
    [
      String(order.guest_name || '').trim().slice(0, NAME_MAX),
      `0${normalized.slice(3)}`,
      order.address || null,
      order.area_id || null,
      normalized,
      idCopy?.key || null,
      idCopy?.name || null,
      idCopy?.mime || null,
    ]
  );
  const patientId = rows[0].id;
  if (idCopy) {
    const columns = ID_CHECK_COPY_COLUMNS.join(', ');
    await client.query(
      `INSERT INTO id_checks (${columns}, patient_id, reviewed_at)
       SELECT ${columns}, $2, reviewed_at FROM id_checks WHERE id = $1`,
      [idCopy.checkId, patientId]
    );
  }
  return patientId;
}

/**
 * Makes (or, with a fresh code, reuses) the account for a guest order and moves the order onto it.
 * Returns { patientId, existing }.
 */
async function createAccountFromOrder({ trackingToken, code }) {
  const order = await readGuestOrder(trackingToken);
  const normalized = verification.jordanMobile(order.guest_phone);
  let codeConfirmed = false;
  if (code) {
    await verification.confirmPhoneCode(normalized, code, null);
    codeConfirmed = true;
  }

  const existingBefore = await findAccountForPhone(pool, normalized);
  if (existingBefore && !codeConfirmed) throw codeRequired(phoneHint(normalized));
  const idCopy = existingBefore ? null : await copyAcceptedGuestId(order);

  try {
    return await withTransaction(async (client) => {
      await lockPhone(client, normalized);
      const locked = await caseService.lockGuestCaseByTrackingToken(client, trackingToken);
      const existing = await findAccountForPhone(client, normalized);
      let patientId;
      if (existing) {
        if (!codeConfirmed) throw codeRequired(phoneHint(normalized));
        patientId = existing.id;
        await markPhoneVerified(client, patientId, normalized);
      } else {
        const recentlyVerified = locked.guest_phone_verified_at
          && Date.now() - new Date(locked.guest_phone_verified_at).getTime() <= ORDER_PROOF_MINUTES * 60 * 1000;
        if (!codeConfirmed && !recentlyVerified) throw codeRequired(phoneHint(normalized));
        patientId = await insertPhonePatient(client, locked, normalized, idCopy);
      }
      await caseService.attachGuestCase(client, locked.id, patientId);
      return { patientId, existing: Boolean(existing), idCopied: Boolean(idCopy && !existing) };
    }).then((result) => {
      if (idCopy && !result.idCopied) deleteStoredFile(idCopy.key).catch(() => {});
      return result;
    });
  } catch (err) {
    if (idCopy) await deleteStoredFile(idCopy.key).catch(() => {});
    throw err;
  }
}

/** Signs a patient in with a code sent to their phone. Returns the patient id. */
async function phoneLogin({ phone, code }) {
  const normalized = verification.jordanMobile(phone);
  await verification.confirmPhoneCode(normalized, code, null);
  return withTransaction(async (client) => {
    const account = await findAccountForPhone(client, normalized);
    if (!account) throw new AppError('No account uses this number yet', 404, 'NO_ACCOUNT');
    await markPhoneVerified(client, account.id, normalized);
    return account.id;
  });
}

module.exports = {
  sendOrderAccountCode,
  createAccountFromOrder,
  phoneLogin,
  phoneHint,
};
