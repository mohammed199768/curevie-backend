/**
 * What the admin may choose for the voice assistant, with list prices in US dollars.
 * Ids and prices come from the R-013 study (curevie-docs/plans/R-013-voice-agent-study.md, checked 2026-12-19).
 * The key test asks each provider whether these models exist for the owner's key, so a renamed model shows up there.
 * A price of null means it was not checked: such usage is recorded at no cost until a price is added here.
 */

const PROVIDERS = ['SONIOX', 'ELEVENLABS', 'ANTHROPIC', 'OPENAI', 'GOOGLE', 'LIVEKIT'];
const LLM_PROVIDERS = ['ANTHROPIC', 'OPENAI', 'GOOGLE'];

// Prices per million tokens.
const LLM_MODELS = [
  { provider: 'ANTHROPIC', id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', input: 0.10, output: 0.50, cached_input: 0.01 },
  { provider: 'ANTHROPIC', id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', input: 2.00, output: 10.00, cached_input: 0.10 },
  { provider: 'OPENAI', id: 'gpt-6-luna', label: 'GPT-6 Luna', input: 0.10, output: 0.50, cached_input: null },
  { provider: 'GOOGLE', id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', input: 0.30, output: 2.50, cached_input: null },
];

// Prices per hour of audio.
const STT_MODELS = [
  { provider: 'SONIOX', id: 'stt-rt-v6', label: 'Soniox v6', per_hour: 0.12 },
  { provider: 'ELEVENLABS', id: 'scribe_v3_live', label: 'Scribe v3 live', per_hour: 0.22 },
  { provider: 'ELEVENLABS', id: 'scribe_v2_realtime', label: 'Scribe v2 realtime', per_hour: 0.22 },
];

// Prices per 1,000 characters.
const TTS_MODELS = [
  { provider: 'ELEVENLABS', id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', per_1k_chars: 0.04 },
  { provider: 'ELEVENLABS', id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', per_1k_chars: null },
];

const STT_MODES = ['soniox', 'elevenlabs', 'soniox+elevenlabs'];
const TONES = ['warm', 'simple', 'formal'];

// Decisions in the study (section 11): Haiku first, GPT-6 Luna as the other vendor, Soniox with Scribe in parallel for
// the pilot, v4 Turbo with Flash behind it, $5 a day and $100 a month. Off until the owner switches it on.
const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  stt: { mode: 'soniox+elevenlabs', soniox_model: 'stt-rt-v6', elevenlabs_model: 'scribe_v3_live' },
  llm: {
    primary: { provider: 'ANTHROPIC', model: 'claude-haiku-5-5' },
    fallback: { provider: 'OPENAI', model: 'gpt-6-luna' },
  },
  tts: { model: 'eleven_v4_turbo', fallback_model: 'eleven_flash_v2_5', voice_id: '', voice_name: '', speed: 0.9, stability: 0.6 },
  persona: {
    name: '',
    tone: 'warm',
    greeting: 'أهلاً وسهلاً! أنا هون أساعدك تطلب زيارتك. شو بتحب نطلب اليوم؟',
    instructions: '',
  },
  limits: {
    daily_usd: 5,
    monthly_usd: 100,
    max_minutes_per_session: 10,
    max_concurrent: 3,
    sessions_per_ip_per_hour: 3,
  },
});

const llmModel = (provider, id) => LLM_MODELS.find((m) => m.provider === provider && m.id === id) || null;

/** The allow-listed model ids a provider's key test should look for. */
function modelsToCheck(provider) {
  return [
    ...LLM_MODELS.filter((m) => m.provider === provider).map((m) => m.id),
    ...STT_MODELS.filter((m) => m.provider === provider && provider === 'SONIOX').map((m) => m.id),
    // ElevenLabs lists its speech models (TTS) at /v1/models; Scribe is not listed there.
    ...TTS_MODELS.filter((m) => m.provider === provider).map((m) => m.id),
  ];
}

function publicCatalog() {
  return {
    providers: PROVIDERS,
    llm_providers: LLM_PROVIDERS,
    llm_models: LLM_MODELS,
    stt_models: STT_MODELS,
    tts_models: TTS_MODELS,
    stt_modes: STT_MODES,
    tones: TONES,
  };
}

module.exports = {
  PROVIDERS,
  LLM_PROVIDERS,
  LLM_MODELS,
  STT_MODELS,
  TTS_MODELS,
  STT_MODES,
  TONES,
  DEFAULT_CONFIG,
  llmModel,
  modelsToCheck,
  publicCatalog,
};
