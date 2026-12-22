"""The Curevie voice agent: the model's tools, the confirm gate, the emergency line and the page bridge.

Tools forward to the backend (voice-tools.js), which re-checks everything. The worker adds what only it can know:
- the order summary was actually HEARD (its speech played to the end, not interrupted), and
- the visitor's NEXT answer was a clear, closed-world yes (confirm_gate.py),
before send_order goes to the backend, which checks the summary hash and the yes again (Sara's confirm guard).

Page bridge (LiveKit RPC, the visitor's page answers only calls from the agent):
- worker → page  ``curevie.open_id_camera`` {name}   opens the ID photo step on the screen
- worker → page  ``curevie.show_order``     {reference, track_url}
- page → worker  ``curevie.id_photo_done``  {token}  the ID upload token from POST /verification/id-document

Two toolsets, picked by the brain's ``mode`` (backend brain.js):
- ``voice``: the order tools (update_order … send_order): the assistant builds and sends the order itself.
- ``page``:  the page tools (open_page, read_page, choose_service, fill_form, press_button, point_at): the assistant
  works the booking form on the visitor's screen and the visitor taps send. They go through one RPC:
  worker → page  ``curevie.page``        {op: read|open|pick|fill|press|point, …} → {ok, …, screen}
  page → worker  ``curevie.page_event``  {type: code_sent|code_error|phone_verified|id_accepted|id_failed|
                                          order_sent|order_error, …}  what happened on the screen
"""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass, field
from typing import Any, AsyncIterable, AsyncIterator

from livekit.agents import Agent, ModelSettings, RunContext, StopResponse, function_tool, llm

from . import confirm_gate
from .backend import Backend, BackendError
from .speech import DIGIT_WORDS, DigitCollector, is_emergency, local_mobile, spoken_mobile

log = logging.getLogger("curevie.voice")


@dataclass
class DialogueState:
    visitor_identity: str | None = None
    user_turn: int = 0
    last_user_text: str = ""
    last_user_confidence: float | None = None
    summary_id: str | None = None
    summary_heard: bool = False
    summary_heard_turn: int = -1
    order_sent: bool = False
    page_events: list[dict[str, Any]] = field(default_factory=list)

    def forget_summary(self) -> None:
        self.summary_id, self.summary_heard, self.summary_heard_turn = None, False, -1


# The tools of each mode (see the module docstring). Tools in neither list are never given to the model.
SHARED_TOOLS = ("get_booking_rules", "search_services", "ask_curevie", "find_area")
MODE_TOOLS = {
    "voice": SHARED_TOOLS + ("update_order", "get_order", "request_phone_code", "check_phone_code",
                             "request_id_photo", "order_summary", "send_order"),
    "page": SHARED_TOOLS + ("open_page", "read_page", "choose_service", "fill_form", "press_button", "point_at"),
}
# What a button press on the screen is waited for (the page reports the outcome as an event).
PRESS_OUTCOMES = {"send_code": ("code_sent", "code_error"), "confirm_code": ("phone_verified", "code_error")}
SCREEN_DOWN = {"ok": False, "status": "SCREEN_UNAVAILABLE",
               "guidance": "The screen did not answer. Tell them to do this step by hand, and keep helping with words."}


def _for_model(result: dict[str, Any]) -> str:
    """The tool result the model sees: never the page-only part."""
    return json.dumps({k: v for k, v in result.items() if k != "page"}, ensure_ascii=False)


def _one_of(value: str | None, allowed: tuple[str, ...]) -> str | None:
    """The value in upper case when it is one of the allowed words, else None (the field is left out)."""
    word = (value or "").strip().upper()
    return word if word in allowed else None


# A line said before a lookup («خليني أتأكد…») is this short; a real answer runs past it and is spoken as it comes.
FILLER_MAX_CHARS = 80


async def _without_filler(chunks: AsyncIterable[Any]) -> AsyncIterator[Any]:
    """The model's reply without the words it says just before a tool call.

    Those words play first and the real answer starts only after them (about two seconds later than it could), and
    they tend to describe the lookup, not help the caller. The first FILLER_MAX_CHARS of text are held back: a tool
    call arriving meanwhile drops them; more text, or the end of the reply, releases them.
    """
    held: list[Any] = []
    held_chars = 0
    open_ = False  # past the held part: everything goes straight through
    async for chunk in chunks:
        delta = getattr(chunk, "delta", None)
        if open_ or delta is None:
            yield chunk
        elif delta.tool_calls:
            held.clear()
            open_ = True
            yield chunk
        elif delta.content:
            held.append(chunk)
            held_chars += len(delta.content)
            if held_chars > FILLER_MAX_CHARS:
                open_ = True
                for kept in held:
                    yield kept
                held.clear()
        else:
            yield chunk
    for kept in held:
        yield kept


