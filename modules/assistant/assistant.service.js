/**
 * Voice assistant settings for the admin: provider keys (sealed), the non-secret configuration, readiness, spend
 * against the caps, and the session log. The voice engine (phase 1c) reads the same data through openKey(),
 * getConfig() and spend().
 */
const pool = require('../../config/db');
const SettingsRepository = require('../../repositories/SettingsRepository');
const { AppError } = require('../../middlewares/errorHandler');
const sealed = require('../../utils/sealed-secret');
const catalog = require('./catalog');
const keyTests = require('./key-tests');
const { logger } = require('../../utils/logger');
const livekit = require('./livekit');

const settingsRepo = new SettingsRepository(pool);
const CONFIG_KEY = 'assistant.config';
const TIME_ZONE = 'Asia/Amman';

const sealContext = (provider) => `assistant-key:${provider}`;

/** Stored configuration over the defaults, so a setting added later has a value before the admin saves. */
async function getConfig() {
  const stored = (await settingsRepo.get(CONFIG_KEY)) || {};
  const base = catalog.DEFAULT_CONFIG;
  return {
    enabled: stored.enabled === true,
    stt: { ...base.stt, ...stored.stt },
    llm: {
      primary: { ...base.llm.primary, ...stored.llm?.primary },
      fallback: stored.llm && 'fallback' in stored.llm ? stored.llm.fallback : { ...base.llm.fallback },
    },
    tts: { ...base.tts, ...stored.tts },
    persona: { ...base.persona, ...stored.persona },
    limits: { ...base.limits, ...stored.limits },
  };
}

function keyView(row) {
  return {
    provider: row.provider,
    configured: true,
    hint: row.hint,
    status: row.status,
    models: row.models || {},
    last_tested_at: row.last_tested_at,
    last_error: row.last_error,
    // LIVEKIT only: the server URL and API key id are not secret.
    url: row.extra?.url || null,
    api_key: row.extra?.api_key || null,
    updated_at: row.updated_at,
  };
}

async function listKeys() {
  const { rows } = await pool.query(
    `SELECT provider, hint, extra, status, models, last_tested_at, last_error, updated_at
       FROM assistant_provider_keys`
  );
  const byProvider = new Map(rows.map((row) => [row.provider, keyView(row)]));
  return catalog.PROVIDERS.map((provider) => byProvider.get(provider) || { provider, configured: false });
}

/** Which providers the current choices need. LiveKit needs no key here when this server runs it (.env.livekit). */
function neededProviders(config) {
  const needed = new Set(['ELEVENLABS', config.llm.primary.provider]);
  if (!livekit.settings().configured) needed.add('LIVEKIT');
  if (config.stt.mode.includes('soniox')) needed.add('SONIOX');
  if (config.llm.fallback) needed.add(config.llm.fallback.provider);
  return [...needed];
}

/**
 * What is still missing before the assistant can be switched on. Each item: { item, provider?, model? }.
 *   KEY_MISSING / KEY_NOT_TESTED / KEY_FAILED / MODEL_UNAVAILABLE / VOICE_MISSING / VOICE_NOT_FOUND / BUDGET_ZERO
 */
function readiness(config, keys) {
  const missing = [];
  const byProvider = new Map(keys.map((key) => [key.provider, key]));
  for (const provider of neededProviders(config)) {
    const key = byProvider.get(provider);
    if (!key?.configured) missing.push({ item: 'KEY_MISSING', provider });
    else if (key.status === 'FAILED') missing.push({ item: 'KEY_FAILED', provider });
    else if (key.status !== 'OK') missing.push({ item: 'KEY_NOT_TESTED', provider });
  }
  const chosen = [
    ['ANTHROPIC', 'OPENAI', 'GOOGLE'].includes(config.llm.primary.provider) && config.llm.primary,
    config.llm.fallback,
    config.stt.mode.includes('soniox') && { provider: 'SONIOX', model: config.stt.soniox_model },
    { provider: 'ELEVENLABS', model: config.tts.model },
  ].filter(Boolean);
  for (const { provider, model } of chosen) {
    if (byProvider.get(provider)?.models?.[model] === false) missing.push({ item: 'MODEL_UNAVAILABLE', provider, model });
  }
  if (!config.tts.voice_id) missing.push({ item: 'VOICE_MISSING', provider: 'ELEVENLABS' });
  if (!(config.limits.daily_usd > 0) || !(config.limits.monthly_usd > 0)) missing.push({ item: 'BUDGET_ZERO' });
  return { ready: missing.length === 0, missing };
}

