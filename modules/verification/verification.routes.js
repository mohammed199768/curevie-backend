/**
 * Identity and phone verification (mounted under /api/v1/verification).
 *
 *   POST /phone/request                  { phone } → code sent by WhatsApp/SMS (guest or patient)
 *   POST /phone/confirm                  { phone, code } → { verification_token, account_verified }
 *   POST /id-document                    multipart file (+ full_name for guests): checked automatically;
 *                                        patient → saved on the account; guest → { id_document_token };
 *                                        both → id_check { status, reasons, document }
 *   POST /id-check/contact               failed check → message to the admin (contact messages, notification,
 *                                        WhatsApp to the admin number); guests send id_document_token, name, phone
 *   POST /id-checks/:id/approve          admin: accept a failed check by hand
 *   GET  /id-checks/:id/document         admin: the photo a check was made on
 *   GET  /status                         patient: what is verified and what ordering requires
 *   GET  /id-documents/patients/:id      admin: a patient's ID document
 *   GET  /id-documents/cases/:id         admin: the ID a guest sent with an order
 *   GET  /cases/:id/messages             admin: messages sent for an order
 */
const express = require('express');
const Joi = require('joi');
const pool = require('../../config/db');
const { authenticate, guestOrAuthenticated, adminOnly, patientOnly } = require('../../middlewares/auth');
const { apiLimiter, idUploadLimiter, readLimiter, guestRequestLimiter } = require('../../middlewares/rateLimiter');
const validate = require('../../middlewares/validate');
const { AppError } = require('../../middlewares/errorHandler');
const asyncHandler = require('../../utils/asyncHandler');
const { uploadCaseFile } = require('../../utils/upload');
const { readStoredFile, mimeTypeForKey, sendFile } = require('../../utils/storage');
const { audit } = require('../../utils/logger');
const messaging = require('../../utils/messaging');
const verification = require('./verification.service');
const idChecks = require('./id-check.service');

const { phone: optionalPhone } = require('../../utils/schemas');

const router = express.Router();
const uuidParams = Joi.object({ id: Joi.string().uuid().required() });
const phone = optionalPhone.required();

// Only patients and guests verify; staff accounts have no reason to.
function patientsAndGuests(req, res, next) {
  if (req.user && req.user.role !== 'PATIENT') return res.status(403).json({ message: 'Access denied', code: 'FORBIDDEN' });
  return next();
}

router.post(
  '/phone/request',
  guestOrAuthenticated,
  patientsAndGuests,
  guestRequestLimiter,
  validate(Joi.object({ phone })),
  asyncHandler(async (req, res) => res.json({ data: await verification.requestPhoneCode(req.body.phone, req.ip) }))
);

router.post(
  '/phone/confirm',
  guestOrAuthenticated,
  patientsAndGuests,
  apiLimiter,
  validate(Joi.object({ phone, code: Joi.string().trim().pattern(/^\d{6}$/).required() })),
  asyncHandler(async (req, res) => res.json({ data: await verification.confirmPhoneCode(req.body.phone, req.body.code, req.user) }))
);

router.post(
  '/id-document',
  guestOrAuthenticated,
  patientsAndGuests,
  apiLimiter,
  idUploadLimiter,
  // Guests only, and before the file is read: stop when too many unused guest uploads are already waiting.
  asyncHandler(async (req, res, next) => {
    if (!req.user) await verification.assertGuestUploadCapacity();
    return next();
  }),
  ...uploadCaseFile,
  asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError('A photo of the ID is required', 400, 'NO_FILE');
    const guestName = typeof req.body?.full_name === 'string' ? req.body.full_name.trim().slice(0, 100) : null;
    return res.status(201).json({ data: await verification.saveIdDocument(req.user, req.file, { guestName }) });
  })
);

const contactSchema = Joi.object({
  id_document_token: Joi.string().uuid(),
  name: Joi.string().trim().min(2).max(100),
  phone: optionalPhone,
  note: Joi.string().trim().max(500).allow(''),
});

router.post(
  '/id-check/contact',
  guestOrAuthenticated,
  patientsAndGuests,
  guestRequestLimiter,
  validate(contactSchema),
  asyncHandler(async (req, res) => {
    const isGuest = !req.user;
    if (isGuest && (!req.body.id_document_token || !req.body.name || !req.body.phone)) {
      throw new AppError('Name, phone and the uploaded ID are required', 400, 'VALIDATION_ERROR');
    }
    const result = await idChecks.contactAdmin({
      user: req.user,
      idDocumentToken: req.body.id_document_token,
      name: req.body.name,
      phone: req.body.phone,
      note: req.body.note,
    });
    return res.status(result.sent ? 201 : 200).json({ data: result });
  })
);

router.get('/status', authenticate, patientOnly, readLimiter, asyncHandler(async (req, res) => {
  const [rules, status] = await Promise.all([verification.requirements(), verification.patientStatus(req.user.id)]);
  return res.json({ data: { ...rules, ...status } });
}));

async function sendDocument(res, row, fallbackName) {
  if (!row?.key) throw new AppError('No ID document', 404, 'NOT_FOUND');
  const buffer = await readStoredFile(row.key).catch(() => {
    throw new AppError('File is not available', 404, 'FILE_NOT_FOUND');
  });
  return sendFile(res, buffer, {
    fileName: row.name || fallbackName,
    mimeType: row.mime || mimeTypeForKey(row.key),
    inline: true,
  });
}

router.get(
  '/id-documents/patients/:id',
  authenticate,
  adminOnly,
  readLimiter,
  validate(uuidParams, 'params'),
  asyncHandler(async (req, res) => {
    const { rows } = await pool.query(
      'SELECT id_document_key AS key, id_document_name AS name, id_document_mime AS mime FROM patients WHERE id = $1',
      [req.params.id]
    );
    return sendDocument(res, rows[0], 'id-document');
  })
);

router.get(
  '/id-documents/cases/:id',
  authenticate,
  adminOnly,
  readLimiter,
  validate(uuidParams, 'params'),
  asyncHandler(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT guest_id_document_key AS key, guest_id_document_name AS name, guest_id_document_mime AS mime
       FROM cases WHERE id = $1`,
      [req.params.id]
    );
    return sendDocument(res, rows[0], 'id-document');
  })
);

router.post(
  '/id-checks/:id/approve',
  authenticate,
  adminOnly,
  apiLimiter,
  validate(uuidParams, 'params'),
  asyncHandler(async (req, res) => {
    const check = await idChecks.approve(req.params.id, req.user.id);
    audit('ID_CHECK_APPROVED', { userId: req.user.id, role: req.user.role, targetId: req.params.id, targetType: 'id_check', ip: req.ip });
    return res.json({ data: check });
  })
);

router.get(
  '/id-checks/:id/document',
  authenticate,
  adminOnly,
  readLimiter,
  validate(uuidParams, 'params'),
  asyncHandler(async (req, res) => sendDocument(res, await idChecks.documentFor(req.params.id), 'id-document'))
);

router.get(
  '/cases/:id/messages',
  authenticate,
  adminOnly,
  readLimiter,
  validate(uuidParams, 'params'),
  asyncHandler(async (req, res) => res.json({ data: await messaging.listForCase(req.params.id) }))
);

module.exports = router;
