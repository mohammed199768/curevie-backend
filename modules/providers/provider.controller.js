const bcrypt = require('bcryptjs');
const pool = require('../../config/db');
const ProviderRepository = require('../../repositories/ProviderRepository');
const authService = require('../admin/auth.service');
const caseService = require('../cases/case.service');
const { AppError } = require('../../middlewares/errorHandler');
const { audit } = require('../../utils/logger');
const { clearLoginLockouts } = require('../../middlewares/rateLimiter');
const { paginate, paginationMeta } = require('../../utils/pagination');
const { uploadPublicMedia, deletePublicMedia, toPublicMediaUrl } = require('../../utils/storage');

const providerRepo = new ProviderRepository(pool);

// Fields a provider may change on their own profile; everything else is admin-only.
const SELF_EDITABLE_FIELDS = ['full_name', 'phone', 'is_available'];

function present(provider) {
  if (!provider) return provider;
  return {
    ...provider,
    avatar_url: toPublicMediaUrl(provider.avatar_url),
    average_rating: Number(provider.average_rating || 0),
  };
}

function auditProvider(req, action, details) {
  audit(action, {
    userId: req.user.id,
    role: req.user.role,
    targetId: req.params.id,
    targetType: 'provider',
    ip: req.ip,
    details,
  });
}

async function assertAreasExist(areaIds) {
  if (areaIds.length && (await providerRepo.countKnownAreas(areaIds)) !== areaIds.length) {
    throw new AppError('One or more areas do not exist', 400, 'INVALID_AREA');
  }
}

async function assertCoversArea(providerId, areaId) {
  if (!(await providerRepo.coversArea(providerId, areaId))) {
    throw new AppError('This area is not one of your coverage areas', 400, 'AREA_NOT_COVERED');
  }
}

async function loadProvider(id) {
  const provider = await providerRepo.getById(id);
  if (!provider) throw new AppError('Provider not found', 404, 'PROVIDER_NOT_FOUND');
  return provider;
}

async function createProvider(req, res) {
  const { area_ids: areaIds = [], password, ...profile } = req.body;
  if (await providerRepo.emailExistsGlobal(profile.email)) {
    return res.status(409).json({ message: 'Email already exists', code: 'EMAIL_EXISTS' });
  }
  await assertAreasExist(areaIds);

  const created = await providerRepo.withTransaction(async (client) => {
    const row = await providerRepo.createProvider({ ...profile, hashedPassword: await bcrypt.hash(password, 12) }, client);
    await providerRepo.replaceAreas(row.id, areaIds, client);
    return row;
  });

  audit('PROVIDER_CREATED', { userId: req.user.id, role: req.user.role, targetId: created.id, targetType: 'provider', ip: req.ip });
  return res.status(201).json(present(await providerRepo.getById(created.id)));
}

async function listProviders(req, res) {
  const { page, limit, offset } = paginate(req.query);
  const { data, total } = await providerRepo.list(req.query, { limit, offset });
  return res.json({ data: data.map(present), pagination: paginationMeta(total, page, limit) });
}

async function getProvider(req, res) {
  return res.json(present(await loadProvider(req.params.id)));
}

async function getMe(req, res) {
  return res.json(present(await loadProvider(req.user.id)));
}

async function updateProvider(req, res) {
  const isAdmin = req.user.role === 'ADMIN';
  const payload = { ...req.body };

  if (!isAdmin) {
    const forbidden = Object.keys(payload).filter((key) => !SELF_EDITABLE_FIELDS.includes(key));
    if (forbidden.length) {
      throw new AppError(`Only an admin can change: ${forbidden.join(', ')}`, 403, 'FORBIDDEN');
    }
  }

  await loadProvider(req.params.id);
  const { area_ids: areaIds, ...fields } = payload;
  if (areaIds) await assertAreasExist(areaIds);

  await providerRepo.withTransaction(async (client) => {
    if (Object.keys(fields).length) await providerRepo.updateProvider(req.params.id, fields, client);
    if (areaIds) {
      await providerRepo.replaceAreas(req.params.id, areaIds, client);
      await providerRepo.clearPlaceOutsideCoverage(req.params.id, client);
    }
  });

  // Disabling an account ends its sessions immediately.
  if (fields.is_active === false) await authService.endAllSessions(req.params.id, 'PROVIDER');

  auditProvider(req, 'PROVIDER_UPDATED', Object.keys(payload));
  return res.json(present(await providerRepo.getById(req.params.id)));
}

