/**
 * Live voice sessions (R-013 phase 1c, study §6.6): a visitor starts one from the site, the voice worker claims it,
 * reports usage (priced here, never by the worker) and ends it. Caps: on/off switch, readiness, daily and monthly
 * budget, concurrent sessions, sessions per IP per hour.
 */
const crypto = require('crypto');
const pool = require('../../config/db');
const { AppError } = require('../../middlewares/errorHandler');
const assistant = require('./assistant.service');
const catalog = require('./catalog');
const livekit = require('./livekit');
const brain = require('./brain');
const voiceTools = require('./voice-tools');
const knowledge = require('./knowledge');

// A session nobody joined within this time, or that outlived its limit by this much, no longer counts as active.
const UNCLAIMED_GRACE_SECONDS = 120;
const OVERTIME_GRACE_SECONDS = 120;
const TRANSCRIPT_DAYS = 30;
const JOIN_WINDOW_SECONDS = 300;

const ipHash = (ip) => crypto.createHmac('sha256', process.env.JWT_SECRET || 'curevie').update(String(ip || '')).digest('hex');

/** LiveKit is served by this VPS when its keys are in the environment (.env.livekit). */
const selfHostedLivekit = () => livekit.settings().configured;

/**
 * Readiness as the admin sees it. Visitor sessions need this server's LiveKit (.env.livekit): a LiveKit Cloud key
 * entered in the admin is not used by the voice engine.
 */
async function availability() {
  const [config, keys] = await Promise.all([assistant.getConfig(), assistant.listKeys()]);
  const check = assistant.readiness(config, keys);
  return { config, keys, ready: check.ready && selfHostedLivekit(), missing: check.missing };
}

/** Closes sessions that were never joined or ran past their limit (the worker died), and old transcripts. */
async function sweep(maxSeconds) {
  await pool.query(
    `UPDATE assistant_sessions
        SET status = 'ENDED', end_reason = CASE WHEN claimed_at IS NULL THEN 'NOT_JOINED' ELSE 'TIMED_OUT' END,
            ended_at = NOW(),
            duration_seconds = CASE WHEN claimed_at IS NULL THEN 0 ELSE EXTRACT(EPOCH FROM NOW() - claimed_at)::int END
      WHERE status = 'ACTIVE'
        AND ((claimed_at IS NULL AND started_at < NOW() - ($1::int * INTERVAL '1 second'))
          OR started_at < NOW() - ($2::int * INTERVAL '1 second'))`,
    [UNCLAIMED_GRACE_SECONDS, maxSeconds + OVERTIME_GRACE_SECONDS + JOIN_WINDOW_SECONDS]
  );
  await pool.query(
    `UPDATE assistant_sessions SET transcript = NULL
      WHERE transcript IS NOT NULL AND started_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [TRANSCRIPT_DAYS]
  );
}

/** Public: is the voice button shown? Never says why not (no internals to visitors). */
async function status() {
  const { config, ready } = await availability();
  if (!config.enabled || !ready) return { available: false };
  const money = await assistant.spend();
  const underBudget = money.today_usd < config.limits.daily_usd && money.month_usd < config.limits.monthly_usd;
  return { available: underBudget, max_minutes: config.limits.max_minutes_per_session };
}

/**
 * Starts a session for a visitor who agreed to the consent text. Returns where and how to join.
 * Refusals: ASSISTANT_UNAVAILABLE (off, not ready, over budget), ASSISTANT_BUSY (concurrent cap),
 * TOO_MANY_SESSIONS (per-IP cap).
 */
async function startSession({ ip, patientId, page, language, pageTools = 0 }) {
  const { config, ready } = await availability();
  if (!config.enabled || !ready) throw new AppError('The voice assistant is not available', 503, 'ASSISTANT_UNAVAILABLE');
  await sweep(config.limits.max_minutes_per_session * 60);

  const money = await assistant.spend();
  if (money.today_usd >= config.limits.daily_usd || money.month_usd >= config.limits.monthly_usd) {
    throw new AppError('The voice assistant is not available', 503, 'ASSISTANT_UNAVAILABLE');
  }
  const hash = ipHash(ip);
  const client = await pool.connect();
  let session;
  try {
    await client.query('BEGIN');
    // One start at a time, so two visitors cannot both take the last free slot.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('assistant_sessions_start'))");
    const { rows: counts } = await client.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
              COUNT(*) FILTER (WHERE ip_hash = $1 AND started_at > NOW() - INTERVAL '1 hour')::int AS from_ip
         FROM assistant_sessions
        WHERE status = 'ACTIVE' OR (ip_hash = $1 AND started_at > NOW() - INTERVAL '1 hour')`,
      [hash]
    );
    if (counts[0].active >= config.limits.max_concurrent) {
      throw new AppError('All voice lines are busy. Try again in a few minutes.', 503, 'ASSISTANT_BUSY');
    }
    if (counts[0].from_ip >= config.limits.sessions_per_ip_per_hour) {
      throw new AppError('Too many voice sessions from this device. Try again later.', 429, 'TOO_MANY_SESSIONS');
    }
    const providers = {
      stt: config.stt,
      llm: config.llm,
      tts: { model: config.tts.model, fallback_model: config.tts.fallback_model, voice_id: config.tts.voice_id },
    };
    const { rows } = await client.query(
      `INSERT INTO assistant_sessions (patient_id, page, status, providers, ip_hash, consent_at, language, page_tools)
       VALUES ($1, $2, 'ACTIVE', $3::jsonb, $4, NOW(), $5, $6)
       RETURNING id`,
      [patientId || null, page || null, JSON.stringify(providers), hash, language === 'en' ? 'en' : 'ar',
        Number(pageTools) || 0]
    );
    session = rows[0];
    const room = `cv-${session.id}`;
    await client.query('UPDATE assistant_sessions SET room = $2 WHERE id = $1', [session.id, room]);
    session.room = room;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const token = livekit.visitorToken({
    room: session.room,
    identity: `visitor-${session.id.slice(0, 8)}`,
    sessionId: session.id,
    ttlSeconds: JOIN_WINDOW_SECONDS,
  });
  return {
    session_id: session.id,
    url: livekit.settings().publicUrl,
    token,
    max_minutes: config.limits.max_minutes_per_session,
  };
}

