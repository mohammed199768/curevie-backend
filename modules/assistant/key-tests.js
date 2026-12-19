/**
 * "Test key" for each voice assistant provider: one cheap read-only call that proves the key works, and asks whether
 * our allow-listed models exist for it. Nothing is generated, so a test costs nothing.
 *
 *   SONIOX      GET  https://api.soniox.com/v1/models                       Authorization: Bearer
 *   ELEVENLABS  GET  https://api.elevenlabs.io/v1/models                    xi-api-key   (+ the chosen voice)
 *   ANTHROPIC   models.retrieve(id) through the official SDK
 *   OPENAI      GET  https://api.openai.com/v1/models/{id}                  Authorization: Bearer
 *   GOOGLE      GET  https://generativelanguage.googleapis.com/v1beta/models/{id}   x-goog-api-key
 *   LIVEKIT     POST {url}/twirp/livekit.RoomService/ListRooms               Bearer JWT (roomList grant)
 *
 * Every test resolves to { ok, code?, detail?, models, voice? } and never throws for a provider answer.
 * code: INVALID_KEY (refused), UNREACHABLE (network or timeout), PROVIDER_ERROR (any other answer),
 *       MODEL_MISSING (the key works but none of our models for this provider exist).
 * limited: true when the key is real but lacks the read permission our check uses (ElevenLabs "Models: read",
 *       OpenAI api.model.read): it is accepted and its models stay unknown.
 * Secrets never appear in what is returned or logged: provider text is cut short and scrubbed.
 */
const Anthropic = require('@anthropic-ai/sdk');
const jwt = require('jsonwebtoken');
const { modelsToCheck } = require('./catalog');

const TIMEOUT_MS = 10000;

function scrub(text, secrets) {
  let out = String(text || '').replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join('***');
  }
  return out.slice(0, 160);
}

const fail = (code, detail = '') => ({ ok: false, code, detail, models: {} });

async function call(fetchImpl, url, init) {
  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    let body = null;
    const text = await res.text();
    try { body = text ? JSON.parse(text) : null; } catch (_) { body = { raw: text }; }
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, error: err };
  }
}

function errorText(body) {
  if (!body) return '';
  const e = body.error || body.detail || body;
  if (typeof e === 'string') return e;
  return e.message || e.status || body.raw || '';
}

function classify(res, secrets, { refused = [401, 403] } = {}) {
  if (res.status === 0) return fail('UNREACHABLE', res.error?.name === 'TimeoutError' ? 'timeout' : 'network');
  if (refused.includes(res.status)) return fail('INVALID_KEY', scrub(errorText(res.body), secrets));
  return fail('PROVIDER_ERROR', `HTTP ${res.status} ${scrub(errorText(res.body), secrets)}`.trim());
}

/**
 * A real key that only lacks a read permission on the endpoint we use to check it (ElevenLabs keys have separate
 * "Models: read" / "Voices: read" switches; OpenAI restricted keys have scopes such as api.model.read). The key is
 * genuine, so it is accepted; the model list stays unknown instead of failing the save.
 */
const PERMISSION_TEXT = /missing_permissions|insufficient_permissions|missing the permission|missing scopes|insufficient permissions/i;

function lacksReadPermission(res) {
  if (![401, 403].includes(res.status) || !res.body) return false;
  const e = res.body.detail || res.body.error || res.body;
  const text = typeof e === 'string' ? e : [e.status, e.code, e.type, e.message].filter(Boolean).join(' ');
  return PERMISSION_TEXT.test(text);
}

const limited = (res, secrets) => ({ ok: true, models: {}, limited: true, detail: scrub(errorText(res.body), secrets) });

function finish(models) {
  const ids = Object.keys(models);
  if (ids.length && ids.every((id) => models[id] === false)) {
    return { ok: false, code: 'MODEL_MISSING', detail: ids.join(', '), models };
  }
  return { ok: true, models };
}

async function testSoniox({ secret }, { fetchImpl }) {
  const res = await call(fetchImpl, 'https://api.soniox.com/v1/models', { headers: { Authorization: `Bearer ${secret}` } });
  if (res.status !== 200) return classify(res, [secret]);
  const list = Array.isArray(res.body) ? res.body : (res.body?.models || []);
  const available = new Set(list.map((m) => m.id || m.name));
  return finish(Object.fromEntries(modelsToCheck('SONIOX').map((id) => [id, available.has(id)])));
}

