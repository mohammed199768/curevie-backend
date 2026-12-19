"""Metered usage for the backend's caps: quantities only; the backend prices them from its catalog.

From the framework's metrics: model tokens (input, cached input, output), seconds of audio heard by speech-to-text,
and characters spoken. Sent in batches; the backend answers whether the call must stop (budget reached, switched off).
"""

from __future__ import annotations

from typing import Any

_PROVIDERS = (("anthropic", "ANTHROPIC"), ("openai", "OPENAI"), ("google", "GOOGLE"), ("gemini", "GOOGLE"),
              ("elevenlabs", "ELEVENLABS"), ("soniox", "SONIOX"))


def provider_of(*hints: str | None) -> str | None:
    text = " ".join(h for h in hints if h).lower()
    for needle, provider in _PROVIDERS:
        if needle in text:
            return provider
    return None


class UsageMeter:
    def __init__(self, brain: dict[str, Any]) -> None:
        self.brain = brain
        self.pending: list[dict[str, Any]] = []

    def _default_model(self, kind: str, provider: str | None) -> str | None:
        b = self.brain
        if kind == "LLM":
            for choice in (b["llm"].get("primary") or {}, b["llm"].get("fallback") or {}):
                if choice.get("provider") == provider:
                    return choice.get("model")
        if kind == "STT":
            return b["stt"].get("soniox_model") if provider == "SONIOX" else b["stt"].get("elevenlabs_model")
        if kind == "TTS":
            return b["tts"].get("model")
        return None

    def add(self, metrics: Any) -> None:
        kind = getattr(metrics, "type", "")
        meta = getattr(metrics, "metadata", None)
        model = getattr(meta, "model_name", None) if meta else None
        provider = provider_of(getattr(meta, "model_provider", None) if meta else None, getattr(metrics, "label", None),
                               model)
        if not provider:
            return
        if kind == "llm_metrics":
            model = model or self._default_model("LLM", provider)
            cached = int(getattr(metrics, "prompt_cached_tokens", 0) or 0)
            prompt = int(getattr(metrics, "prompt_tokens", 0) or 0)
            for unit, qty in (("INPUT_TOKENS", max(prompt - cached, 0)), ("CACHED_TOKENS", cached),
                              ("OUTPUT_TOKENS", int(getattr(metrics, "completion_tokens", 0) or 0))):
                if qty:
                    self.pending.append({"provider": provider, "kind": "LLM", "model": model, "quantity": qty, "unit": unit})
        elif kind == "stt_metrics":
            seconds = float(getattr(metrics, "audio_duration", 0) or 0)
            if seconds > 0:
                self.pending.append({"provider": provider, "kind": "STT", "model": model or self._default_model("STT", provider),
                                     "quantity": round(seconds, 3), "unit": "SECONDS"})
        elif kind == "tts_metrics":
            chars = int(getattr(metrics, "characters_count", 0) or 0)
            if chars:
                self.pending.append({"provider": provider, "kind": "TTS", "model": model or self._default_model("TTS", provider),
                                     "quantity": chars, "unit": "CHARACTERS"})

    def take(self) -> list[dict[str, Any]]:
        items, self.pending = self.pending[:200], self.pending[200:]
        return items
