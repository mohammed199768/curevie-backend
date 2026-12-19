"""The Curevie voice agent: the model's tools, the confirm gate, the emergency line and the page bridge.

Tools forward to the backend (voice-tools.js), which re-checks everything. The worker adds what only it can know:
- the order summary was actually HEARD (its speech played to the end, not interrupted), and
- the visitor's NEXT answer was a clear, closed-world yes (confirm_gate.py),
before send_order goes to the backend, which checks the summary hash and the yes again (Sara's confirm guard).

Page bridge (LiveKit RPC, the visitor's page answers only calls from the agent):
- worker → page  ``curevie.open_id_camera`` {name}   opens the ID photo step on the screen
- worker → page  ``curevie.show_order``     {reference, track_url}
- page → worker  ``curevie.id_photo_done``  {token}  the ID upload token from POST /verification/id-document
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from typing import Any

from livekit.agents import Agent, RunContext, StopResponse, function_tool, llm

from . import confirm_gate
from .backend import Backend, BackendError
from .speech import is_emergency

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


def _for_model(result: dict[str, Any]) -> str:
    """The tool result the model sees: never the page-only part."""
    return json.dumps({k: v for k, v in result.items() if k != "page"}, ensure_ascii=False)


def _one_of(value: str | None, allowed: tuple[str, ...]) -> str | None:
    """The value in upper case when it is one of the allowed words, else None (the field is left out)."""
    word = (value or "").strip().upper()
    return word if word in allowed else None


class CurevieAgent(Agent):
    def __init__(self, *, brain: dict[str, Any], backend: Backend, state: DialogueState, page: Any) -> None:
        super().__init__(instructions=brain["prompt"])
        self.brain = brain
        self.backend = backend
        self.state = state
        self.page = page  # PageBridge
        self.texts = brain["texts"]
        self.lang = brain.get("language", "ar")

    def text(self, key: str) -> str:
        return self.texts.get(f"{key}_{self.lang}") or self.texts.get(f"{key}_ar", "")

    async def _tool(self, name: str, args: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            return await self.backend.tool(name, args or {})
        except BackendError as err:
            log.warning("tool %s failed: %s", name, err.code or err.status)
            return {"ok": False, "status": "UNAVAILABLE",
                    "guidance": "This step is not working right now. Apologise and offer to finish on the screen."}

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
        name = (order.get("data") or {}).get("order", {}).get("name") or ""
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


class PageBridge:
    """RPC to and from the visitor's page. Calls go only to the visitor; their calls are accepted only from them."""

    def __init__(self, room: Any, state: DialogueState) -> None:
        self.room = room
        self.state = state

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
