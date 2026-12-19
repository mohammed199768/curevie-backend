/**
 * Voice assistant settings: sealing of provider keys, the provider key tests (with a stand-in for the network),
 * and the readiness check that guards the on/off switch.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-access-secret';

const sealed = require('../utils/sealed-secret');
const { testKey, livekitHttpUrl, scrub } = require('../modules/assistant/key-tests');
const catalog = require('../modules/assistant/catalog');

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fake fetch that answers from a table of URL prefixes and records every call. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const href = String(url instanceof Request ? url.url : url);
    const headers = new Headers(init.headers || (url instanceof Request ? url.headers : undefined));
    calls.push({ url: href, method: init.method || 'GET', headers });
    for (const [prefix, answer] of routes) {
      if (href.startsWith(prefix)) return typeof answer === 'function' ? answer(href, headers) : answer.clone();
    }
    throw new TypeError('fetch failed');
  };
  fn.calls = calls;
  return fn;
}

test('sealed secrets open only for their own context and survive adding the server key', () => {
  const saved = process.env.ASSISTANT_CREDENTIAL_KEY;
  delete process.env.ASSISTANT_CREDENTIAL_KEY;
  try {
    const value = sealed.seal('sk-secret-value-1234', 'assistant-key:OPENAI');
    assert.match(value, /^enc:v2:jwt:/);
    assert.ok(!value.includes('sk-secret'), 'the plain key is not in the sealed value');
    assert.equal(sealed.open(value, 'assistant-key:OPENAI'), 'sk-secret-value-1234');
    assert.equal(sealed.open(value, 'assistant-key:GOOGLE'), null, 'copied into another row it does not open');
    assert.equal(sealed.open(value.slice(0, -2) + 'AA', 'assistant-key:OPENAI'), null, 'tampering is detected');
    assert.equal(sealed.open('enc:v1:abc', 'assistant-key:OPENAI'), null);
    assert.equal(sealed.needsReseal(value), false);

    process.env.ASSISTANT_CREDENTIAL_KEY = 'ab'.repeat(32);
    assert.equal(sealed.open(value, 'assistant-key:OPENAI'), 'sk-secret-value-1234', 'older values still open');
    assert.equal(sealed.needsReseal(value), true);
    const fresh = sealed.seal('sk-secret-value-1234', 'assistant-key:OPENAI');
    assert.match(fresh, /^enc:v2:k1:/);
    assert.notEqual(fresh, sealed.seal('sk-secret-value-1234', 'assistant-key:OPENAI'), 'a new IV every time');

    process.env.ASSISTANT_CREDENTIAL_KEY = 'cd'.repeat(32);
    assert.equal(sealed.open(fresh, 'assistant-key:OPENAI'), null, 'a different server key cannot open it');
  } finally {
    if (saved === undefined) delete process.env.ASSISTANT_CREDENTIAL_KEY; else process.env.ASSISTANT_CREDENTIAL_KEY = saved;
  }
});

test('Soniox key test: works, refused, unreachable', async () => {
  const ok = fakeFetch([['https://api.soniox.com/v1/models', json(200, { models: [{ id: 'stt-rt-v6' }, { id: 'stt-async-v4' }] })]]);
  const good = await testKey('SONIOX', { secret: 'soniox-key-1234' }, { fetchImpl: ok });
  assert.deepEqual(good, { ok: true, models: { 'stt-rt-v6': true } });
  assert.equal(ok.calls[0].headers.get('authorization'), 'Bearer soniox-key-1234');

  const refused = await testKey('SONIOX', { secret: 'soniox-key-1234' }, {
    fetchImpl: fakeFetch([['https://api.soniox.com', json(401, { message: 'Invalid API key soniox-key-1234' })]]),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'INVALID_KEY');
  assert.ok(!refused.detail.includes('soniox-key-1234'), 'the key is scrubbed from provider text');

  const down = await testKey('SONIOX', { secret: 'soniox-key-1234' }, { fetchImpl: fakeFetch([]) });
  assert.equal(down.code, 'UNREACHABLE');

  const old = await testKey('SONIOX', { secret: 'soniox-key-1234' }, {
    fetchImpl: fakeFetch([['https://api.soniox.com', json(200, { models: [{ id: 'stt-rt-v5' }] })]]),
  });
  assert.equal(old.code, 'MODEL_MISSING', 'a key without our model cannot be used');
});

test('ElevenLabs key test checks the speech models and reports the chosen voice', async () => {
  const fetchImpl = fakeFetch([
    ['https://api.elevenlabs.io/v1/models', json(200, [{ model_id: 'eleven_v4_turbo' }, { model_id: 'eleven_multilingual_v2' }])],
    ['https://api.elevenlabs.io/v1/voices/VoiceLina123', json(200, { voice_id: 'VoiceLina123', name: 'Lina' })],
    ['https://api.elevenlabs.io/v1/voices/', json(404, { detail: { status: 'voice_not_found' } })],
  ]);
  const result = await testKey('ELEVENLABS', { secret: 'xi-key-5678' }, { fetchImpl, voiceId: 'VoiceLina123' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, { eleven_v4_turbo: true, eleven_flash_v2_5: false });
  assert.deepEqual(result.voice, { id: 'VoiceLina123', found: true, name: 'Lina' });
  assert.equal(fetchImpl.calls[0].headers.get('xi-api-key'), 'xi-key-5678');

  const unknownVoice = await testKey('ELEVENLABS', { secret: 'xi-key-5678' }, { fetchImpl, voiceId: 'NoSuchVoice99' });
  assert.equal(unknownVoice.ok, true, 'a voice that is not found does not fail the key');
  assert.deepEqual(unknownVoice.voice, { id: 'NoSuchVoice99', found: false });
});

test('ElevenLabs and OpenAI keys that only lack a read permission are accepted; wrong keys are still refused', async () => {
  // ElevenLabs keys have separate permissions; a speech-only key cannot list models or read voices.
  const noModelsRead = { detail: { status: 'missing_permissions', message: 'The API key you used is missing the permission models_read to execute this operation.' } };
  const noVoicesRead = { detail: { code: 'insufficient_permissions', message: 'You do not have the required permissions for this action.' } };
  const speechOnly = await testKey('ELEVENLABS', { secret: 'xi-key-5678' }, {
    fetchImpl: fakeFetch([
      ['https://api.elevenlabs.io/v1/models', json(401, noModelsRead)],
      ['https://api.elevenlabs.io/v1/voices/', json(403, noVoicesRead)],
    ]),
    voiceId: 'VoiceLina123',
  });
  assert.equal(speechOnly.ok, true);
  assert.equal(speechOnly.limited, true);
  assert.deepEqual(speechOnly.models, {}, 'models stay unknown, so readiness does not call them unavailable');
  assert.equal(speechOnly.voice, undefined, 'nothing is said about a voice the key cannot read');
  assert.match(speechOnly.detail, /models_read/);

  const wrong = await testKey('ELEVENLABS', { secret: 'xi-key-5678' }, {
    fetchImpl: fakeFetch([['https://api.elevenlabs.io/v1/models', json(401, { detail: { type: 'authentication_error', code: 'invalid_api_key', message: 'Invalid API key' } })]]),
  });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'INVALID_KEY');

  const emptyList = await testKey('ELEVENLABS', { secret: 'xi-key-5678' }, {
    fetchImpl: fakeFetch([['https://api.elevenlabs.io/v1/models', json(200, [])]]),
  });
  assert.equal(emptyList.ok, true, 'an empty list is not proof that our models are missing');

  const restricted = await testKey('OPENAI', { secret: 'sk-openai-1' }, {
    fetchImpl: fakeFetch([['https://api.openai.com', json(401, { error: { message: 'You have insufficient permissions for this operation. Missing scopes: api.model.read.' } })]]),
  });
  assert.equal(restricted.ok, true);
  assert.equal(restricted.limited, true);
});

test('Anthropic key test goes through the SDK and marks models that do not exist', async () => {
  const fetchImpl = fakeFetch([
    ['https://api.anthropic.com/v1/models/claude-haiku-5-5', (href, headers) => (
      // SDK 1.x sends the key as a bearer token; older releases used x-api-key.
      [headers.get('x-api-key'), headers.get('authorization')].some((v) => v === 'sk-ant-good-key' || v === 'Bearer sk-ant-good-key')
        ? json(200, { id: 'claude-haiku-5-5', type: 'model', display_name: 'Claude Haiku 5.5', created_at: '2026-10-01T00:00:00Z' })
        : json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
    )],
    ['https://api.anthropic.com/v1/models/', json(404, { type: 'error', error: { type: 'not_found_error', message: 'model not found' } })],
  ]);
  const good = await testKey('ANTHROPIC', { secret: 'sk-ant-good-key' }, { fetchImpl });
  assert.deepEqual(good, { ok: true, models: { 'claude-haiku-5-5': true, 'claude-sonnet-5-5': false } });

  const bad = await testKey('ANTHROPIC', { secret: 'sk-ant-bad-key' }, { fetchImpl });
  assert.equal(bad.code, 'INVALID_KEY');

  const down = await testKey('ANTHROPIC', { secret: 'sk-ant-good-key' }, { fetchImpl: fakeFetch([]) });
  assert.equal(down.code, 'UNREACHABLE');
});

test('OpenAI and Gemini key tests', async () => {
  const openai = await testKey('OPENAI', { secret: 'sk-openai-1' }, {
    fetchImpl: fakeFetch([['https://api.openai.com/v1/models/gpt-6-luna', json(200, { id: 'gpt-6-luna' })]]),
  });
  assert.deepEqual(openai, { ok: true, models: { 'gpt-6-luna': true } });
  const openaiBad = await testKey('OPENAI', { secret: 'sk-openai-1' }, {
    fetchImpl: fakeFetch([['https://api.openai.com', json(401, { error: { message: 'Incorrect API key provided: sk-openai-1' } })]]),
  });
  assert.equal(openaiBad.code, 'INVALID_KEY');
  assert.ok(!openaiBad.detail.includes('sk-openai-1'));

  const gemini = await testKey('GOOGLE', { secret: 'AIza-test' }, {
    fetchImpl: fakeFetch([['https://generativelanguage.googleapis.com/v1beta/models/', (href, headers) => (
      headers.get('x-goog-api-key') === 'AIza-test' ? json(200, { name: 'models/gemini-3.5-flash-lite' }) : json(400, {})
    )]]),
  });
  assert.equal(gemini.ok, true);
  const geminiBad = await testKey('GOOGLE', { secret: 'AIza-bad' }, {
    fetchImpl: fakeFetch([['https://generativelanguage.googleapis.com', json(400, { error: { status: 'INVALID_ARGUMENT', message: 'API key not valid' } })]]),
  });
  assert.equal(geminiBad.code, 'INVALID_KEY', 'Google answers a bad key with 400');
});

test('LiveKit key test signs a short room-list token and accepts only a real host', async () => {
  const fetchImpl = fakeFetch([['https://curevie-abc.livekit.cloud/twirp/livekit.RoomService/ListRooms', json(200, { rooms: [] })]]);
  const result = await testKey('LIVEKIT', { secret: 'lk-secret-xyz-1234567890', apiKey: 'APIabc123', url: 'wss://curevie-abc.livekit.cloud' }, { fetchImpl });
  assert.deepEqual(result, { ok: true, models: {} });
  const auth = fetchImpl.calls[0].headers.get('authorization');
  const claims = require('jsonwebtoken').verify(auth.replace('Bearer ', ''), 'lk-secret-xyz-1234567890');
  assert.equal(claims.iss, 'APIabc123');
  assert.deepEqual(claims.video, { roomList: true });
  assert.ok(claims.exp - claims.iat <= 60);
  assert.equal(fetchImpl.calls[0].method, 'POST');

  assert.equal(livekitHttpUrl('wss://x.livekit.cloud/'), 'https://x.livekit.cloud');
  assert.equal(livekitHttpUrl('http://x.livekit.cloud'), null);
  assert.equal(livekitHttpUrl('wss://localhost:7880'), null);
  assert.equal(livekitHttpUrl('wss://10.0.0.5'), null);
  assert.equal(livekitHttpUrl('wss://user:pw@x.livekit.cloud'), null);
  const badUrl = await testKey('LIVEKIT', { secret: 's', apiKey: 'k', url: 'https://127.0.0.1' }, { fetchImpl });
  assert.equal(badUrl.ok, false);
});

test('scrub removes secrets and keeps provider text short', () => {
  assert.equal(scrub('bad key abc123def', ['abc123def']), 'bad key ***');
  assert.equal(scrub('x'.repeat(500), []).length, 160);
});

test('readiness lists every missing piece before the assistant can be switched on', () => {
  const { readiness } = require('../modules/assistant/assistant.service');
  const config = JSON.parse(JSON.stringify(catalog.DEFAULT_CONFIG));
  const none = catalog.PROVIDERS.map((provider) => ({ provider, configured: false }));
  const empty = readiness(config, none);
  assert.equal(empty.ready, false);
  const items = empty.missing.map((m) => `${m.item}:${m.provider || ''}`).sort();
  assert.deepEqual(items, [
    'KEY_MISSING:ANTHROPIC', 'KEY_MISSING:ELEVENLABS', 'KEY_MISSING:LIVEKIT', 'KEY_MISSING:OPENAI', 'KEY_MISSING:SONIOX',
    'VOICE_MISSING:ELEVENLABS',
  ]);

  const ok = (provider, models = {}) => ({ provider, configured: true, status: 'OK', models });
  const keys = [
    ok('LIVEKIT'), ok('SONIOX', { 'stt-rt-v6': true }), ok('ANTHROPIC', { 'claude-haiku-5-5': true }),
    ok('OPENAI', { 'gpt-6-luna': false }), ok('ELEVENLABS', { eleven_v4_turbo: true }), { provider: 'GOOGLE', configured: false },
  ];
  config.tts.voice_id = 'VoiceLina123';
  const almost = readiness(config, keys);
  assert.deepEqual(almost.missing, [{ item: 'MODEL_UNAVAILABLE', provider: 'OPENAI', model: 'gpt-6-luna' }]);

  config.llm.fallback = null;
  config.stt.mode = 'elevenlabs';
  assert.deepEqual(readiness(config, keys), { ready: true, missing: [] }, 'no fallback and no Soniox: those keys are not needed');
  config.limits.daily_usd = 0;
  assert.deepEqual(readiness(config, keys).missing, [{ item: 'BUDGET_ZERO' }]);
});