const KEY_PROVIDERS = (config) => {
  const needed = new Set(['ELEVENLABS', config.llm.primary.provider]);
  if (config.llm.fallback) needed.add(config.llm.fallback.provider);
  if (config.stt.mode.includes('soniox')) needed.add('SONIOX');
  return [...needed];
};

/**
 * The worker takes the session (once) and gets its brain: providers, prompt, texts and the keys it needs.
 * The providers are those stamped when the session started; the keys are the current ones.
 */
async function claimSession(sessionId) {
  const { rows } = await pool.query(
    `UPDATE assistant_sessions SET claimed_at = NOW()
      WHERE id = $1 AND status = 'ACTIVE' AND claimed_at IS NULL
      RETURNING id, patient_id, page, language, providers, page_tools`,
    [sessionId]
  );
  const session = rows[0];
  if (!session) throw new AppError('Session cannot be claimed', 409, 'SESSION_NOT_CLAIMABLE');
  const current = await assistant.getConfig();
  // A running call keeps its stamped providers and models; the persona and limits are the current ones.
  const config = { ...current, stt: session.providers.stt, llm: session.providers.llm, tts: { ...current.tts, ...session.providers.tts } };
  const keys = {};
  for (const provider of KEY_PROVIDERS(config)) {
    const key = await assistant.openKey(provider);
    if (key) keys[provider] = key.secret;
  }
  return brain.compose({
    session,
    config,
    keys,
    rules: await voiceTools.rules(),
    signedIn: Boolean(session.patient_id),
    offer: await knowledge.overview().catch(() => null),
    // A page that understands the page tools gets the form filled on the screen: version 1 wired only the guest
    // booking popup, version 2 also the signed-in order page. Anything else has the order taken by voice.
    mode: session.page_tools >= 2 || (session.page_tools === 1 && !session.patient_id) ? 'page' : 'voice',
  });
}

/** Prices one usage item from the catalog. Unknown model or unit → recorded at no cost (catalog.js rule). */
function price(item) {
  const q = Number(item.quantity) || 0;
  if (item.kind === 'LLM') {
    const model = catalog.LLM_MODELS.find((m) => m.provider === item.provider && m.id === item.model);
    if (!model) return 0;
    const per = { INPUT_TOKENS: model.input, OUTPUT_TOKENS: model.output, CACHED_TOKENS: model.cached_input }[item.unit];
    return per ? (q * per) / 1e6 : 0;
  }
  if (item.kind === 'STT' && item.unit === 'SECONDS') {
    const model = catalog.STT_MODELS.find((m) => m.provider === item.provider && m.id === item.model);
    return model?.per_hour ? (q * model.per_hour) / 3600 : 0;
  }
  if (item.kind === 'TTS' && item.unit === 'CHARACTERS') {
    const model = catalog.TTS_MODELS.find((m) => m.provider === item.provider && m.id === item.model);
    return model?.per_1k_chars ? (q * model.per_1k_chars) / 1000 : 0;
  }
  return 0;
}

/** Records usage for an active session and says whether the call must stop (budget reached). */
async function recordUsage(sessionId, items) {
  const { rows } = await pool.query("SELECT id, status FROM assistant_sessions WHERE id = $1", [sessionId]);
  if (!rows[0]) throw new AppError('Session not found', 404, 'NOT_FOUND');
  let total = 0;
  for (const item of items) {
    const cost = Math.round(price(item) * 1e6) / 1e6;
    total += cost;
    await pool.query(
      `INSERT INTO assistant_usage (session_id, provider, kind, model, quantity, unit, cost_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [sessionId, item.provider, item.kind, item.model || null, item.quantity, item.unit, cost]
    );
  }
  await pool.query('UPDATE assistant_sessions SET cost_usd = cost_usd + $2 WHERE id = $1', [sessionId, total]);
  const [config, money] = await Promise.all([assistant.getConfig(), assistant.spend()]);
  const overBudget = money.today_usd >= config.limits.daily_usd || money.month_usd >= config.limits.monthly_usd;
  return { recorded_usd: total, stop: overBudget || !config.enabled, reason: overBudget ? 'BUDGET' : !config.enabled ? 'SWITCHED_OFF' : null };
}

async function endSession(sessionId, { reason, transcript, failed }) {
  const { rowCount } = await pool.query(
    `UPDATE assistant_sessions
        SET status = $2, end_reason = $3, ended_at = NOW(),
            duration_seconds = EXTRACT(EPOCH FROM NOW() - COALESCE(claimed_at, started_at))::int,
            transcript = $4::jsonb,
            draft = draft - 'phone_token' - 'id_document_token'
      WHERE id = $1 AND status = 'ACTIVE'`,
    [sessionId, failed ? 'FAILED' : 'ENDED', reason, transcript ? JSON.stringify(transcript) : null]
  );
  return { ended: rowCount > 0 };
}

module.exports = { status, startSession, claimSession, recordUsage, endSession, price, availability, selfHostedLivekit };
