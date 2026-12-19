"""Speech-to-text, model and voice for one session, built from the served brain (stamped providers + keys).

Decisions (study §11):
- STT: Soniox ``stt-rt-v6`` and/or ElevenLabs Scribe. Mode ``soniox+elevenlabs`` runs Soniox with Scribe behind it
  (FallbackAdapter). The study's "both in parallel, the model picks" mode is not built: phase 0 decides whether it is
  worth it.
- LLM: the primary with one attempt, then the fallback vendor (FallbackAdapter). Claude Haiku 5.5 runs with thinking
  off and low effort (voice latency), no temperature (the model rejects it), and a ``refusal`` stop reason is an
  error, so the fallback model answers instead (the official plugin ends such a stream silently).
- TTS: ElevenLabs ``eleven_v4_turbo`` with ``eleven_flash_v2_5`` behind it, the owner's voice and settings.
"""

from __future__ import annotations

from typing import Any

from livekit.agents import APIStatusError, llm, stt, tts
from livekit.plugins import elevenlabs, soniox
from livekit.plugins.anthropic import llm as anthropic_llm

LLM_MAX_TOKENS = 600


class _RefusalAwareStream(anthropic_llm.LLMStream):
    async def _run(self) -> None:
        await super()._run()
        if getattr(self, "_stop_reason", None) == "refusal":
            raise APIStatusError("anthropic: the model declined (stop_reason=refusal)", status_code=-1,
                                 retryable=False)


# The plugin's chat() builds its module-level LLMStream; point it at the refusal-aware stream.
anthropic_llm.LLMStream = _RefusalAwareStream


class CurevieClaude(anthropic_llm.LLM):
    """Claude for voice: thinking disabled on every request (Haiku 5.5 thinks unless told not to)."""

    def chat(self, *, chat_ctx: llm.ChatContext, tools: list[llm.Tool] | None = None, **kwargs: Any) -> llm.LLMStream:
        extra = dict(kwargs.pop("extra_kwargs", None) or {})
        extra.setdefault("thinking", {"type": "disabled"})
        return super().chat(chat_ctx=chat_ctx, tools=tools, extra_kwargs=extra, **kwargs)


def _llm(choice: dict[str, str], keys: dict[str, str]) -> llm.LLM | None:
    provider, model = choice.get("provider"), choice.get("model")
    key = keys.get(provider or "")
    if not key:
        return None
    if provider == "ANTHROPIC":
        return CurevieClaude(model=model, api_key=key, effort="low", caching="ephemeral", max_tokens=LLM_MAX_TOKENS)
    if provider == "OPENAI":
        from livekit.plugins import openai
        return openai.LLM(model=model, api_key=key)
    if provider == "GOOGLE":
        from livekit.plugins import google
        return google.LLM(model=model, api_key=key)
    return None


def build_llm(brain: dict[str, Any]) -> llm.LLM:
    keys = brain["keys"]
    chain = [m for m in (_llm(brain["llm"]["primary"], keys),
                         _llm(brain["llm"].get("fallback") or {}, keys)) if m is not None]
    if not chain:
        raise RuntimeError("no model key for this session")
    return chain[0] if len(chain) == 1 else llm.FallbackAdapter(chain, attempt_timeout=8.0)


def build_stt(brain: dict[str, Any], vad: Any) -> stt.STT:
    keys, cfg = brain["keys"], brain["stt"]
    language = brain.get("language", "ar")
    engines: list[stt.STT] = []
    if "soniox" in cfg["mode"] and keys.get("SONIOX"):
        engines.append(soniox.STT(api_key=keys["SONIOX"], params=soniox.STTOptions(
            model=cfg.get("soniox_model", "stt-rt-v6"),
            language_hints=["ar", "en"] if language == "ar" else ["en", "ar"],
            # How long Soniox waits for more words when a sentence sounds unfinished, before it gives the final
            # transcript (the reply cannot start without it). Older callers pause mid-sentence, so it is above the
            # quickest setting; at 2500 such a turn took ~5 s to answer (measured 2026-12-19), so it is 1500.
            max_endpoint_delay_ms=1500,
        )))
    if "elevenlabs" in cfg["mode"] and keys.get("ELEVENLABS"):
        engines.append(elevenlabs.STT(api_key=keys["ELEVENLABS"], model=cfg.get("elevenlabs_model", "scribe_v3_live"),
                                      language_code=language, tag_audio_events=False))
    if not engines:
        raise RuntimeError("no speech-to-text key for this session")
    return engines[0] if len(engines) == 1 else stt.FallbackAdapter(engines, vad=vad)


def build_tts(brain: dict[str, Any]) -> tts.TTS:
    key, cfg = brain["keys"].get("ELEVENLABS"), brain["tts"]
    if not key or not cfg.get("voice_id"):
        raise RuntimeError("no voice for this session")
    settings = elevenlabs.VoiceSettings(stability=float(cfg.get("stability", 0.6)), similarity_boost=0.75,
                                        speed=float(cfg.get("speed", 0.9)))
    language = brain.get("language", "ar")
    voices = [elevenlabs.TTS(api_key=key, voice_id=cfg["voice_id"], model=model, voice_settings=settings,
                             language=language)
              for model in (cfg.get("model"), cfg.get("fallback_model")) if model]
    return voices[0] if len(voices) == 1 else tts.FallbackAdapter(voices)
