const crypto = require('crypto');
const pool = require('../../config/db');
const { AppError } = require('../../middlewares/errorHandler');
const CaseRepository = require('../../repositories/CaseRepository');
const ChatRepository = require('../../repositories/ChatRepository');
const SettingsRepository = require('../../repositories/SettingsRepository');
const InsuranceRepository = require('../../repositories/InsuranceRepository');
const verification = require('../verification/verification.service');
const idChecks = require('../verification/id-check.service');
const messaging = require('../../utils/messaging');
const events = require('./case.events');
const { t } = require('../../utils/i18n/ar');
const { toPublicMediaUrl } = require('../../utils/storage');
const earnings = require('../earnings/earnings.service');
const {
  ITEM_CATALOG,
  PROVIDER_TYPES_BY_KIND,
  CASE_STATUS,
  SERVICE_STATUS,
  FINAL_CASE_STATUSES,
  PARTNER_SETTING_KEYS,
  SYSTEM_SERVICES,
} = require('./case.constants');

const caseRepo = new CaseRepository(pool);
const chatRepo = new ChatRepository(pool);
const settingsRepo = new SettingsRepository(pool);
const insuranceRepo = new InsuranceRepository(pool);

const MONEY_EPSILON = 0.0005;

function toMoney(value) {
  const n = Math.round(Number(value || 0) * 1000) / 1000;
  return Number.isFinite(n) ? n : 0;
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

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function notFound() {
  return new AppError('Case not found', 404, 'NOT_FOUND');
}

function actorRole(user) {
  return user ? user.role : 'GUEST';
}

// =====================================================================
// Status machine
// =====================================================================

/** The case status follows from its line items; only CLOSED/CANCELLED are set explicitly. */
function deriveCaseStatus(currentStatus, services) {
  if (FINAL_CASE_STATUSES.includes(currentStatus)) return currentStatus;

  const active = services.filter((s) => s.status !== SERVICE_STATUS.CANCELLED);
  if (!active.length) return CASE_STATUS.CANCELLED;
  if (active.every((s) => s.status === SERVICE_STATUS.COMPLETED)) return CASE_STATUS.COMPLETED;
  if (active.some((s) => [SERVICE_STATUS.IN_PROGRESS, SERVICE_STATUS.COMPLETED].includes(s.status))) {
    return CASE_STATUS.IN_PROGRESS;
  }
  if (active.some((s) => [SERVICE_STATUS.ASSIGNED, SERVICE_STATUS.ACCEPTED].includes(s.status))) {
    return CASE_STATUS.ACCEPTED;
  }
  return CASE_STATUS.PENDING;
}

/** Recomputes and persists the case status. Must run inside a transaction holding the case lock. */
async function syncCaseStatus(client, caseRow, user) {
  const services = await caseRepo.getServiceStatuses(caseRow.id, client);
  const next = deriveCaseStatus(caseRow.status, services);
  if (next === caseRow.status) return next;

  if (next === CASE_STATUS.CANCELLED) {
    await caseRepo.markCaseCancelled(caseRow.id, {
      actorId: user?.id,
      actorRole: actorRole(user),
      reason: 'All services were cancelled',
    }, client);
  } else {
    await caseRepo.updateCaseStatus(caseRow.id, next, client);
  }

  await caseRepo.addLifecycleEvent({
    case_id: caseRow.id,
    actor_id: null,
    actor_role: 'SYSTEM',
    event_type: 'STATUS_CHANGED',
    notes: `${caseRow.status} -> ${next}`,
  }, client);

  return next;
}

/**
 * Recomputes the invoice from its line items, adjustments and approved payments.
 * This is the only place invoice totals are written.
 */
async function recomputeInvoice(client, caseId, caseStatus, { forbidOverpaid = false } = {}) {
  let invoice = await caseRepo.lockInvoice(caseId, client);
  if (!invoice) {
    await caseRepo.insertInvoice(caseId, client);
    invoice = await caseRepo.lockInvoice(caseId, client);
  }

  const totals = await caseRepo.getInvoiceTotals(caseId, invoice.id, client);
  const originalAmount = toMoney(totals.original_amount);
  const finalAmount = toMoney(Math.max(0, Number(totals.items_amount) + Number(totals.adjustments_amount)));
  const totalPaid = toMoney(totals.total_paid);

  if (forbidOverpaid && totalPaid - finalAmount > MONEY_EPSILON) {
    throw new AppError(
      'This change would make the invoice lower than what was already paid. Remove or refund payments first.',
      409,
      'REFUND_REQUIRED'
    );
  }

  const remainingAmount = toMoney(Math.max(0, finalAmount - totalPaid));
  let paymentStatus;
  if (caseStatus === CASE_STATUS.CANCELLED && totalPaid <= MONEY_EPSILON) paymentStatus = 'CANCELLED';
  else if (totalPaid <= MONEY_EPSILON) paymentStatus = finalAmount <= MONEY_EPSILON ? 'PAID' : 'PENDING';
  else paymentStatus = remainingAmount <= MONEY_EPSILON ? 'PAID' : 'PARTIAL';

  return caseRepo.writeInvoiceTotals(invoice.id, {
    original_amount: originalAmount,
    final_amount: finalAmount,
    total_paid: totalPaid,
    remaining_amount: remainingAmount,
    payment_status: paymentStatus,
  }, client);
}

// =====================================================================
// Access
// =====================================================================

/**
 * Loads a case the user may see. Non-owners get 404 so case ids cannot be probed.
 * @returns {Promise<object>} case detail row
 */
async function loadAccessibleCase(caseId, user, client = null) {
  const row = await caseRepo.findCaseById(caseId, client);
  if (!row) throw notFound();

  if (user.role === 'ADMIN') return row;
  if (user.role === 'PATIENT' && row.patient_id === user.id) return row;
  if (user.role === 'PROVIDER') {
    if (row.lead_provider_id === user.id) return row;
    if (await caseRepo.providerHasCaseAccess(caseId, user.id, client)) return row;
  }
  throw notFound();
}

// =====================================================================
// Presentation
// =====================================================================

function patientCanCancel(caseRow, services) {
  return [CASE_STATUS.PENDING, CASE_STATUS.ACCEPTED].includes(caseRow.status)
    && !services.some((s) => [SERVICE_STATUS.IN_PROGRESS, SERVICE_STATUS.COMPLETED].includes(s.status));
}

function serviceActions(service, caseRow, user) {
  const open = !FINAL_CASE_STATUSES.includes(caseRow.status);
  const mine = user.role === 'PROVIDER' && service.provider_id === user.id;
  const status = service.status;

  return {
    can_accept: open && mine && status === SERVICE_STATUS.ASSIGNED,
    can_reject: open && mine && [SERVICE_STATUS.ASSIGNED, SERVICE_STATUS.ACCEPTED].includes(status),
    can_start: open && mine && status === SERVICE_STATUS.ACCEPTED,
    can_complete: open && mine && status === SERVICE_STATUS.IN_PROGRESS,
    can_upload: open && mine && [SERVICE_STATUS.IN_PROGRESS, SERVICE_STATUS.COMPLETED].includes(status),
    can_assign: open && user.role === 'ADMIN'
      && [SERVICE_STATUS.PENDING, SERVICE_STATUS.ASSIGNED, SERVICE_STATUS.ACCEPTED].includes(status),
    can_cancel: open && user.role === 'ADMIN'
      && ![SERVICE_STATUS.COMPLETED, SERVICE_STATUS.CANCELLED].includes(status),
    can_rate: user.role === 'PATIENT' && status === SERVICE_STATUS.COMPLETED
      && Boolean(service.provider_id) && service.my_rating == null,
  };
}

const IDENTITY_FIELDS = ['patient_phone_verified_at', 'patient_has_id_document', 'guest_phone_verified_at', 'guest_has_id_document',
  'guest_id_check_id'];

function shapeCaseRow(row, user) {
  const shaped = { ...row };
  if (user.role === 'PATIENT') {
    delete shaped.patient_is_vip;
    delete shaped.cancelled_by;
  }
  if (user.role !== 'ADMIN') IDENTITY_FIELDS.forEach((field) => delete shaped[field]);
  return shaped;
}

/** Admin only: was the phone verified, the ID and its automatic check, and the messages sent. */
async function identityView(caseRow) {
  const guest = caseRow.patient_id == null;
  const hasDocument = guest ? caseRow.guest_has_id_document : caseRow.patient_has_id_document;
  return {
    phone_verified: Boolean(guest ? caseRow.guest_phone_verified_at : caseRow.patient_phone_verified_at),
    id_document_path: hasDocument
      ? (guest ? `/verification/id-documents/cases/${caseRow.id}` : `/verification/id-documents/patients/${caseRow.patient_id}`)
      : null,
    messages_path: `/verification/cases/${caseRow.id}/messages`,
    // Guests: the check of the upload sent with this order. Patients: the check of their current ID.
    id_check: idChecks.adminView(guest
      ? (caseRow.guest_id_check_id ? await idChecks.getCheck(caseRow.guest_id_check_id) : null)
      : (hasDocument ? await idChecks.latestPatientCheck(caseRow.patient_id) : null)),
  };
}

function shapeInvoice(invoice, user, isLead) {
  if (!invoice) return null;
  // Patients always see what they will pay; the detailed invoice is released when the case closes.
  if (user.role === 'PATIENT' && !invoice.is_patient_visible) {
    return {
      is_patient_visible: false,
      original_amount: invoice.original_amount,
      final_amount: invoice.final_amount,
      payment_status: invoice.payment_status,
    };
  }
  if (user.role === 'PROVIDER' && !isLead) return null;
  return invoice;
}

/**
 * Patients see provider uploads once the admin reviewed and closed the case. Lab results are the
 * exception: the lab's final PDF reaches the patient as soon as it is uploaded.
 */
function isFileReleasedToPatient(caseRow, file) {
  return caseRow.status === CASE_STATUS.CLOSED || file.service_kind === 'LAB';
}

/**
 * Insurance details of an insurance lab order, per role. Patients never see what the lab owes
 * Curevie; they see what they pay (their share + the home-visit fee).
 */
function shapeInsurance(caseRow, request, services, user) {
  if (!request) return null;
  const fee = services.find((line) => line.service_system_key === SYSTEM_SERVICES.LAB_HOME_VISIT
    && line.status !== SERVICE_STATUS.CANCELLED);
  const feeAmount = fee ? Number(fee.bundle_price) : 0;
  const base = {
    status: request.status,
    tests_description: request.tests_description,
    patient_amount: request.patient_amount,
    home_visit_fee: feeAmount,
    amount_to_pay: request.patient_amount == null ? null : toMoney(Number(request.patient_amount) + feeAmount),
    quote_notes: request.quote_notes,
    quoted_at: request.quoted_at,
    decided_at: request.decided_at,
    card_file_name: request.card_file_name,
    created_at: request.created_at,
  };
  if (user.role === 'PATIENT') return base;
  return {
    ...base,
    card_download_path: `/cases/${caseRow.id}/insurance/card`,
    lab_owes_amount: request.lab_owes_amount,
    receivable_status: request.receivable_status,
    receivable_updated_at: request.receivable_updated_at,
    receivable_notes: user.role === 'ADMIN' ? request.receivable_notes : undefined,
  };
}

function shapeFile(caseId, file) {
  return { ...file, download_path: `/cases/${caseId}/files/${file.id}` };
}

/** Full case view tailored to the viewer's role. */
async function buildCaseView(caseRow, user) {
  const [allServices, appointments, files, invoice] = await Promise.all([
    caseRepo.findServicesByCase(caseRow.id),
    caseRepo.findAppointmentsByCase(caseRow.id),
    caseRepo.findProviderFilesByCase(caseRow.id),
    caseRepo.findInvoiceByCase(caseRow.id),
  ]);

  const isLead = user.role === 'PROVIDER' && caseRow.lead_provider_id === user.id;
  let services = allServices;
  let visibleFiles = files;
  let visibleAppointments = appointments;

  if (user.role === 'PROVIDER' && !isLead) {
    const myServiceIds = new Set(allServices.filter((s) => s.provider_id === user.id).map((s) => s.id));
    services = allServices.filter((s) => myServiceIds.has(s.id));
    visibleFiles = files.filter((f) => myServiceIds.has(f.case_service_id));
    visibleAppointments = appointments.filter((a) => myServiceIds.has(a.case_service_id));
  }
  if (user.role === 'PATIENT') {
    visibleFiles = visibleFiles.filter((file) => isFileReleasedToPatient(caseRow, file));
  }
  if (user.role !== 'ADMIN') {
    services = services.map(({ notes, ...rest }) => (user.role === 'PROVIDER' ? { ...rest, notes } : rest));
  }

  // Admins see the provider share of every line; providers see only their own. Locked once completed.
  const earningLines = user.role === 'ADMIN'
    ? services
    : user.role === 'PROVIDER' ? services.filter((s) => s.provider_id === user.id) : [];
  const lineEarnings = earningLines.length ? await earnings.earningsForLines(caseRow.id, earningLines) : new Map();

  const insuranceRequest = caseRow.is_insurance ? await insuranceRepo.findByCase(caseRow.id) : null;
  // The server refuses to start an insurance order before the patient approves; the flag says so too.
  const insuranceAwaitsApproval = Boolean(insuranceRequest) && insuranceRequest.status !== 'APPROVED';
  // Expenses are between the provider and Curevie: never shown to the patient.
  const expenses = user.role === 'PATIENT' ? null : (await earnings.listExpenses({
    caseId: caseRow.id,
    providerId: user.role === 'PROVIDER' ? user.id : undefined,
  }, { limit: 100, offset: 0 })).data;
  const providerOnCase = user.role === 'PROVIDER'
    && allServices.some((s) => s.provider_id === user.id && s.status !== SERVICE_STATUS.CANCELLED);

  const view = {
    case: shapeCaseRow(caseRow, user),
    services: services.map((service) => ({
      ...service,
      provider_avatar_url: toPublicMediaUrl(service.provider_avatar_url),
      ...(user.role === 'ADMIN' ? { provider_earning: lineEarnings.get(service.id) || null } : {}),
      ...(user.role === 'PROVIDER' && service.provider_id === user.id ? { my_earning: lineEarnings.get(service.id) || null } : {}),
      actions: insuranceAwaitsApproval
        ? { ...serviceActions(service, caseRow, user), can_start: false }
        : serviceActions(service, caseRow, user),
    })),
    appointments: visibleAppointments,
    provider_files: visibleFiles.map((file) => shapeFile(caseRow.id, file)),
    insurance: shapeInsurance(caseRow, insuranceRequest, allServices, user),
    ...(user.role === 'ADMIN' ? { identity: await identityView(caseRow) } : {}),
    ...(expenses ? { expenses } : {}),
    invoice: shapeInvoice(invoice, user, isLead),
    case_actions: {
      can_cancel: user.role === 'PATIENT'
        ? patientCanCancel(caseRow, allServices)
        : user.role === 'ADMIN' && !FINAL_CASE_STATUSES.includes(caseRow.status)
          && !allServices.some((s) => [SERVICE_STATUS.IN_PROGRESS, SERVICE_STATUS.COMPLETED].includes(s.status)),
      can_close: user.role === 'ADMIN' && caseRow.status === CASE_STATUS.COMPLETED,
      can_add_appointment: user.role === 'ADMIN' && !FINAL_CASE_STATUSES.includes(caseRow.status),
      can_add_services: providerOnCase && !FINAL_CASE_STATUSES.includes(caseRow.status),
      can_add_expense: providerOnCase && caseRow.status !== CASE_STATUS.CANCELLED,
      can_quote_insurance: providerOnCase && Boolean(insuranceRequest)
        && ['SUBMITTED', 'QUOTED'].includes(insuranceRequest.status)
        && allServices.some((s) => s.service_system_key === SYSTEM_SERVICES.LAB_INSURANCE_TESTS && s.provider_id === user.id),
      can_decide_insurance: user.role === 'PATIENT' && insuranceRequest?.status === 'QUOTED',
    },
  };

  if (user.role === 'ADMIN') {
    view.lifecycle = await caseRepo.listLifecycleEvents(caseRow.id);
  }

  return view;
}

async function getCaseDetail(caseId, user) {
  const caseRow = await loadAccessibleCase(caseId, user);
  return buildCaseView(caseRow, user);
}

// =====================================================================
// Ordering
// =====================================================================

async function loadCatalogItems(client, items) {
  const idsByType = new Map();
  for (const item of items) {
    if (!idsByType.has(item.type)) idsByType.set(item.type, []);
    idsByType.get(item.type).push(item.id);
  }

  const rowsByKey = new Map();
  for (const [type, ids] of idsByType) {
    const { rows } = await client.query(ITEM_CATALOG[type].sql, [ids]);
    rows.forEach((row) => rowsByKey.set(`${type}:${row.id}`, row));
  }
  return rowsByKey;
}

/**
 * Creates an order. Prices, names and VIP discount are resolved on the server.
 * @param {object|null} user  authenticated patient, or null for a guest
 * @param {object} input      validated body: items[], area_id, address, scheduled_for, notes, guest_*
 */
async function createCase(user, input) {
  const isGuest = !user;
  const trackingToken = isGuest ? crypto.randomBytes(24).toString('base64url') : null;

  const created = await withTransaction(async (client) => {
    const { rows: areaRows } = await client.query('SELECT id, is_active FROM areas WHERE id = $1', [input.area_id]);
    if (!areaRows[0] || !areaRows[0].is_active) {
      throw new AppError('Selected area is not served', 400, 'INVALID_AREA');
    }

    let patient = null;
    if (!isGuest) {
      const { rows } = await client.query(
        `SELECT id, full_name, phone, address, is_vip, vip_discount, deleted_at FROM patients WHERE id = $1`,
        [user.id]
      );
      patient = rows[0];
      if (!patient || patient.deleted_at) throw new AppError('Patient account not found', 403, 'FORBIDDEN');
      // ID document / phone, once per account (setting "verification").
      await verification.assertPatientCanOrder(client, patient.id);
    }

    // The place: what was typed, else the address saved on the account, else (R-040) the shared map point alone.
    const hasPoint = input.lat !== null && input.lat !== undefined && input.lng !== null && input.lng !== undefined;
    const address = (input.address || '').trim() || patient?.address || (hasPoint ? t('labels.map_location') : null);
    if (!address) throw new AppError('A visit address is required', 400, 'ADDRESS_REQUIRED');

    const catalog = await loadCatalogItems(client, input.items);
    const discountPercent = patient?.is_vip ? Math.min(Math.max(Number(patient.vip_discount) || 0, 0), 100) : 0;

    const lines = input.items.map((item) => {
      const row = catalog.get(`${item.type}:${item.id}`);
      if (!row || row.system_key) throw new AppError(`Item ${item.type} ${item.id} was not found`, 400, 'ITEM_NOT_FOUND');
      if (!row.is_active) throw new AppError(`"${row.item_name}" is not available`, 400, 'ITEM_INACTIVE');
      if (row.coming_soon) throw new AppError(`"${row.item_name}" is coming soon`, 400, 'ITEM_COMING_SOON');
      if (row.is_vip_exclusive && !patient?.is_vip) {
        throw new AppError(`"${row.item_name}" is available to VIP members only`, 403, 'VIP_ONLY');
      }
      const originalPrice = toMoney(row.price);
      return {
        item,
        row,
        originalPrice,
        bundlePrice: toMoney((originalPrice * (100 - discountPercent)) / 100),
      };
    });

    const caseRow = await caseRepo.insertCase({
      patient_id: patient?.id || null,
      guest_name: isGuest ? input.guest_name : null,
      guest_phone: isGuest ? input.guest_phone : null,
      guest_address: isGuest ? address : null,
      area_id: input.area_id,
      address,
      scheduled_for: input.scheduled_for || null,
      notes: input.notes || null,
      tracking_token_hash: trackingToken ? hashToken(trackingToken) : null,
      recipient_gender: input.recipient_gender || null,
      recipient_age_group: input.recipient_age_group || null,
      location_lat: input.lat ?? null,
      location_lng: input.lng ?? null,
    }, client);
    if (isGuest) {
      // Guests verify on every order: the ID uploaded just before, and the phone code.
      await verification.applyGuestVerification(client, caseRow.id, {
        guestPhone: input.guest_phone,
        phoneToken: input.phone_verification_token,
        idDocumentToken: input.id_document_token,
      });
    }

    for (const line of lines) {
      await caseRepo.insertCaseService({
        case_id: caseRow.id,
        item_type: line.item.type,
        [ITEM_CATALOG[line.item.type].column]: line.item.id,
        item_name: line.row.item_name,
        original_price: line.originalPrice,
        bundle_price: line.bundlePrice,
        notes: line.item.notes || null,
      }, client);
    }

    const partnerAssignments = await applyPartnerRules(client, { id: caseRow.id, patient_id: patient?.id || null });
    const status = await syncCaseStatus(client, { id: caseRow.id, status: CASE_STATUS.PENDING }, user);
    await caseRepo.insertInvoice(caseRow.id, client);
    await recomputeInvoice(client, caseRow.id, status);
    await caseRepo.incrementPackageOrders(
      lines.filter((line) => line.item.type === 'PACKAGE').map((line) => line.item.id),
      client
    );
    await caseRepo.addLifecycleEvent({
      case_id: caseRow.id,
      actor_id: user?.id || null,
      actor_role: actorRole(user),
      event_type: 'CASE_CREATED',
      notes: input.notes || null,
    }, client);

    return {
      caseId: caseRow.id,
      referenceNumber: caseRow.reference_number,
      phone: isGuest ? input.guest_phone : patient.phone,
      patientId: patient?.id || null,
      patientName: isGuest ? input.guest_name : patient.full_name,
      sourceLabel: isGuest ? `${t('labels.guest')}: ${input.guest_name}` : patient.full_name,
      itemNames: lines.map((line) => line.row.item_name),
      partnerAssignments,
    };
  });

  events.caseCreated(created);
  notifyPartnerAssignments(created.caseId, created.patientId, created.patientName, created.partnerAssignments);
  sendTrackingMessage({
    caseId: created.caseId, referenceNumber: created.referenceNumber, phone: created.phone, trackingToken,
  });

  if (isGuest) {
    return {
      tracking_token: trackingToken,
      case: await getTrackingView(created.caseId),
    };
  }
  return getCaseDetail(created.caseId, user);
}

/**
 * Second of the two patient messages: the order number and where to follow the order
 * (guests: the tracking page; patients: their order page). Fire and forget: never fails an order.
 */
function sendTrackingMessage({ caseId, referenceNumber, phone, trackingToken }) {
  if (!phone) return;
  const site = (process.env.PUBLIC_SITE_URL || 'https://www.curevie.net').replace(/\/$/, '');
  const link = trackingToken ? `${site}/ar/track/${trackingToken}` : `${site}/ar/requests/${caseId}`;
  messaging.send('ORDER_TRACKING', phone, { reference: referenceNumber, link }, { caseId });
}

// =====================================================================
// Partner accounts and the lab home-visit fee
// =====================================================================

async function findSystemService(client, systemKey) {
  const { rows } = await client.query('SELECT id, name, price FROM services WHERE system_key = $1', [systemKey]);
  if (!rows[0]) throw new AppError(`Catalog item ${systemKey} is missing; run the migrations`, 500, 'SYSTEM_SERVICE_MISSING');
  return rows[0];
}

/**
 * Runs inside the transaction after lines are added to a case:
 *  - adds the lab home-visit fee once when the case has lab work, no lab package and no active fee line;
 *  - cancels the fee when no lab work is left, or a lab package (its price includes the visit) is in the case;
 *  - assigns waiting LAB / RADIOLOGY lines to the partner account of that kind, if one is set.
 * Returns the partner assignments made, for notifications after commit.
 * @param {{ id: string, patient_id: string|null }} caseRow
 */
async function applyPartnerRules(client, caseRow, newLineIds = null) {
  const partners = await settingsRepo.get('routing.partners', client);
  const feeSetting = await settingsRepo.get('lab.home_visit_fee', client);

  let lines = await caseRepo.findServicesByCase(caseRow.id, client);
  const active = lines.filter((line) => line.status !== SERVICE_STATUS.CANCELLED);
  const feeLines = active.filter((line) => line.service_system_key === SYSTEM_SERVICES.LAB_HOME_VISIT);
  const labLines = active.filter((line) => line.service_kind === 'LAB'
    && line.service_system_key !== SYSTEM_SERVICES.LAB_HOME_VISIT);
  // A lab package's price already includes the sample visit, so with one in the order no fee is added.
  const needsFee = labLines.length > 0 && !labLines.some((line) => line.item_type === 'PACKAGE');
  const feeAmount = toMoney(feeSetting?.amount ?? 5);

  let newFeeId;
  if (needsFee && !feeLines.length && feeAmount > 0) {
    const feeService = await findSystemService(client, SYSTEM_SERVICES.LAB_HOME_VISIT);
    // The visit fee is charged in full: no VIP discount.
    const fee = await caseRepo.insertCaseService({
      case_id: caseRow.id,
      item_type: 'SERVICE',
      service_id: feeService.id,
      item_name: feeService.name,
      original_price: feeAmount,
      bundle_price: feeAmount,
    }, client);
    newFeeId = fee.id;
    lines = await caseRepo.findServicesByCase(caseRow.id, client);
  } else if (!needsFee) {
    for (const fee of feeLines.filter((line) => [SERVICE_STATUS.PENDING, SERVICE_STATUS.ASSIGNED,
      SERVICE_STATUS.ACCEPTED].includes(line.status))) {
      await caseRepo.updateServiceStatus(fee.id, { status: SERVICE_STATUS.CANCELLED }, client);
    }
  }

  const assignments = [];
  const partnerCache = new Map();
  for (const line of lines) {
    // An addition must not resend older referrals, including work a partner declined.
    if (newLineIds && !newLineIds.has(line.id) && line.id !== newFeeId) continue;
    if (!needsFee && line.service_system_key === SYSTEM_SERVICES.LAB_HOME_VISIT) continue;
    const settingKey = PARTNER_SETTING_KEYS[line.service_kind];
    const partnerId = settingKey && partners?.[settingKey];
    if (!partnerId || line.status !== SERVICE_STATUS.PENDING || line.provider_id) continue;

    if (!partnerCache.has(partnerId)) partnerCache.set(partnerId, await caseRepo.findAssignableProvider(partnerId, client));
    const partner = partnerCache.get(partnerId);
    // A disabled or deleted partner leaves the line for the admin, as before.
    if (!partner || partner.deleted_at || !partner.is_active) continue;

    await caseRepo.updateServiceStatus(line.id, { status: SERVICE_STATUS.ASSIGNED, provider_id: partner.id }, client);
    if (caseRow.patient_id) {
      await chatRepo.upsertRoom({ caseServiceId: line.id, patientId: caseRow.patient_id, providerId: partner.id }, client);
    }
    await caseRepo.addLifecycleEvent({
      case_id: caseRow.id,
      case_service_id: line.id,
      actor_id: null,
      actor_role: 'SYSTEM',
      event_type: 'PROVIDER_ASSIGNED',
      notes: `${partner.full_name} -> ${line.item_name} (partner)`,
    }, client);
    assignments.push({ caseServiceId: line.id, providerId: partner.id, providerName: partner.full_name, itemName: line.item_name });
  }
  return assignments;
}

function notifyPartnerAssignments(caseId, patientId, patientName, assignments) {
  if (!assignments?.length) return;
  events.providersAssigned({ caseId, patientId, patientName, assignments });
}

// =====================================================================
// Providers adding services to their order
// =====================================================================

/**
 * Doctors accept their medical and nursing additions, nurses accept their nursing additions.
 * Lab / radiology items go to the partner account when one is set; anything else
 * waits for the admin to assign. No patient approval (owner's rule); the invoice follows.
 */
async function addServicesByProvider(caseId, provider, { items, notes }) {
  const result = await withTransaction(async (client) => {
    const caseRow = await caseRepo.lockCase(caseId, client);
    if (!caseRow) throw notFound();
    if (FINAL_CASE_STATUSES.includes(caseRow.status)) {
      throw new AppError(`The case is ${caseRow.status}`, 409, 'INVALID_CASE_STATUS');
    }
    const current = await caseRepo.getServiceStatuses(caseId, client);
    if (!current.some((line) => line.provider_id === provider.id && line.status !== SERVICE_STATUS.CANCELLED)) {
      throw notFound();
    }
    const me = await caseRepo.findAssignableProvider(provider.id, client);
    if (!me || me.deleted_at || !me.is_active) throw new AppError('Provider account is disabled', 403, 'FORBIDDEN');

    let patient = null;
    if (caseRow.patient_id) {
      const { rows } = await client.query('SELECT id, is_vip, vip_discount FROM patients WHERE id = $1', [caseRow.patient_id]);
      patient = rows[0] || null;
    }
    const discountPercent = patient?.is_vip ? Math.min(Math.max(Number(patient.vip_discount) || 0, 0), 100) : 0;
    const catalog = await loadCatalogItems(client, items);

    const added = [];
    for (const item of items) {
      const row = catalog.get(`${item.type}:${item.id}`);
      if (!row || row.system_key) throw new AppError(`Item ${item.type} ${item.id} was not found`, 400, 'ITEM_NOT_FOUND');
      if (!row.is_active) throw new AppError(`"${row.item_name}" is not available`, 400, 'ITEM_INACTIVE');
      if (row.coming_soon) throw new AppError(`"${row.item_name}" is coming soon`, 400, 'ITEM_COMING_SOON');
      if (row.is_vip_exclusive && !patient?.is_vip) {
        throw new AppError(`"${row.item_name}" is available to VIP members only`, 403, 'VIP_ONLY');
      }
      const originalPrice = toMoney(row.price);
      const line = await caseRepo.insertCaseService({
        case_id: caseId,
        item_type: item.type,
        [ITEM_CATALOG[item.type].column]: item.id,
        item_name: row.item_name,
        original_price: originalPrice,
        bundle_price: toMoney((originalPrice * (100 - discountPercent)) / 100),
        notes: item.notes || notes || null,
      }, client);

      // Restrict self-assignment even if a provider can be selected manually for lab or imaging.
      const selfAssigned = item.type === 'SERVICE' && ['MEDICAL', 'NURSING'].includes(row.kind)
        && PROVIDER_TYPES_BY_KIND[row.kind].includes(me.type);
      if (selfAssigned) {
        await caseRepo.updateServiceStatus(line.id, { status: SERVICE_STATUS.ASSIGNED, provider_id: me.id }, client);
        await caseRepo.updateServiceStatus(line.id, { status: SERVICE_STATUS.ACCEPTED }, client);
        if (caseRow.patient_id) {
          await chatRepo.upsertRoom({ caseServiceId: line.id, patientId: caseRow.patient_id, providerId: me.id }, client);
        }
      }
      await caseRepo.addLifecycleEvent({
        case_id: caseId,
        case_service_id: line.id,
        actor_id: me.id,
        actor_role: 'PROVIDER',
        event_type: 'SERVICE_ADDED_BY_PROVIDER',
        notes: `${me.full_name} -> ${row.item_name}${selfAssigned ? ' (self)' : ''}`,
      }, client);
      added.push({ id: line.id, itemId: item.id, itemName: row.item_name, selfAssigned });
    }

    const partnerAssignments = await applyPartnerRules(client, caseRow, new Set(added.map((line) => line.id)));
    const status = await syncCaseStatus(client, caseRow, provider);
    await recomputeInvoice(client, caseId, status);
    const detail = await caseRepo.findCaseById(caseId, client);
    return { caseRow, me, added, partnerAssignments, status, patientName: detail?.patient_name };
  });

  const { caseRow, me, added, partnerAssignments, status, patientName } = result;
  const sentToPartner = new Set(partnerAssignments.map((assignment) => assignment.caseServiceId));
  // Non-leads cannot see other providers' lines. Return only the outcome of their own additions.
  const routes = added.map((line) => ({
    item_id: line.itemId,
    destination: line.selfAssigned ? 'SELF' : sentToPartner.has(line.id) ? 'PARTNER' : 'ADMIN',
  }));
  events.servicesAddedByProvider({
    caseId,
    patientId: caseRow.patient_id,
    providerName: me.full_name,
    itemNames: added.map((line) => line.itemName),
    waitingForAdmin: routes.some((route) => route.destination === 'ADMIN'),
  });
  notifyPartnerAssignments(caseId, caseRow.patient_id, patientName, partnerAssignments);
  events.emitCaseUpdated({
    caseId,
    status,
    patientId: caseRow.patient_id,
    providerIds: [me.id, ...partnerAssignments.map((a) => a.providerId)],
    event: 'SERVICE_ADDED',
  });
  const view = await getCaseDetail(caseId, provider);
  return { ...view, added_service_routes: routes };
}

async function listCases(user, query) {
  // The repository scopes by role and has no filter for ADMIN: any other value must stop here.
  if (!['ADMIN', 'PROVIDER', 'PATIENT'].includes(user?.role) || !user.id) {
    throw new AppError('Access denied', 403, 'FORBIDDEN');
  }
  const filters = {
    page: query.page,
    limit: query.limit,
    status: query.status ? String(query.status).split(',').map((s) => s.trim()).filter(Boolean) : null,
    service_status: query.service_status || null,
    patient_id: query.patient_id || null,
    area_id: query.area_id || null,
    unassigned: Boolean(query.unassigned),
    search: query.search || null,
    from: query.from || null,
    to: query.to || null,
  };

  const viewer = { scope: user.role, userId: user.id };
  const { cases, total } = await caseRepo.listCases(viewer, filters);

  // Providers see what each of their lines earns them (locked once completed, estimated before).
  let myEarnings = new Map();
  if (user.role === 'PROVIDER') {
    const lineIds = cases.flatMap((row) => (row.my_services || []).map((line) => line.id));
    const locked = lineIds.length
      ? (await pool.query('SELECT case_service_id, amount, status FROM provider_earnings WHERE case_service_id = ANY($1::uuid[])', [lineIds])).rows
      : [];
    const openLineIds = new Set(cases.flatMap((row) => (row.my_services || [])
      .filter((line) => earnings.ESTIMABLE_STATUSES.includes(line.status)).map((line) => line.id)));
    const estimates = await earnings.estimateForLines(
      lineIds.filter((id) => openLineIds.has(id) && !locked.some((row) => row.case_service_id === id))
    );
    myEarnings = new Map([
      ...[...estimates].map(([id, estimate]) => [id, { amount: estimate.amount, locked: false, status: null }]),
      ...locked.map((row) => [row.case_service_id, { amount: Number(row.amount), locked: true, status: row.status }]),
    ]);
  }

  const shaped = cases.map((row) => {
    if (user.role === 'PROVIDER') {
      const { final_amount, total_paid, remaining_amount, payment_status, is_patient_visible, ...rest } = row;
      const myServices = (rest.my_services || []).map((line) => ({ ...line, my_earning: myEarnings.get(line.id) || null }));
      return {
        ...rest,
        my_services: myServices,
        my_earning_total: toMoney(myServices.reduce((sum, line) => sum + (line.my_earning?.amount || 0), 0)),
      };
    }
    if (user.role === 'PATIENT' && !row.is_patient_visible) {
      return { ...row, total_paid: null, remaining_amount: null };
    }
    return row;
  });

  return { cases: shaped, total, page: filters.page, limit: filters.limit };
}

// =====================================================================
// Assignment (admin)
// =====================================================================

async function assignTeam(caseId, { assignments, lead_provider_id: leadProviderId }, admin) {
  const result = await withTransaction(async (client) => {
    const caseRow = await caseRepo.lockCase(caseId, client);
    if (!caseRow) throw notFound();
    if (FINAL_CASE_STATUSES.includes(caseRow.status) || caseRow.status === CASE_STATUS.COMPLETED) {
      throw new AppError(`Cannot assign providers to a ${caseRow.status} case`, 409, 'INVALID_CASE_STATUS');
    }

    const changed = [];
    for (const assignment of assignments) {
      const service = await caseRepo.lockCaseService(caseId, assignment.case_service_id, client);
      if (!service) throw new AppError('Case service not found for this case', 404, 'CASE_SERVICE_NOT_FOUND');
      if (![SERVICE_STATUS.PENDING, SERVICE_STATUS.ASSIGNED, SERVICE_STATUS.ACCEPTED].includes(service.status)) {
        throw new AppError(
          `"${service.item_name}" is ${service.status} and can no longer be reassigned`,
          409,
          'INVALID_SERVICE_STATUS'
        );
      }

      const provider = await caseRepo.findAssignableProvider(assignment.provider_id, client);
      if (!provider || provider.deleted_at) throw new AppError('Provider not found', 404, 'PROVIDER_NOT_FOUND');
      if (!provider.is_active) {
        throw new AppError(`${provider.full_name} account is disabled`, 409, 'PROVIDER_INACTIVE');
      }

      if (service.provider_id === provider.id && service.status !== SERVICE_STATUS.PENDING) continue;

      await caseRepo.updateServiceStatus(service.id, { status: SERVICE_STATUS.ASSIGNED, provider_id: provider.id }, client);
      if (caseRow.patient_id) {
        await chatRepo.upsertRoom({ caseServiceId: service.id, patientId: caseRow.patient_id, providerId: provider.id }, client);
      }
      await caseRepo.addLifecycleEvent({
        case_id: caseId,
        case_service_id: service.id,
        actor_id: admin.id,
        actor_role: 'ADMIN',
        event_type: 'PROVIDER_ASSIGNED',
        notes: `${provider.full_name} -> ${service.item_name}`,
      }, client);

      changed.push({
        caseServiceId: service.id,
        providerId: provider.id,
        providerName: provider.full_name,
        itemName: service.item_name,
        previousProviderId: service.provider_id,
      });
    }

    if (leadProviderId !== undefined) {
      if (leadProviderId) {
        const services = await caseRepo.getServiceStatuses(caseId, client);
        const onCase = services.some((s) => s.provider_id === leadProviderId && s.status !== SERVICE_STATUS.CANCELLED);
        if (!onCase) {
          throw new AppError('The lead provider must be assigned to one of the case services', 400, 'INVALID_LEAD_PROVIDER');
        }
      }
      await caseRepo.setLeadProvider(caseId, leadProviderId || null, client);
    }

    const status = await syncCaseStatus(client, caseRow, admin);
    return { caseRow, changed, status };
  });

  const { caseRow, changed, status } = result;
  if (changed.length) {
    const detail = await caseRepo.findCaseById(caseId);
    events.providersAssigned({
      caseId,
      patientId: caseRow.patient_id,
      patientName: detail?.patient_name,
      assignments: changed,
    });
  }
  events.emitCaseUpdated({
    caseId,
    status,
    patientId: caseRow.patient_id,
    providerIds: changed.flatMap((c) => [c.providerId, c.previousProviderId]),
    event: 'PROVIDER_ASSIGNED',
  });

  return getCaseDetail(caseId, admin);
}

async function getCandidates(caseId, serviceId, { includeAll = false } = {}) {
  const caseRow = await caseRepo.findCaseById(caseId);
  if (!caseRow) throw notFound();
  const services = await caseRepo.findServicesByCase(caseId);
  const service = services.find((s) => s.id === serviceId);
  if (!service) throw new AppError('Case service not found for this case', 404, 'CASE_SERVICE_NOT_FOUND');

  const allowedTypes = PROVIDER_TYPES_BY_KIND[service.service_kind] || PROVIDER_TYPES_BY_KIND.MEDICAL;
  const providers = await caseRepo.findCandidateProviders({
    areaId: caseRow.area_id,
    allowedTypes,
    includeAll,
    recipientGender: caseRow.recipient_gender,
    recipientAgeGroup: caseRow.recipient_age_group,
  });

  return {
    case_service_id: service.id,
    service_kind: service.service_kind,
    allowed_provider_types: allowedTypes,
    area_id: caseRow.area_id,
    recipient_gender: caseRow.recipient_gender,
    recipient_age_group: caseRow.recipient_age_group,
    providers: providers.map((provider) => ({ ...provider, avatar_url: toPublicMediaUrl(provider.avatar_url) })),
  };
}

// =====================================================================
// Provider workflow
// =====================================================================

const PROVIDER_TRANSITIONS = {
  accept: { from: [SERVICE_STATUS.ASSIGNED], to: SERVICE_STATUS.ACCEPTED, event: 'SERVICE_ACCEPTED' },
  reject: { from: [SERVICE_STATUS.ASSIGNED, SERVICE_STATUS.ACCEPTED], to: SERVICE_STATUS.PENDING, event: 'SERVICE_REJECTED' },
  start: { from: [SERVICE_STATUS.ACCEPTED], to: SERVICE_STATUS.IN_PROGRESS, event: 'SERVICE_STARTED' },
  complete: { from: [SERVICE_STATUS.IN_PROGRESS], to: SERVICE_STATUS.COMPLETED, event: 'SERVICE_COMPLETED' },
};

const ACTION_PAST_TENSE = { accept: 'accepted', reject: 'rejected', start: 'started', complete: 'completed' };

/**
 * Applies a provider transition (accept / reject / start / complete) to one of their line items.
 */
async function providerTransition(caseId, serviceId, provider, action, { reason } = {}) {
  const transition = PROVIDER_TRANSITIONS[action];

  const result = await withTransaction(async (client) => {
    const caseRow = await caseRepo.lockCase(caseId, client);
    if (!caseRow) throw notFound();
    const service = await caseRepo.lockCaseService(caseId, serviceId, client);
    if (!service || service.provider_id !== provider.id) throw new AppError('Service not found', 404, 'NOT_FOUND');
    if (FINAL_CASE_STATUSES.includes(caseRow.status)) {
      throw new AppError(`The case is ${caseRow.status}`, 409, 'INVALID_CASE_STATUS');
    }
    // An insurance lab order waits for the patient to approve the lab's amount before work starts.
    if (action === 'start' && caseRow.is_insurance) {
      const request = await insuranceRepo.findByCase(caseId, client);
      if (request && request.status !== 'APPROVED') {
        throw new AppError('The patient has not approved the insurance amount yet', 409, 'INSURANCE_NOT_APPROVED');
      }
    }
    if (!transition.from.includes(service.status)) {
      throw new AppError(
        `Cannot ${action} a service that is ${service.status}`,
        409,
        'INVALID_SERVICE_STATUS'
      );
    }

    const changes = { status: transition.to };
    if (action === 'reject') changes.provider_id = null;
    await caseRepo.updateServiceStatus(service.id, changes, client);
    if (action === 'complete') await earnings.lockForCompletedLine(client, service, provider.id);

    if (action === 'reject' && caseRow.lead_provider_id === provider.id) {
      const remaining = await caseRepo.getServiceStatuses(caseId, client);
      if (!remaining.some((s) => s.provider_id === provider.id)) {
        await caseRepo.setLeadProvider(caseId, null, client);
      }
    }

    await caseRepo.addLifecycleEvent({
      case_id: caseId,
      case_service_id: service.id,
      actor_id: provider.id,
      actor_role: 'PROVIDER',
      event_type: transition.event,
      notes: action === 'reject' ? reason || null : service.item_name,
    }, client);

    const status = await syncCaseStatus(client, caseRow, provider);
    const { rows } = await client.query('SELECT full_name FROM service_providers WHERE id = $1', [provider.id]);
    return { caseRow, service, status, providerName: rows[0]?.full_name };
  });

  const { caseRow, service, status, providerName } = result;
  events.serviceProgressed({
    action: ACTION_PAST_TENSE[action],
    caseId,
    caseStatus: status,
    patientId: caseRow.patient_id,
    providerName,
    itemName: service.item_name,
    caseServiceId: service.id,
    reason,
  });
  events.emitCaseUpdated({
    caseId,
    status,
    patientId: caseRow.patient_id,
    providerIds: [provider.id, caseRow.lead_provider_id],
    event: transition.event,
    caseServiceId: service.id,
    serviceStatus: transition.to,
  });

  if (action === 'reject') return { case_id: caseId, case_service_id: service.id, status: transition.to };
  return getCaseDetail(caseId, provider);
}

// =====================================================================
// Cancellation
// =====================================================================

async function cancelService(caseId, serviceId, admin, reason) {
  const result = await withTransaction(async (client) => {
    const caseRow = await caseRepo.lockCase(caseId, client);
    if (!caseRow) throw notFound();
    if (FINAL_CASE_STATUSES.includes(caseRow.status)) {
      throw new AppError(`The case is ${caseRow.status}`, 409, 'INVALID_CASE_STATUS');
    }
    const service = await caseRepo.lockCaseService(caseId, serviceId, client);
    if (!service) throw new AppError('Case service not found for this case', 404, 'CASE_SERVICE_NOT_FOUND');
    if ([SERVICE_STATUS.COMPLETED, SERVICE_STATUS.CANCELLED].includes(service.status)) {
      throw new AppError(`Cannot cancel a ${service.status} service`, 409, 'INVALID_SERVICE_STATUS');
    }

    await caseRepo.updateServiceStatus(service.id, { status: SERVICE_STATUS.CANCELLED }, client);
    await caseRepo.addLifecycleEvent({
      case_id: caseId,
      case_service_id: service.id,
      actor_id: admin.id,
      actor_role: 'ADMIN',
      event_type: 'SERVICE_CANCELLED',
      notes: reason || service.item_name,
    }, client);
    // Cancelling the last lab test also cancels the lab home-visit fee.
    await applyPartnerRules(client, caseRow);

    const status = await syncCaseStatus(client, caseRow, admin);
    await recomputeInvoice(client, caseId, status, { forbidOverpaid: true });
    return { caseRow, service, status };
  });

  const { caseRow, service, status } = result;
  events.serviceCancelled({
    caseId,
    providerId: service.provider_id,
    itemName: service.item_name,
    caseServiceId: service.id,
  });
  events.emitCaseUpdated({
    caseId,
    status,
    patientId: caseRow.patient_id,
    providerIds: [service.provider_id],
    event: 'SERVICE_CANCELLED',
    caseServiceId: service.id,
    serviceStatus: SERVICE_STATUS.CANCELLED,
  });

  return getCaseDetail(caseId, admin);
}

/** Cancels the whole order (patient before work starts, or admin). */
async function cancelCase(caseId, user, reason) {
  const result = await withTransaction(async (client) => {
    const caseRow = await caseRepo.lockCase(caseId, client);
    if (!caseRow) throw notFound();
    if (user.role === 'PATIENT' && caseRow.patient_id !== user.id) throw notFound();
    if (FINAL_CASE_STATUSES.includes(caseRow.status) || caseRow.status === CASE_STATUS.COMPLETED) {
      throw new AppError(`Cannot cancel a ${caseRow.status} case`, 409, 'INVALID_CASE_STATUS');
    }

    const services = await caseRepo.getServiceStatuses(caseId, client);
    if (services.some((s) => [SERVICE_STATUS.IN_PROGRESS, SERVICE_STATUS.COMPLETED].includes(s.status))) {
      throw new AppError(
        user.role === 'ADMIN'
          ? 'Work already started on this case; cancel the remaining services one by one instead'
          : 'Work already started on this order; please contact support to cancel',
        409,
        'CASE_IN_PROGRESS'
      );
    }

    const invoice = await caseRepo.lockInvoice(caseId, client);
    if (invoice && Number(invoice.total_paid) > MONEY_EPSILON) {
      throw new AppError('Payments were recorded for this case. Remove them before cancelling.', 409, 'REFUND_REQUIRED');
    }

    for (const service of services) {
      if (service.status !== SERVICE_STATUS.CANCELLED) {
        await caseRepo.updateServiceStatus(service.id, { status: SERVICE_STATUS.CANCELLED }, client);
      }
    }
    await caseRepo.markCaseCancelled(caseId, { actorId: user.id, actorRole: user.role, reason }, client);
    await caseRepo.addLifecycleEvent({
      case_id: caseId,
      actor_id: user.id,
      actor_role: user.role,
      event_type: 'CASE_CANCELLED',
      notes: reason || null,
    }, client);
    await recomputeInvoice(client, caseId, CASE_STATUS.CANCELLED);

    return { caseRow, providerIds: services.map((s) => s.provider_id).filter(Boolean) };
  });

  const { caseRow, providerIds } = result;
  events.caseCancelled({
    caseId,
    cancelledByRole: user.role,
    patientId: caseRow.patient_id,
    providerIds,
    reason,
  });
  events.emitCaseUpdated({
    caseId,
    status: CASE_STATUS.CANCELLED,
    patientId: caseRow.patient_id,
    providerIds,
    event: 'CASE_CANCELLED',
  });

  return getCaseDetail(caseId, user);
}

// =====================================================================
// Appointments, closing, rating
// =====================================================================

async function addAppointment(caseId, admin, data) {
  const result = await withTransaction(async (client) => {
    const caseRow = await caseRepo.lockCase(caseId, client);
    if (!caseRow) throw notFound();
    if (FINAL_CASE_STATUSES.includes(caseRow.status)) {
      throw new AppError(`The case is ${caseRow.status}`, 409, 'INVALID_CASE_STATUS');
    }
    const service = await caseRepo.lockCaseService(caseId, data.case_service_id, client);
    if (!service) throw new AppError('Case service not found for this case', 404, 'CASE_SERVICE_NOT_FOUND');
    if (service.status === SERVICE_STATUS.CANCELLED) {
      throw new AppError('Cannot schedule a cancelled service', 409, 'INVALID_SERVICE_STATUS');
    }

    const appointment = await caseRepo.insertAppointment({
      case_service_id: service.id,
      scheduled_at: data.scheduled_at,
      type: data.type,
      notes: data.notes,
      created_by: admin.id,
    }, client);
    await caseRepo.addLifecycleEvent({
      case_id: caseId,
      case_service_id: service.id,
      actor_id: admin.id,
      actor_role: 'ADMIN',
      event_type: 'APPOINTMENT_SCHEDULED',
      notes: data.notes || null,
    }, client);

    return { caseRow, service, appointment };
  });

  const { caseRow, service, appointment } = result;
  events.appointmentScheduled({
    caseId,
    patientId: caseRow.patient_id,
    providerId: service.provider_id,
    itemName: service.item_name,
    scheduledAt: appointment.scheduled_at,
    caseServiceId: service.id,
  });
  events.emitCaseUpdated({
    caseId,
    status: caseRow.status,
    patientId: caseRow.patient_id,
    providerIds: [service.provider_id],
    event: 'APPOINTMENT_SCHEDULED',
    caseServiceId: service.id,
  });

  return appointment;
}

async function closeCase(caseId, admin, notes) {
  const result = await withTransaction(async (client) => {
    const caseRow = await caseRepo.lockCase(caseId, client);
    if (!caseRow) throw notFound();
    if (caseRow.status !== CASE_STATUS.COMPLETED) {
      throw new AppError('Only COMPLETED cases can be closed', 409, 'INVALID_CASE_STATUS');
    }

    const detail = await caseRepo.findCaseById(caseId, client);
    const services = await caseRepo.findServicesByCase(caseId, client);
    const invoice = await recomputeInvoice(client, caseId, CASE_STATUS.CLOSED);

    const providers = new Map();
    services.forEach((service) => {
      if (service.provider_id) {
        providers.set(service.provider_id, {
          provider_id: service.provider_id,
          provider_name: service.provider_name,
          provider_type: service.provider_type,
        });
      }
    });

    const snapshot = await caseRepo.createSnapshot({
      case_id: caseId,
      patient_data: {
        id: detail.patient_id,
        full_name: detail.patient_name,
        phone: detail.patient_phone,
        date_of_birth: detail.patient_dob,
        gender: detail.patient_gender,
        allergies: detail.patient_allergies,
        address: detail.address,
        area: detail.area_name_ar,
      },
      services_data: services.map((service) => ({
        id: service.id,
        item_type: service.item_type,
        item_name: service.item_name,
        service_kind: service.service_kind,
        status: service.status,
        provider_id: service.provider_id,
        provider_name: service.provider_name,
        provider_type: service.provider_type,
        original_price: service.original_price,
        bundle_price: service.bundle_price,
        completed_at: service.completed_at,
      })),
      providers_data: [...providers.values()],
      invoice_data: invoice,
    }, client);
    if (!snapshot) throw new AppError('Case snapshot is locked and cannot be modified', 409, 'CASE_SNAPSHOT_LOCKED');

    await caseRepo.markCaseClosed(caseId, admin.id, notes, client);
    await caseRepo.ensureMedicalReportRecord(caseId, client);
    await caseRepo.setInvoiceVisible(caseId, client);
    await caseRepo.addLifecycleEvent({
      case_id: caseId,
      actor_id: admin.id,
      actor_role: 'ADMIN',
      event_type: 'CASE_CLOSED',
      notes: notes || null,
    }, client);

    return { caseRow, providerIds: [...providers.keys()] };
  });

  events.caseClosed({ caseId, patientId: result.caseRow.patient_id });
  events.emitCaseUpdated({
    caseId,
    status: CASE_STATUS.CLOSED,
    patientId: result.caseRow.patient_id,
    providerIds: result.providerIds,
    event: 'CASE_CLOSED',
  });

  return getCaseDetail(caseId, admin);
}

async function rateService(caseId, serviceId, patient, { rating, comment }) {
  const rated = await withTransaction(async (client) => {
    const caseRow = await caseRepo.lockCase(caseId, client);
    if (!caseRow || caseRow.patient_id !== patient.id) throw notFound();
    const service = await caseRepo.lockCaseService(caseId, serviceId, client);
    if (!service) throw new AppError('Service not found', 404, 'NOT_FOUND');
    if (service.status !== SERVICE_STATUS.COMPLETED || !service.provider_id) {
      throw new AppError('Only completed services can be rated', 409, 'INVALID_SERVICE_STATUS');
    }

    const row = await caseRepo.insertRating({
      case_service_id: service.id,
      case_id: caseId,
      patient_id: patient.id,
      provider_id: service.provider_id,
      rating,
      comment,
    }, client);
    if (!row) throw new AppError('This service was already rated', 409, 'ALREADY_RATED');

    const { rows } = await client.query('SELECT full_name FROM service_providers WHERE id = $1', [service.provider_id]);
    return { row, providerName: rows[0]?.full_name };
  });

  events.serviceRated({
    caseId,
    providerId: rated.row.provider_id,
    providerName: rated.providerName,
    rating,
  });
  return rated.row;
}

// =====================================================================
// Guest tracking
// =====================================================================

/** Minimal, non-sensitive view of a case for the guest tracking page. */
async function getTrackingView(caseId) {
  const caseRow = await caseRepo.findCaseById(caseId);
  if (!caseRow) throw notFound();
  const [services, appointments, invoice] = await Promise.all([
    caseRepo.findServicesByCase(caseId),
    caseRepo.findAppointmentsByCase(caseId),
    caseRepo.findInvoiceByCase(caseId),
  ]);

  return {
    id: caseRow.id,
    reference: `#${caseRow.reference_number}`,
    reference_number: caseRow.reference_number,
    recipient_gender: caseRow.recipient_gender,
    recipient_age_group: caseRow.recipient_age_group,
    status: caseRow.status,
    created_at: caseRow.created_at,
    scheduled_for: caseRow.scheduled_for,
    area_name_ar: caseRow.area_name_ar,
    area_name_en: caseRow.area_name_en,
    cancel_reason: caseRow.cancel_reason,
    services: services.map((service) => ({
      id: service.id,
      item_type: service.item_type,
      item_name: service.item_name,
      service_kind: service.service_kind,
      status: service.status,
      provider_name: service.provider_name ? String(service.provider_name).split(' ')[0] : null,
      bundle_price: service.bundle_price,
    })),
    appointments: appointments.map((appointment) => ({
      case_service_id: appointment.case_service_id,
      scheduled_at: appointment.scheduled_at,
      type: appointment.type,
    })),
    invoice: invoice ? { final_amount: invoice.final_amount, payment_status: invoice.payment_status } : null,
    // Is the ID photo still needed for this order, and what the automatic check said (no names, no file).
    identity: await verification.guestOrderIdentity(caseRow),
  };
}

async function trackedCaseId(token) {
  const caseId = await caseRepo.findCaseIdByTrackingHash(hashToken(token));
  if (!caseId) throw notFound();
  return caseId;
}

async function trackCase(token) {
  return getTrackingView(await trackedCaseId(token));
}

/** Tracking page: can this order still take an ID photo? Throws before any file is read. */
async function assertTrackedIdUploadOpen(token) {
  await verification.assertGuestOrderAwaitsId(await trackedCaseId(token));
}

/** Tracking page: the guest sends the ID photo for an order that already exists. Returns the identity block. */
async function uploadTrackedIdDocument(token, file) {
  const caseId = await trackedCaseId(token);
  const result = await verification.saveGuestOrderIdDocument(caseId, file);
  events.emitCaseUpdated({ caseId, status: result.case_status, event: 'ID_UPLOADED' });
  return result.identity;
}

/** Tracking page: "contact the admin" after the automatic check refused the photo. */
async function requestTrackedIdHelp(token, note) {
  return verification.requestGuestOrderIdHelp(await trackedCaseId(token), note);
}

/**
 * Finds the guest order behind a tracking token and locks it (inside the caller's transaction).
 * Throws 404 for an unknown or already-consumed token and 409 when the order already has an account.
 */
async function lockGuestCaseByTrackingToken(client, token) {
  const caseId = await caseRepo.findCaseIdByTrackingHash(hashToken(token), client);
  if (!caseId) throw notFound();
  const caseRow = await caseRepo.lockCase(caseId, client);
  if (caseRow.patient_id) throw new AppError('This order already belongs to an account', 409, 'ALREADY_CLAIMED');
  return caseRow;
}

/** Moves a locked guest order onto a patient account: chat rooms with its providers and a lifecycle event. */
async function attachGuestCase(client, caseId, patientId) {
  await caseRepo.claimGuestCase(caseId, patientId, client);
  const services = await caseRepo.getServiceStatuses(caseId, client);
  for (const service of services) {
    if (service.provider_id && service.status !== SERVICE_STATUS.CANCELLED) {
      await chatRepo.upsertRoom({ caseServiceId: service.id, patientId, providerId: service.provider_id }, client);
    }
  }
  await caseRepo.addLifecycleEvent({
    case_id: caseId,
    actor_id: patientId,
    actor_role: 'PATIENT',
    event_type: 'CASE_CLAIMED',
  }, client);
}

/** Attaches a guest order to the logged-in patient who holds its tracking token. */
async function claimCase(patient, token) {
  const claimed = await withTransaction(async (client) => {
    const caseRow = await lockGuestCaseByTrackingToken(client, token);
    await attachGuestCase(client, caseRow.id, patient.id);
    return caseRow.id;
  });

  return getCaseDetail(claimed, patient);
}

// =====================================================================
// Ratings for providers
// =====================================================================

async function getProviderRatings(providerId, { page, limit }) {
  const offset = (page - 1) * limit;
  const [summary, data] = await Promise.all([
    caseRepo.getProviderRatingSummary(providerId),
    caseRepo.listProviderRatings(providerId, { limit, offset }),
  ]);
  return {
    summary: {
      total_ratings: summary.total_ratings,
      average_rating: Number(summary.average_rating),
    },
    data,
    pagination: {
      page,
      limit,
      total: summary.total_ratings,
      totalPages: Math.ceil(summary.total_ratings / limit),
    },
  };
}

module.exports = {
  isFileReleasedToPatient,
  // exported for tests
  deriveCaseStatus,
  toMoney,
  hashToken,
  // shared with sibling routers
  withTransaction,
  recomputeInvoice,
  syncCaseStatus,
  applyPartnerRules,
  notifyPartnerAssignments,
  sendTrackingMessage,
  findSystemService,
  actorRole,
  loadAccessibleCase,
  caseRepo,
  chatRepo,
  insuranceRepo,
  // operations
  createCase,
  addServicesByProvider,
  getCaseDetail,
  listCases,
  assignTeam,
  getCandidates,
  providerTransition,
  cancelService,
  cancelCase,
  addAppointment,
  closeCase,
  rateService,
  trackCase,
  claimCase,
  lockGuestCaseByTrackingToken,
  assertTrackedIdUploadOpen,
  uploadTrackedIdDocument,
  requestTrackedIdHelp,
  attachGuestCase,
  getProviderRatings,
};