class CurevieAgent(Agent):
    def __init__(self, *, brain: dict[str, Any], backend: Backend, state: DialogueState, page: Any) -> None:
        super().__init__(instructions=brain["prompt"])
        self.brain = brain
        self.backend = backend
        self.state = state
        self.page = page  # PageBridge
        self.texts = brain["texts"]
        self.lang = brain.get("language", "ar")
        self.digits = DigitCollector()

    def text(self, key: str) -> str:
        return self.texts.get(f"{key}_{self.lang}") or self.texts.get(f"{key}_ar", "")

    async def _tool(self, name: str, args: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return await self.backend.tool(name, args or {})
        except BackendError as err:
            log.warning("tool %s failed: %s", name, err.code or err.status)
            return {"ok": False, "status": "UNAVAILABLE",
                    "guidance": "This step is not working right now. Apologise and offer to finish on the screen."}

    # ---------------------------------------------------------------- model

    def llm_node(self, chat_ctx: llm.ChatContext, tools: list[llm.Tool], model_settings: ModelSettings) -> Any:
        return _without_filler(Agent.default.llm_node(self, chat_ctx, tools, model_settings))

    # ---------------------------------------------------------------- turn hooks

    async def on_user_turn_completed(self, turn_ctx: llm.ChatContext, new_message: llm.ChatMessage) -> None:
        text = new_message.text_content or ""
        self.state.user_turn += 1
        self.state.last_user_text = text
        self.state.last_user_confidence = getattr(new_message, "transcript_confidence", None)
        if is_emergency(text, self.brain.get("emergency_words", [])):
            # The fixed line, spoken by the worker, never left to the model.
            self.session.say(self.text("emergency"), allow_interruptions=False)
            raise StopResponse()
        # Digits said in groups are counted here, not by the model (speech.DigitCollector).
        note = self.digits.note(text)
        if note:
            new_message.content.append(note)

    # ---------------------------------------------------------------- tools

    @function_tool
    async def get_booking_rules(self) -> str:
        """Whether this booking needs a phone code and an ID photo, and the lab home-visit fee."""
        return _for_model(await self._tool("get_booking_rules"))

    @function_tool
    async def search_services(self, query: str) -> str:
        """Find services, lab tests or packages in Curevie's catalog by what the person needs, in their own words
        (Arabic or English), e.g. «ممرض يغير على جرح», «إبرة», «صورة صدر», «فحص سكري». Best match first.
        Results have a ref (S1, P2) to add with update_order, a name, its kind and group, a short "about", whether it
        needs fasting, and a price with spoken words.

        Args:
            query: what the person needs, in their words
        """
        return _for_model(await self._tool("search_services", {"query": query}))

    @function_tool
    async def ask_curevie(self, question: str) -> str:
        """Answer a question about Curevie itself, not a service: how it works, working hours and contact, payment
        (cash, CliQ), the report after a visit, insurance for lab tests, who comes, how fast, why a phone code or ID.

        Args:
            question: the person's question, in their words
        """
        return _for_model(await self._tool("ask_curevie", {"question": question}))

    @function_tool
    async def find_area(self, query: str) -> str:
        """Find the served area of Amman by name, e.g. «الجبيهة». Results have a ref (A1) for update_order.

        Args:
            query: the area name the person said
        """
        return _for_model(await self._tool("find_area", {"query": query}))

    @function_tool
    async def update_order(
        self,
        add_items: list[str] | None = None,
        remove_items: list[str] | None = None,
        area_ref: str | None = None,
        address: str | None = None,
        name: str | None = None,
        phone: str | None = None,
        scheduled_for: str | None = None,
        notes: str | None = None,
        # Plain strings, checked below: Claude refuses a tool whose optional field is an enum that allows null
        # (strict schema {"type": ["string", "null"], "enum": [..., null]}), and then the whole reply fails.
        recipient_gender: str | None = None,
        recipient_age_group: str | None = None,
    ) -> str:
        """Change the order being built. Send only what changed. Returns the whole order and what is still missing.

        Args:
            add_items: refs from search_services to add (S1, P2)
            remove_items: refs to remove
            area_ref: a ref from find_area (A1)
            address: street, building and landmark in the person's words
            name: the full name of the person ordering (guests only)
            phone: their Jordanian mobile as digits, e.g. 0791234567
            scheduled_for: the visit time as ISO 8601 with +03:00, only if they asked for a specific time
            notes: who the visit is for if not them, and anything the team should know
            recipient_gender: the patient's gender if known: MALE or FEMALE
            recipient_age_group: CHILD or ADULT, if known
        """
        recipient_gender = _one_of(recipient_gender, ("MALE", "FEMALE"))
        recipient_age_group = _one_of(recipient_age_group, ("CHILD", "ADULT"))
        args = {k: v for k, v in {
            "add_items": add_items, "remove_items": remove_items, "area_ref": area_ref, "address": address,
            "name": name, "phone": phone, "scheduled_for": scheduled_for, "notes": notes,
            "recipient_gender": recipient_gender, "recipient_age_group": recipient_age_group,
        }.items() if v not in (None, [], "")}
        if not args:
            return _for_model({"ok": False, "status": "NOTHING_TO_CHANGE", "guidance": "Pass the fields that changed."})
        self.state.forget_summary()
        return _for_model(await self._tool("update_order", args))

    @function_tool
    async def get_order(self) -> str:
        """The order as it is now, with what is still missing."""
        return _for_model(await self._tool("get_order"))

    @function_tool
    async def request_phone_code(self) -> str:
        """Send a 6-digit code to the order's mobile number (WhatsApp or SMS)."""
        return _for_model(await self._tool("request_phone_code"))

    @function_tool
    async def check_phone_code(self, code: str) -> str:
        """Check the 6-digit code the person read out. Read it back digit by digit first.

        Args:
            code: exactly 6 digits
        """
        self.state.forget_summary()
        return _for_model(await self._tool("check_phone_code", {"code": "".join(ch for ch in code if ch.isdigit())}))

    @function_tool
    async def request_id_photo(self, context: RunContext) -> str:
        """Open the ID photo step on the person's screen. You cannot see the photo. Tell them to tap the button on
        the screen; you will be told when it arrives."""
        order = await self._tool("get_order")
        details = (order.get("data") or {}).get("order", {})
        if "account_verification" in (details.get("missing") or []):
            # A signed-in patient: the ID belongs on their account, and this call's photo step is the guest one.
            return _for_model({"ok": False, "status": "ACCOUNT_NOT_VERIFIED",
                               "guidance": "They are signed in and their account is not verified yet. Nothing opens on "
                                           "the screen for this. Tell them to add their ID photo once on their profile "
                                           "page, then order again; the team can also help on WhatsApp."})
        name = details.get("name") or ""
        if not name:
            return _for_model({"ok": False, "status": "NAME_MISSING",
                               "guidance": "Ask for their full name first: the ID is checked against it."})
        opened = await self.page.call("curevie.open_id_camera", {"name": name})
        if not opened:
            return _for_model({"ok": False, "status": "SCREEN_UNAVAILABLE",
                               "guidance": "The screen did not answer. Ask them to finish the ID step in the booking form."})
        return _for_model({"ok": True, "data": {"opened": True,
                                                "note": "Wait for them. Do not say it arrived until you are told."}})

    @function_tool
    async def order_summary(self, context: RunContext) -> str:
        """Get the order summary to read out before sending. Read it exactly, including the total words, then ask
        whether to send the order."""
        result = await self._tool("order_summary")
        if result.get("ok"):
            summary_id = result["data"]["summary_id"]
            self.state.summary_id = summary_id
            self.state.summary_heard = False

            def heard(handle: Any) -> None:
                # Heard = the reply carrying the summary played to the end, and nothing changed meanwhile.
                if not handle.interrupted and self.state.summary_id == summary_id:
                    self.state.summary_heard = True
                    self.state.summary_heard_turn = self.state.user_turn

            context.speech_handle.add_done_callback(heard)
        return _for_model(result)

    @function_tool
    async def send_order(self, context: RunContext) -> str:
        """Send the order. Only right after the person clearly said yes to the summary you read."""
        context.disallow_interruptions()
        state = self.state
        if state.order_sent:
            return _for_model({"ok": False, "status": "ALREADY_SENT", "guidance": "The order was already sent."})
        if not state.summary_id or not state.summary_heard or state.user_turn <= state.summary_heard_turn:
            return _for_model({"ok": False, "status": "NOT_CONFIRMED",
                               "guidance": "Nothing was sent. Call order_summary, read it fully, then wait for their yes."})
        verdict = confirm_gate.judge(state.last_user_text, state.last_user_confidence)
        if not verdict.allowed:
            return _for_model({"ok": False, "status": "CONFIRMATION_UNCLEAR", "data": {"reason": verdict.reason},
                               "guidance": f"Nothing was sent. Say: «{self.text('confirm_again')}»"})
        result = await self._tool("send_order", {
            "summary_id": state.summary_id,
            "summary_heard": True,
            "yes_text": state.last_user_text[:300],
            "yes_confidence": state.last_user_confidence,
        })
        if result.get("ok"):
            state.order_sent = True
            state.forget_summary()
            if result.get("page"):
                await self.page.call("curevie.show_order", result["page"])
        return _for_model(result)


    # ---------------------------------------------------------------- page tools (mode "page")

    @function_tool
    async def open_page(self, context: RunContext, page: str) -> str:
        """Show a page of the Curevie site on the caller's screen.

        Args:
            page: one of: home (it lists all the kinds of care), doctor_visits, nursing, physical_therapy, occupational_therapy, imaging,
                lab_tests, care_programs, about, contact, track_order, login, register, booking_form; and for a
                signed-in patient: my_orders, my_reports, my_profile
        """
        context.disallow_interruptions()
        return _for_model(await self.page.ask("open", page=page.strip().lower()) or SCREEN_DOWN)

    @function_tool
    async def read_page(self) -> str:
        """What is on the caller's screen now: the page, and for the booking form its step, each field's value and
        error, and the buttons. Use it before explaining the screen, or when you are told they changed something."""
        return _for_model(await self.page.ask("read") or SCREEN_DOWN)

    @function_tool
    async def choose_service(self, context: RunContext, ref: str) -> str:
        """Open the booking form on the caller's screen with this visit picked. Call it once they agreed to it.

        Args:
            ref: a ref from search_services (S1, P2)
        """
        context.disallow_interruptions()
        found = await self._tool("resolve_ref", {"ref": ref})
        entry = (found.get("page") or {}).get("entry")
        if not found.get("ok") or not entry:
            return _for_model(found if not found.get("ok") else
                              {"ok": False, "status": "NOT_A_SERVICE", "guidance": "Use a ref from search_services."})
        screen = await self.page.ask("pick", entry=entry)
        return _for_model({**screen, "picked": found["data"]} if screen else SCREEN_DOWN)

    @function_tool
    async def fill_form(
        self,
        context: RunContext,
        name: str | None = None,
        phone: str | None = None,
        gender: str | None = None,
        age_group: str | None = None,
        area_ref: str | None = None,
        address: str | None = None,
        visit_time: str | None = None,
        notes: str | None = None,
        phone_code: str | None = None,
    ) -> str:
        """Type into the booking form on the caller's screen. Send only the fields they just told you. The answer
        says what each field shows now, any error, and the screen.

        Args:
            name: their full name
            phone: their Jordanian mobile as digits, e.g. 0791234567
            gender: who the visit is for: MALE or FEMALE
            age_group: who the visit is for: ADULT or CHILD
            area_ref: a ref from find_area (A1)
            address: street, building and landmark in their words
            visit_time: the time they want, Amman time, as 2026-12-20T10:30. Leave out if they do not mind
            notes: anything the team should know
            phone_code: the 6 digits they received
        """
        context.disallow_interruptions()
        fields: dict[str, Any] = {}
        problems: dict[str, str] = {}
        said: dict[str, str] = {}
        if name and name.strip():
            fields["name"] = name.strip()[:100]
        if phone and phone.strip():
            local = local_mobile(phone)
            if local:
                fields["phone"] = local
                said["phone"] = spoken_mobile(local)
            else:
                problems["phone"] = "Not a Jordanian mobile number (07…, ten digits). Ask them to say it again."
        if _one_of(gender, ("MALE", "FEMALE")):
            fields["gender"] = _one_of(gender, ("MALE", "FEMALE"))
        if _one_of(age_group, ("ADULT", "CHILD")):
            fields["age_group"] = _one_of(age_group, ("ADULT", "CHILD"))
        if area_ref and area_ref.strip():
            found = await self._tool("resolve_ref", {"ref": area_ref.strip()})
            area = (found.get("page") or {}).get("area")
            if found.get("ok") and area:
                fields["area"] = area
            else:
                problems["area_ref"] = found.get("guidance") or "Use a ref from find_area."
        if address and address.strip():
            fields["address"] = address.strip()[:500]
        if visit_time and visit_time.strip():
            fields["visit_time"] = visit_time.strip()[:16]
        if notes and notes.strip():
            fields["notes"] = notes.strip()[:1000]
        if phone_code:
            digits = "".join(ch for ch in phone_code if ch.isdigit())
            if len(digits) == 6:
                fields["phone_code"] = digits
            else:
                problems["phone_code"] = "The code is exactly 6 digits. Ask them to read it again."
        if not fields:
            return _for_model({"ok": False, "status": "NOTHING_TO_FILL", "problems": problems,
                               "guidance": "Nothing was typed. Fix the problems, or pass the fields they told you."})
        screen = await self.page.ask("fill", fields=fields)
        if not screen:
            return _for_model(SCREEN_DOWN)
        return _for_model({**screen, **({"problems": problems} if problems else {}),
                           **({"spoken": said} if said else {})})

    @function_tool
    async def press_button(self, context: RunContext, button: str) -> str:
        """Press one of the booking form's buttons on the caller's screen. You cannot press send: they tap it.

        Args:
            button: next, back, change_visit, send_code (sends the 6-digit code to their mobile) or confirm_code
        """
        context.disallow_interruptions()
        button = button.strip().lower()
        if button == "send":
            return _for_model({"ok": False, "status": "NOT_YOURS",
                               "guidance": "Only the caller sends the order. Call point_at send and tell them to tap it."})
        outcomes = PRESS_OUTCOMES.get(button)
        waiter = self.page.expect(outcomes) if outcomes else None
        screen = await self.page.ask("press", button=button)
        if not screen:
            self.page.forget(waiter)
            return _for_model(SCREEN_DOWN)
        if waiter and screen.get("ok"):
            event = await self.page.outcome(waiter)
            if event:
                # The button's result on the screen (the code went out, the code was right or wrong).
                screen = {**(await self.page.ask("read") or screen), "result": event}
        else:
            self.page.forget(waiter)
        return _for_model(screen)

    @function_tool
    async def point_at(self, target: str) -> str:
        """Make a field or a button glow on the caller's screen, so they see where to look or tap.

        Args:
            target: a field name from the screen (name, phone, area, …), or send, or id_photo
        """
        return _for_model(await self.page.ask("point", target=target.strip().lower()) or SCREEN_DOWN)


def spoken_digits(value: Any) -> str:
    """An order number as separate spoken digits, the way a phone number is read."""
    return " ".join(DIGIT_WORDS[int(ch)] for ch in str(value) if ch.isdigit())


class PageBridge:
    """RPC to and from the visitor's page. Calls go only to the visitor; their calls are accepted only from them."""

    def __init__(self, room: Any, state: DialogueState) -> None:
        self.room = room
        self.state = state
        self._waiters: list[tuple[tuple[str, ...], asyncio.Future[dict[str, Any]]]] = []

    async def ask(self, op: str, timeout: float = 8.0, **payload: Any) -> dict[str, Any] | None:
        """One page tool call (``curevie.page``). None when the screen did not answer (closed, an old page, slow)."""
        if not self.state.visitor_identity:
            return None
        try:
            answer = await self.room.local_participant.perform_rpc(
                destination_identity=self.state.visitor_identity, method="curevie.page",
                payload=json.dumps({"op": op, **payload}, ensure_ascii=False), response_timeout=timeout)
            result = json.loads(answer or "{}")
            return result if isinstance(result, dict) else None
        except Exception as err:
            log.info("page tool %s failed: %s", op, err)
            return None

    def expect(self, types: tuple[str, ...]) -> tuple[tuple[str, ...], asyncio.Future[dict[str, Any]]]:
        """Wait for one of these page events (the outcome of a button the agent pressed)."""
        waiter = (types, asyncio.get_running_loop().create_future())
        self._waiters.append(waiter)
        return waiter

    def forget(self, waiter: Any) -> None:
        if waiter in self._waiters:
            self._waiters.remove(waiter)

    async def outcome(self, waiter: Any, timeout: float = 10.0) -> dict[str, Any] | None:
        try:
            return await asyncio.wait_for(waiter[1], timeout)
        except asyncio.TimeoutError:
            return None
        finally:
            self.forget(waiter)

    def deliver(self, event: dict[str, Any]) -> bool:
        """A page event arrived. True when a tool was waiting for it (the tool reports it; nothing else is said)."""
        for waiter in list(self._waiters):
            types, future = waiter
            if event.get("type") in types and not future.done():
                future.set_result(event)
                self._waiters.remove(waiter)
                return True
        return False

    async def call(self, method: str, payload: dict[str, Any], timeout: float = 8.0) -> bool:
        if not self.state.visitor_identity:
            return False
        try:
            await self.room.local_participant.perform_rpc(destination_identity=self.state.visitor_identity,
                                                          method=method, payload=json.dumps(payload, ensure_ascii=False),
                                                          response_timeout=timeout)
            return True
        except Exception as err:  # the page closed, an old page without the method, a timeout
            log.info("page rpc %s failed: %s", method, err)
            return False
