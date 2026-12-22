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
    from curevie_voice.agent import MODE_TOOLS
    assert names == set(MODE_TOOLS["voice"]) | set(MODE_TOOLS["page"])
    assert set(MODE_TOOLS["voice"]) == {"get_booking_rules", "search_services", "ask_curevie", "find_area", "update_order",
                                        "get_order", "request_phone_code", "check_phone_code", "request_id_photo",
                                        "order_summary", "send_order"}
    # Working the screen never comes with a tool that sends an order.
    assert not {"send_order", "update_order", "order_summary"} & set(MODE_TOOLS["page"])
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


def test_words_before_a_tool_call_are_not_spoken():
    from curevie_voice.agent import FILLER_MAX_CHARS, _without_filler

    def text(content):
        return llm.ChatChunk(id="c", delta=llm.ChoiceDelta(role="assistant", content=content))

    def tool():
        call = llm.FunctionToolCall(name="ask_curevie", arguments="{}", call_id="t1")
        return llm.ChatChunk(id="c", delta=llm.ChoiceDelta(role="assistant", tool_calls=[call]))

    usage = llm.ChatChunk(id="c", usage=llm.CompletionUsage(completion_tokens=1, prompt_tokens=1, total_tokens=2))

    def run(chunks):
        async def source():
            for chunk in chunks:
                yield chunk

        async def collect():
            return [c async for c in _without_filler(source())]

        out = asyncio.run(collect())
        return ("".join(c.delta.content or "" for c in out if c.delta),
                sum(len(c.delta.tool_calls) for c in out if c.delta), usage in out)

    # A filler, then a lookup: only the lookup goes on (and the usage numbers).
    assert run([text("هذا سؤال عن كيورفي، "), text("خليني أتأكد."), tool(), usage]) == ("", 1, True)
    # A plain short answer is spoken whole, at the end of the reply.
    assert run([text("ممكن تعيدها؟"), usage]) == ("ممكن تعيدها؟", 0, True)
    # A real answer runs past the held part and is spoken in order; a later tool call drops nothing.
    long = ["كلمة " * 10, "ثانية " * 10, "ثالثة"]
    assert sum(map(len, long[:2])) > FILLER_MAX_CHARS
    assert run([*map(text, long), tool(), usage]) == ("".join(long), 1, True)


class ScreenPage:
    """A stand-in page for the page tools: answers `curevie.page` calls and can report events."""

    def __init__(self, bridge_state):
        from curevie_voice.agent import PageBridge
        self.asked = []
        self.answer = {"ok": True, "screen": {"page": "home", "form": {"step": "contact"}}}
        self.bridge = PageBridge(room=None, state=bridge_state)
        self.expect, self.forget, self.outcome, self.deliver = (self.bridge.expect, self.bridge.forget,
                                                                self.bridge.outcome, self.bridge.deliver)

    async def ask(self, op, timeout=8.0, **payload):
        self.asked.append((op, payload))
        return self.answer


class RefBackend(FakeBackend):
    async def tool(self, name, args):
        self.calls.append((name, args))
        if name == "resolve_ref" and args["ref"].startswith("S"):
            return {"ok": True, "data": {"kind": "NURSING", "name": "غيار جرح"},
                    "page": {"entry": {"type": "service", "id": "service-id", "name": "غيار جرح", "price": 25.15}}}
        if name == "resolve_ref" and args["ref"].startswith("A"):
            return {"ok": True, "data": {"kind": "AREA", "name": "الجبيهة"}, "page": {"area": {"id": "area-id", "name": "الجبيهة"}}}
        return {"ok": False, "status": "UNKNOWN_REF", "guidance": "Use a ref."}


def make_page():
    state = DialogueState(visitor_identity="visitor-1")
    backend, page = RefBackend(), ScreenPage(state)
    return CurevieAgent(brain=BRAIN, backend=backend, state=state, page=page), backend, page


