"""The agent with the real livekit-agents framework and a stand-in backend: tool schemas and the send guard."""

import asyncio
import json

import pytest

agents = pytest.importorskip("livekit.agents")
from livekit.agents import llm  # noqa: E402

from curevie_voice.agent import CurevieAgent, DialogueState  # noqa: E402

BRAIN = {"prompt": "test", "language": "ar", "texts": {"confirm_again_ar": "بتحب أبعت الطلب؟", "emergency_ar": "اتصل على 911"},
         "emergency_words": ["وجع بالصدر"]}


class FakeBackend:
    def __init__(self):
        self.calls = []

    async def tool(self, name, args):
        self.calls.append((name, args))
        if name == "order_summary":
            return {"ok": True, "data": {"summary_id": "abcdef123456"}}
        if name == "send_order":
            return {"ok": True, "data": {"sent": True}, "page": {"reference": "1001", "track_url": "https://www.curevie.net/ar/track/x"}}
        if name == "get_order":
            return {"ok": True, "data": {"order": {"name": "Voice Guest"}}}
        return {"ok": True, "data": {}}


class FakePage:
    def __init__(self):
        self.calls = []

    async def call(self, method, payload, timeout=8.0):
        self.calls.append((method, payload))
        return True


class FakeHandle:
    def __init__(self, interrupted=False):
        self.interrupted = interrupted
        self.callbacks = []

    def add_done_callback(self, cb):
        self.callbacks.append(cb)

    def finish(self):
        for cb in self.callbacks:
            cb(self)


class FakeContext:
    def __init__(self, handle=None):
        self.speech_handle = handle or FakeHandle()

    def disallow_interruptions(self):
        pass


def make():
    backend, page, state = FakeBackend(), FakePage(), DialogueState(visitor_identity="visitor-1")
    return CurevieAgent(brain=BRAIN, backend=backend, state=state, page=page), backend, page, state


def call(tool, *args, **kwargs):
    return json.loads(asyncio.run(tool(*args, **kwargs)))


def test_tools_have_schemas():
    agent, *_ = make()
    names = {t.info.name for t in agent.tools}
    assert names == {"get_booking_rules", "search_services", "ask_curevie", "find_area", "update_order", "get_order", "request_phone_code",
                     "check_phone_code", "request_id_photo", "order_summary", "send_order"}
    for tool in agent.tools:
        schema = llm.utils.build_legacy_openai_schema(tool)["function"]
        assert schema["name"] and schema["description"].strip(), schema
        assert "context" not in schema["parameters"].get("properties", {}), "RunContext is not shown to the model"
        assert "Args:" not in schema["description"], "argument docs go to the parameters"


def test_claude_accepts_the_tool_schemas():
    """Claude's strict tools refuse an enum on a field that may be null (19/12: every reply failed with
    'Enum value MALE does not match declared type'). These are the exact schemas the Claude plugin sends."""
    from livekit.agents.llm._provider_format.anthropic import to_fnc_ctx

    agent, *_ = make()
    for tool in to_fnc_ctx(llm.ToolContext(agent.tools)):
        for name, prop in tool["input_schema"].get("properties", {}).items():
            kinds = prop.get("type")
            nullable = kinds == "null" or (isinstance(kinds, list) and "null" in kinds)
            assert not ("enum" in prop and nullable), f"{tool['name']}.{name}: enum on a nullable field"


def test_gender_and_age_take_only_known_words():
    agent, backend, *_ = make()
    call(agent.update_order, recipient_gender="female", recipient_age_group="Child")
    call(agent.update_order, recipient_gender="unknown", recipient_age_group="ADULT", notes="for my mother")
    assert backend.calls[0] == ("update_order", {"recipient_gender": "FEMALE", "recipient_age_group": "CHILD"})
    assert backend.calls[1] == ("update_order", {"recipient_age_group": "ADULT", "notes": "for my mother"})


def test_send_needs_a_heard_summary_and_a_later_clear_yes():
    agent, backend, page, state = make()
    # No summary yet.
    assert call(agent.send_order, FakeContext())["status"] == "NOT_CONFIRMED"

    handle = FakeHandle()
    call(agent.order_summary, FakeContext(handle))
    assert state.summary_id == "abcdef123456" and not state.summary_heard
    # The summary is still playing: not heard.
    assert call(agent.send_order, FakeContext())["status"] == "NOT_CONFIRMED"
    handle.finish()
    assert state.summary_heard
    # Heard, but no answer after it yet.
    assert call(agent.send_order, FakeContext())["status"] == "NOT_CONFIRMED"

    state.user_turn += 1
    state.last_user_text = "آه بس غيّر العنوان"
    result = call(agent.send_order, FakeContext())
    assert result["status"] == "CONFIRMATION_UNCLEAR" and result["data"]["reason"] == "mixed_request"
    assert not any(name == "send_order" for name, _ in backend.calls)

    state.last_user_text = "آه ابعته"
    result = call(agent.send_order, FakeContext())
    assert result["ok"] is True and "page" not in result, "the page part is not shown to the model"
    sent = [args for name, args in backend.calls if name == "send_order"]
    assert sent == [{"summary_id": "abcdef123456", "summary_heard": True, "yes_text": "آه ابعته", "yes_confidence": None}]
    assert page.calls == [("curevie.show_order", {"reference": "1001", "track_url": "https://www.curevie.net/ar/track/x"})]
    assert call(agent.send_order, FakeContext())["status"] == "ALREADY_SENT"


def test_interrupted_summary_is_not_heard_and_changes_reset_it():
    agent, backend, page, state = make()
    handle = FakeHandle(interrupted=True)
    call(agent.order_summary, FakeContext(handle))
    handle.finish()
    assert not state.summary_heard

    handle = FakeHandle()
    call(agent.order_summary, FakeContext(handle))
    handle.finish()
    assert state.summary_heard
    call(agent.update_order, address="Abdoun, street 5")
    assert state.summary_id is None and not state.summary_heard


def test_id_photo_asks_for_the_name_first_and_opens_the_screen_step():
    agent, backend, page, state = make()
    result = call(agent.request_id_photo, FakeContext())
    assert result["ok"] is True
    assert page.calls == [("curevie.open_id_camera", {"name": "Voice Guest"})]