/** Money spent today and this month (Amman calendar), from the usage log. */
async function spend() {
  const { rows } = await pool.query(
    `SELECT
       COALESCE(SUM(cost_usd) FILTER (
         WHERE created_at >= (date_trunc('day', NOW() AT TIME ZONE $1) AT TIME ZONE $1)), 0) AS today,
       COALESCE(SUM(cost_usd), 0) AS month
       FROM assistant_usage
      WHERE created_at >= (date_trunc('month', NOW() AT TIME ZONE $1) AT TIME ZONE $1)`,
    [TIME_ZONE]
  );
  const active = await pool.query("SELECT COUNT(*)::int AS n FROM assistant_sessions WHERE status = 'ACTIVE'");
  return {
    today_usd: Number(rows[0].today),
    month_usd: Number(rows[0].month),
    active_sessions: active.rows[0].n,
  };
}

async function overview() {
  const [config, keys, money] = await Promise.all([getConfig(), listKeys(), spend()]);
  return {
    config,
    keys,
    readiness: readiness(config, keys),
    spend: { ...money, daily_cap_usd: config.limits.daily_usd, monthly_cap_usd: config.limits.monthly_usd },
    catalog: catalog.publicCatalog(),
    // The audio server runs on this VPS: the admin's LiveKit key card is not needed.
    livekit_self_hosted: livekit.settings().configured,
  };
}

/** Saves the configuration. Switching on is refused until everything it needs is ready. */
async function saveConfig(value, adminId) {
  if (value.enabled) {
    const check = readiness(value, await listKeys());
    if (!check.ready) {
      throw new AppError('The voice assistant is not ready to be switched on', 400, 'ASSISTANT_NOT_READY', {
        missing: check.missing,
      });
    }
  }
  await settingsRepo.set(CONFIG_KEY, value, adminId);
  return getConfig();
}

function credentialsFrom(provider, input) {
  return provider === 'LIVEKIT'
    ? { secret: input.api_token, apiKey: input.api_key, url: input.url }
    : { secret: input.api_token };
}

async function storedRow(provider) {
  const { rows } = await pool.query('SELECT * FROM assistant_provider_keys WHERE provider = $1', [provider]);
  return rows[0] || null;
}