def test_choose_service_gives_the_screen_the_entry_and_the_model_no_id():
    agent, backend, page = make_page()
    out = call(agent.choose_service, FakeContext(), ref="S1")
    assert page.asked == [("pick", {"entry": {"type": "service", "id": "service-id", "name": "غيار جرح", "price": 25.15}})]
    assert out["ok"] and out["picked"]["name"] == "غيار جرح"
    assert "service-id" not in json.dumps(out), "the model never sees a catalog id"
    # A ref that is not a service opens nothing.
    assert call(agent.choose_service, FakeContext(), ref="X9")["ok"] is False
    assert len(page.asked) == 1


def test_fill_form_normalises_what_was_said_and_reports_what_it_could_not_type():
    agent, backend, page = make_page()
    out = call(agent.fill_form, FakeContext(), name=" أحمد علي ", phone="+962 79 123 4567", gender="female",
               age_group="adult", area_ref="A1", phone_code="12 34 56", visit_time="2026-12-20T10:30:00")
    op, payload = page.asked[0]
    assert op == "fill"
    assert payload["fields"] == {"name": "أحمد علي", "phone": "0791234567", "gender": "FEMALE", "age_group": "ADULT",
                                 "area": {"id": "area-id", "name": "الجبيهة"}, "phone_code": "123456",
                                 "visit_time": "2026-12-20T10:30"}
    assert out["spoken"]["phone"].startswith("صفر سبعة تسعة"), "the number is read back in words"
    assert "area-id" not in json.dumps(out)
    # A landline and a short code are not typed; the model is told why.
    bad = call(agent.fill_form, FakeContext(), phone="064123456", phone_code="123")
    assert bad["ok"] is False and set(bad["problems"]) == {"phone", "phone_code"}
    assert len(page.asked) == 1


def test_the_agent_cannot_press_send_and_waits_for_a_button_outcome():
    agent, backend, page = make_page()
    refused = call(agent.press_button, FakeContext(), button="send")
    assert refused["ok"] is False and refused["status"] == "NOT_YOURS" and page.asked == []

    async def press_then_event():
        task = asyncio.ensure_future(agent.press_button(FakeContext(), button="send_code"))
        await asyncio.sleep(0.01)
        assert page.deliver({"type": "code_sent"}) is True, "the waiting tool takes the event"
        return json.loads(await task)

    out = asyncio.run(press_then_event())
    assert out["result"] == {"type": "code_sent"}
    assert [op for op, _ in page.asked] == ["press", "read"]
    # With nothing waiting, an event is left for the worker to speak about.
    assert page.deliver({"type": "order_sent", "reference": "1042"}) is False


def test_a_silent_screen_is_reported_not_guessed():
    agent, backend, page = make_page()
    page.answer = None
    for out in (call(agent.read_page), call(agent.open_page, FakeContext(), page="nursing"),
                call(agent.fill_form, FakeContext(), name="أحمد علي"), call(agent.point_at, target="send")):
        assert out["ok"] is False and out["status"] == "SCREEN_UNAVAILABLE"


def test_order_numbers_are_spoken_digit_by_digit():
    from curevie_voice.agent import spoken_digits
    assert spoken_digits("CV-1042") == "واحد صفر أربعة اتنين"



def test_a_phone_number_said_in_groups_reaches_the_model_put_together():
    agent, *_ = make()
    message = llm.ChatMessage(role="user", content=["077 966 71 68."])
    asyncio.run(agent.on_user_turn_completed(llm.ChatContext.empty(), message))
    assert agent.state.last_user_text == "077 966 71 68.", "the yes check and the transcript see only their words"
    assert len(message.content) == 2 and "0779667168" in message.content[1]
    plain = llm.ChatMessage(role="user", content=["بدي ممرض"])
    asyncio.run(agent.on_user_turn_completed(llm.ChatContext.empty(), plain))
    assert plain.content == ["بدي ممرض"]