async function testElevenLabs({ secret }, { fetchImpl, voiceId }) {
  const headers = { 'xi-api-key': secret };
  const res = await call(fetchImpl, 'https://api.elevenlabs.io/v1/models', { headers });
  let result;
  if (res.status === 200) {
    const list = Array.isArray(res.body) ? res.body : (res.body?.models || []);
    const available = new Set(list.map((m) => m.model_id));
    // An empty list says nothing about our models (unknown, not missing).
    result = available.size
      ? finish(Object.fromEntries(modelsToCheck('ELEVENLABS').map((id) => [id, available.has(id)])))
      : { ok: true, models: {} };
  } else if (lacksReadPermission(res)) {
    result = limited(res, [secret]);
  } else {
    return classify(res, [secret]);
  }
  if (voiceId && result.ok) {
    const voice = await call(fetchImpl, `https://api.elevenlabs.io/v1/voices/${encodeURIComponent(voiceId)}`, { headers });
    // A voice that cannot be read is reported, not a failed key: the admin can pick another voice. A key without
    // "Voices: read" cannot tell, so nothing is said about the voice.
    if (voice.status === 200) result.voice = { id: voiceId, found: true, name: scrub(voice.body?.name, [secret]).slice(0, 60) };
    else if (!lacksReadPermission(voice)) result.voice = { id: voiceId, found: false };
  }
  return result;
}

async function testAnthropic({ secret }, { fetchImpl }) {
  const client = new Anthropic({
    apiKey: secret,
    authToken: null,
    baseURL: 'https://api.anthropic.com',
    maxRetries: 0,
    timeout: TIMEOUT_MS,
    ...(fetchImpl === globalThis.fetch ? {} : { fetch: fetchImpl }),
  });
  const models = {};
  for (const id of modelsToCheck('ANTHROPIC')) {
    try {
      await client.models.retrieve(id);
      models[id] = true;
    } catch (err) {
      if (err instanceof Anthropic.NotFoundError) {
        models[id] = false;
      } else if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
        return fail('INVALID_KEY', scrub(err.message, [secret]));
      } else if (err instanceof Anthropic.APIConnectionError) {
        return fail('UNREACHABLE', err instanceof Anthropic.APIConnectionTimeoutError ? 'timeout' : 'network');
      } else if (err instanceof Anthropic.APIError) {
        return fail('PROVIDER_ERROR', `HTTP ${err.status} ${scrub(err.message, [secret])}`.trim());
      } else {
        throw err;
      }
    }
  }
  return finish(models);
}

async function testOpenAI({ secret }, { fetchImpl }) {
  const models = {};
  for (const id of modelsToCheck('OPENAI')) {
    const res = await call(fetchImpl, `https://api.openai.com/v1/models/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    if (res.status === 200) models[id] = true;
    else if (res.status === 404) models[id] = false;
    else if (lacksReadPermission(res)) return limited(res, [secret]);
    else return classify(res, [secret]);
  }
  return finish(models);
}

async function testGoogle({ secret }, { fetchImpl }) {
  const models = {};
  for (const id of modelsToCheck('GOOGLE')) {
    const res = await call(fetchImpl, `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(id)}`, {
      headers: { 'x-goog-api-key': secret },
    });
    if (res.status === 200) models[id] = true;
    else if (res.status === 404) models[id] = false;
    // Google answers a bad key with 400 API_KEY_INVALID.
    else return classify(res, [secret], { refused: [400, 401, 403] });
  }
  return finish(models);
}

/** wss://x.livekit.cloud or https://x.livekit.cloud → https origin. Rejects anything else. */
function livekitHttpUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch (_) { return null; }
  if (!['wss:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
  const host = parsed.hostname;
  if (host === 'localhost' || /^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.')) return null;
  return `https://${parsed.host}`;
}

async function testLiveKit({ secret, apiKey, url }, { fetchImpl }) {
  const origin = livekitHttpUrl(url);
  if (!origin) return fail('PROVIDER_ERROR', 'invalid url');
  const token = jwt.sign({ video: { roomList: true } }, secret, { issuer: apiKey, expiresIn: 60, algorithm: 'HS256' });
  const res = await call(fetchImpl, `${origin}/twirp/livekit.RoomService/ListRooms`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (res.status !== 200) return classify(res, [secret, token]);
  return { ok: true, models: {} };
}

const TESTS = {
  SONIOX: testSoniox,
  ELEVENLABS: testElevenLabs,
  ANTHROPIC: testAnthropic,
  OPENAI: testOpenAI,
  GOOGLE: testGoogle,
  LIVEKIT: testLiveKit,
};

/**
 * credentials: { secret, apiKey?, url? } (apiKey and url for LIVEKIT).
 * options: { voiceId? (ELEVENLABS), fetchImpl? (tests) }.
 */
async function testKey(provider, credentials, { voiceId = '', fetchImpl = globalThis.fetch } = {}) {
  const test = TESTS[provider];
  if (!test) throw new Error(`Unknown provider ${provider}`);
  return test(credentials, { voiceId, fetchImpl });
}

module.exports = { testKey, livekitHttpUrl, scrub };