/** Tests a new key and stores it sealed only if the provider accepts it. */
async function saveKey(provider, input, adminId) {
  const config = await getConfig();
  const credentials = credentialsFrom(provider, input);
  const result = await keyTests.testKey(provider, credentials, { voiceId: config.tts.voice_id });
  // The detail is the provider's own text, already cut short and scrubbed of the key.
  if (!result.ok || result.limited) {
    logger.warn(`assistant key test ${provider}: ${result.ok ? 'accepted, limited key' : result.code} ${result.detail || ''}`.trim());
  }
  if (!result.ok) {
    throw new AppError('The provider did not accept this key; nothing was saved', 400, 'KEY_TEST_FAILED', {
      reason: result.code,
      detail: result.detail || '',
      models: result.models,
    });
  }
  const extra = provider === 'LIVEKIT' ? { url: input.url, api_key: input.api_key } : {};
  await pool.query(
    `INSERT INTO assistant_provider_keys
       (provider, sealed_secret, hint, extra, status, models, last_tested_at, last_error, updated_by, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, 'OK', $5::jsonb, NOW(), NULL, $6, NOW())
     ON CONFLICT (provider) DO UPDATE SET
       sealed_secret = EXCLUDED.sealed_secret, hint = EXCLUDED.hint, extra = EXCLUDED.extra, status = 'OK',
       models = EXCLUDED.models, last_tested_at = NOW(), last_error = NULL,
       updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [
      provider,
      sealed.seal(credentials.secret, sealContext(provider)),
      credentials.secret.slice(-4),
      JSON.stringify(extra),
      JSON.stringify(result.models || {}),
      adminId,
    ]
  );
  return { key: keyView(await storedRow(provider)), voice: result.voice || null };
}

/** The stored credentials for the voice engine, or null. Never send these to a browser. */
async function openKey(provider) {
  const row = await storedRow(provider);
  if (!row) return null;
  const secret = sealed.open(row.sealed_secret, sealContext(provider));
  if (!secret) return null;
  return provider === 'LIVEKIT' ? { secret, apiKey: row.extra?.api_key, url: row.extra?.url } : { secret };
}

/** Tests the stored key again and records the result. */
async function retestKey(provider) {
  const row = await storedRow(provider);
  if (!row) throw new AppError('No key is saved for this provider', 404, 'KEY_NOT_FOUND');
  const credentials = await openKey(provider);
  const config = await getConfig();
  const result = credentials
    ? await keyTests.testKey(provider, credentials, { voiceId: config.tts.voice_id })
    // Sealed with a key the server no longer has (ASSISTANT_CREDENTIAL_KEY or JWT_SECRET changed).
    : { ok: false, code: 'KEY_UNREADABLE', detail: '', models: {} };
  const error = result.ok ? null : `${result.code}${result.detail ? `: ${result.detail}` : ''}`.slice(0, 200);
  // A successful test re-seals a value written under an older server key.
  const reseal = result.ok && sealed.needsReseal(row.sealed_secret);
  await pool.query(
    `UPDATE assistant_provider_keys
        SET status = $2, models = CASE WHEN $3::jsonb = '{}'::jsonb THEN models ELSE $3::jsonb END,
            last_tested_at = NOW(), last_error = $4, sealed_secret = COALESCE($5, sealed_secret)
      WHERE provider = $1`,
    [
      provider,
      result.ok ? 'OK' : 'FAILED',
      JSON.stringify(result.models || {}),
      error,
      reseal ? sealed.seal(credentials.secret, sealContext(provider)) : null,
    ]
  );
  return { key: keyView(await storedRow(provider)), ok: result.ok, reason: result.ok ? null : result.code, voice: result.voice || null };
}

/** Removes a key. The assistant is switched off if it needed that provider. */
async function deleteKey(provider, adminId) {
  const { rowCount } = await pool.query('DELETE FROM assistant_provider_keys WHERE provider = $1', [provider]);
  if (!rowCount) throw new AppError('No key is saved for this provider', 404, 'KEY_NOT_FOUND');
  const config = await getConfig();
  let switchedOff = false;
  if (config.enabled && neededProviders(config).includes(provider)) {
    await settingsRepo.set(CONFIG_KEY, { ...config, enabled: false }, adminId);
    switchedOff = true;
  }
  return { switched_off: switchedOff };
}

async function listSessions({ page, limit }) {
  const offset = (page - 1) * limit;
  const [list, count] = await Promise.all([
    pool.query(
      `SELECT s.id, s.status, s.end_reason, s.page, s.providers, s.started_at, s.ended_at, s.duration_seconds,
              s.cost_usd, s.patient_id, p.full_name AS patient_name, s.case_id, c.reference_number AS case_reference
         FROM assistant_sessions s
         LEFT JOIN patients p ON p.id = s.patient_id
         LEFT JOIN cases c ON c.id = s.case_id
        ORDER BY s.started_at DESC
        LIMIT $1 OFFSET $2`,
      [limit, offset]
    ),
    pool.query('SELECT COUNT(*)::int AS total FROM assistant_sessions'),
  ]);
  return {
    data: list.rows.map((row) => ({ ...row, cost_usd: Number(row.cost_usd) })),
    total: count.rows[0].total,
  };
}

module.exports = {
  CONFIG_KEY,
  getConfig,
  listKeys,
  readiness,
  spend,
  overview,
  saveConfig,
  saveKey,
  retestKey,
  deleteKey,
  openKey,
  listSessions,
};
