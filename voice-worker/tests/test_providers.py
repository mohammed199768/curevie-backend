"""Claude for voice: every request goes out with thinking off; a refusal is an error, so the fallback model answers."""

import asyncio
from types import SimpleNamespace as NS

import pytest

pytest.importorskip("livekit.plugins.anthropic")
from livekit.agents import APIError, llm  # noqa: E402

from curevie_voice import providers  # noqa: E402

BRAIN = {
    "language": "ar",
    "keys": {"ANTHROPIC": "sk-ant-test", "OPENAI": "sk-test", "ELEVENLABS": "el-test", "SONIOX": "sx-test"},
    "llm": {"primary": {"provider": "ANTHROPIC", "model": "claude-haiku-5-5"},
            "fallback": {"provider": "OPENAI", "model": "gpt-6-luna"}},
    "stt": {"mode": "soniox+elevenlabs", "soniox_model": "stt-rt-v6", "elevenlabs_model": "scribe_v3_live"},
    "tts": {"model": "eleven_v4_turbo", "fallback_model": "eleven_flash_v2_5", "voice_id": "VoiceLina12345", "speed": 0.9,
            "stability": 0.6},
}


class FakeStream:
    def __init__(self, events):
        self.events = events

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def __aiter__(self):
        async def gen():
            for event in self.events:
                yield event
        return gen()


def start_event():
    usage = NS(input_tokens=10, output_tokens=0, cache_creation_input_tokens=0, cache_read_input_tokens=0)
    return NS(type="message_start", message=NS(id="msg_1", usage=usage))


def delta_event(stop_reason):
    usage = NS(output_tokens=0, input_tokens=None, cache_creation_input_tokens=None, cache_read_input_tokens=None)
    return NS(type="message_delta", delta=NS(stop_reason=stop_reason), usage=usage)


def run_chat(model, stop_reason):
    sent = {}

    async def create(**kwargs):
        sent.update(kwargs)
        return FakeStream([start_event(), delta_event(stop_reason), NS(type="message_stop")])

    model._client.messages.create = create  # type: ignore[method-assign]
    ctx = llm.ChatContext()
    ctx.add_message(role="user", content="مرحبا")

    async def go():
        stream = model.chat(chat_ctx=ctx)
        async with stream:
            async for _ in stream:
                pass

    return sent, go


def test_thinking_is_off_and_no_temperature():
    model = providers.CurevieClaude(model="claude-haiku-5-5", api_key="sk-ant-test", effort="low", caching="ephemeral",
                                    max_tokens=600)
    sent, go = run_chat(model, "end_turn")
    asyncio.run(go())
    assert sent["thinking"] == {"type": "disabled"}
    assert sent["output_config"]["effort"] == "low"
    assert "temperature" not in sent
    assert sent["max_tokens"] == 600


def test_refusal_is_an_error():
    model = providers.CurevieClaude(model="claude-haiku-5-5", api_key="sk-ant-test", max_tokens=600)
    sent, go = run_chat(model, "refusal")
    with pytest.raises(APIError):
        asyncio.run(go())


def test_brain_builds_the_chains():
    chain = providers.build_llm(BRAIN)
    assert isinstance(chain, llm.FallbackAdapter)
    assert [type(m).__name__ for m in chain._llm_instances] == ["CurevieClaude", "LLM"]
    voice = providers.build_tts(BRAIN)
    assert type(voice).__name__ == "FallbackAdapter"
    only_claude = {**BRAIN, "llm": {"primary": BRAIN["llm"]["primary"], "fallback": None}}
    assert isinstance(providers.build_llm(only_claude), providers.CurevieClaude)
    with pytest.raises(RuntimeError):
        providers.build_llm({**BRAIN, "keys": {}})
    with pytest.raises(RuntimeError):
        providers.build_tts({**BRAIN, "tts": {**BRAIN["tts"], "voice_id": ""}})
