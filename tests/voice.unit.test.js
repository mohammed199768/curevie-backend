/**
 * Voice engine (R-013 phase 1c): spoken money and phone words, the closed-world yes check that guards send_order,
 * the LiveKit visitor token, usage pricing and the served brain.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-access-secret';

const speech = require('../modules/assistant/speech');
const gate = require('../modules/assistant/confirm-gate');
const livekit = require('../modules/assistant/livekit');
const brain = require('../modules/assistant/brain');
const catalog = require('../modules/assistant/catalog');

test('JOD amounts are spoken in Jordanian words, never digits', () => {
  assert.equal(speech.spokenJod(2.5), 'دينارين ونص');
  assert.equal(speech.spokenJod(1), 'دينار');
  assert.equal(speech.spokenJod(15), 'خمسطعشر دينار');
  assert.equal(speech.spokenJod(0.25), 'ربع دينار');
  assert.equal(speech.spokenJod(25), 'خمسة وعشرين دينار');
  assert.equal(speech.spokenJod(3.75), 'تلات دنانير وخمسة وسبعين قرش');
  assert.equal(speech.spokenJod(0), 'صفر دينار');
  assert.doesNotMatch(speech.spokenJod(123.45), /\d/);
});

test('Jordanian mobiles are spoken digit by digit in the local 3-3-4 form, never +962', () => {
  const words = speech.spokenPhone('+962791234567');
  assert.equal(words, 'صفر سبعة تسعة، واحد اتنين تلاتة، أربعة خمسة ستة سبعة');
  assert.equal(speech.spokenPhone('0791234567'), words);
  assert.equal(speech.spokenPhone('065551234'), null);
  assert.equal(speech.localPhone('962781234567'), '0781234567');
});

test('send_order needs a clear, closed-world yes', () => {
  for (const yes of ['آه', 'اه ابعته', 'تمام شكرا', 'أكيد ابعتيه', 'yes please', 'ايوه والله', 'وابعته']) {
    assert.equal(gate.judge(yes).allowed, true, yes);
  }
  assert.equal(gate.judge('لا').reason, 'negation');
  assert.equal(gate.judge('آه بس بدي أغير العنوان').reason, 'mixed_request');
  assert.equal(gate.judge('امى شريف').reason, 'not_affirmative');
  assert.equal(gate.judge('').reason, 'no_answer');
  assert.equal(gate.judge('استنى لحظة').reason, 'negation');
  assert.equal(gate.judge('آه', 0.3).reason, 'low_confidence');
  // One letter of speech-to-text slip on a long verb.
  assert.equal(gate.judge('ابعتية').allowed, true);
});

test('the visitor token joins one room, microphone only, and dispatches the agent with the session id', () => {
  process.env.LIVEKIT_API_KEY = 'APItest';
  process.env.LIVEKIT_API_SECRET = 's'.repeat(48);
  const token = livekit.visitorToken({ room: 'cv-abc', identity: 'visitor-1', sessionId: 'abc', ttlSeconds: 300 });
  const claims = jwt.verify(token, 's'.repeat(48), { algorithms: ['HS256'] });
  assert.equal(claims.iss, 'APItest');
  assert.equal(claims.video.room, 'cv-abc');
  assert.equal(claims.video.roomJoin, true);
  assert.deepEqual(claims.video.canPublishSources, ['microphone']);
  assert.equal(claims.video.roomAdmin, undefined);
  assert.equal(claims.roomConfig.agents[0].agentName, 'curevie-voice');
  assert.deepEqual(JSON.parse(claims.roomConfig.agents[0].metadata), { session_id: 'abc' });
  assert.ok(claims.exp - claims.nbf <= 310);
});

test('usage is priced from the catalog; unknown models cost nothing', () => {
  const { price } = require('../modules/assistant/voice.service');
  assert.equal(price({ kind: 'LLM', provider: 'ANTHROPIC', model: 'claude-haiku-5-5', unit: 'INPUT_TOKENS', quantity: 1e6 }), 0.1);
  assert.equal(price({ kind: 'LLM', provider: 'ANTHROPIC', model: 'claude-haiku-5-5', unit: 'OUTPUT_TOKENS', quantity: 2e6 }), 1);
  assert.ok(Math.abs(price({ kind: 'STT', provider: 'SONIOX', model: 'stt-rt-v6', unit: 'SECONDS', quantity: 3600 }) - 0.12) < 1e-9);
  assert.equal(price({ kind: 'TTS', provider: 'ELEVENLABS', model: 'eleven_v4_turbo', unit: 'CHARACTERS', quantity: 1000 }), 0.04);
  assert.equal(price({ kind: 'TTS', provider: 'ELEVENLABS', model: 'eleven_flash_v2_5', unit: 'CHARACTERS', quantity: 1000 }), 0);
  assert.equal(price({ kind: 'LLM', provider: 'OPENAI', model: 'made-up', unit: 'INPUT_TOKENS', quantity: 1e6 }), 0);
});

test('the served brain carries the prompt in Sara order, the stamped providers and a matching sha256', () => {
  const config = { ...catalog.DEFAULT_CONFIG, persona: { ...catalog.DEFAULT_CONFIG.persona, name: 'ليلى', instructions: 'Be brief.' } };
  const out = brain.compose({
    session: { id: 's1', language: 'ar', page: '/ar' },
    config,
    keys: { ANTHROPIC: 'k' },
    rules: { require_phone: true, require_id: true },
    signedIn: false,
  });
  const order = ['## Identity', '## Health limits', '## Persona', '## This session'].map((h) => out.prompt.indexOf(h));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((i) => i >= 0));
  assert.match(out.prompt, /Your name is ليلى/);
  assert.match(out.prompt, /ID photo required: yes/);
  assert.equal(out.limits.max_seconds, 600);
  const { sha256, ...body } = out;
  assert.equal(sha256, require('crypto').createHash('sha256').update(JSON.stringify(body)).digest('hex'));
  assert.ok(out.emergency_words.includes('chest pain'));
});