/**
 * The admin gives a provider a new password (a provider has no "forgot password" of his own). His sessions end,
 * and the failed-login counters of his email are forgotten so the new password works at once.
 */
async function setPassword(req, res) {
  const provider = await loadProvider(req.params.id);
  await authService.setUserPassword(req.params.id, 'PROVIDER', req.body.password);
  await clearLoginLockouts('PROVIDER', provider.email);
  auditProvider(req, 'PROVIDER_PASSWORD_SET');
  return res.json({ message: 'Password changed' });
}

async function setAvailability(req, res) {
  const { is_available: isAvailable, area_id: areaId, lat, lng } = req.body;
  if (areaId) await assertCoversArea(req.user.id, areaId);
  await providerRepo.updateProvider(req.user.id, { is_available: isAvailable });
  // Going online with a place sets it in the same step; going offline keeps the last one.
  if (areaId) await providerRepo.setCurrentPlace(req.user.id, { areaId, lat, lng });
  return res.json(present(await loadProvider(req.user.id)));
}

/** The provider says where he is working now: one of his coverage areas and, optionally, his point on the map. */
async function setPlace(req, res) {
  const { area_id: areaId, lat, lng } = req.body;
  await assertCoversArea(req.user.id, areaId);
  await providerRepo.setCurrentPlace(req.user.id, { areaId, lat, lng });
  return res.json(present(await loadProvider(req.user.id)));
}

/** The provider edits his own coverage areas (active areas only, at least one). Effective at once. */
async function setOwnAreas(req, res) {
  const areaIds = req.body.area_ids;
  if ((await providerRepo.countActiveAreas(areaIds)) !== areaIds.length) {
    throw new AppError('One or more areas do not exist', 400, 'INVALID_AREA');
  }
  await providerRepo.withTransaction(async (client) => {
    await providerRepo.replaceAreas(req.user.id, areaIds, client);
    await providerRepo.clearPlaceOutsideCoverage(req.user.id, client);
  });
  audit('PROVIDER_AREAS_SELF_UPDATED', {
    userId: req.user.id, role: req.user.role, targetId: req.user.id, targetType: 'provider', ip: req.ip, details: areaIds,
  });
  return res.json(present(await loadProvider(req.user.id)));
}

async function deleteProvider(req, res) {
  await loadProvider(req.params.id);
  const openJobs = await providerRepo.countOpenJobs(req.params.id);
  if (openJobs > 0) {
    throw new AppError(
      `Provider still has ${openJobs} open job(s). Reassign them before deleting the account.`,
      409,
      'PROVIDER_HAS_OPEN_JOBS'
    );
  }

  const row = await providerRepo.softDelete(req.params.id);
  await authService.endAllSessions(req.params.id, 'PROVIDER');
  auditProvider(req, 'PROVIDER_DELETED');
  return res.json({ message: 'Provider deleted successfully', provider: row });
}

async function getProviderRatings(req, res) {
  await loadProvider(req.params.id);
  const { page, limit } = paginate(req.query);
  return res.json(await caseService.getProviderRatings(req.params.id, { page, limit }));
}

async function uploadAvatar(req, res) {
  if (!req.file) throw new AppError('Image file is required', 400, 'NO_FILE');
  const provider = await providerRepo.getAvatarInfo(req.params.id);
  if (!provider) throw new AppError('Provider not found', 404, 'PROVIDER_NOT_FOUND');

  const avatarUrl = await uploadPublicMedia(req.file.buffer, { folder: 'providers/avatars', mimeType: req.file.mimetype });

  await providerRepo.updateAvatar(req.params.id, avatarUrl);
  if (provider.avatar_url) await deletePublicMedia(provider.avatar_url);
  auditProvider(req, 'PROVIDER_AVATAR_UPDATED');
  return res.json(present(await providerRepo.getById(req.params.id)));
}

module.exports = {
  createProvider,
  listProviders,
  getProvider,
  getMe,
  updateProvider,
  setPassword,
  setAvailability,
  setPlace,
  setOwnAreas,
  deleteProvider,
  getProviderRatings,
  uploadAvatar,
};
