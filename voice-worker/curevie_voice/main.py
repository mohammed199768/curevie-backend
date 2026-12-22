"""Curevie voice worker: joins a visitor's LiveKit room when the backend's token dispatches agent "curevie-voice".

Per session: claim it from the backend (once) → served brain → speech-to-text, model and voice → greet → talk →
report usage every 15 s (stop when the backend says the budget is reached) → end at the minute limit or when the
visitor leaves → send the transcript. Run: ``python -m curevie_voice.main start`` (env: LIVEKIT_URL,
LIVEKIT_API_KEY, LIVEKIT_API_SECRET, ASSISTANT_WORKER_TOKEN, CUREVIE_BACKEND_URL).
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any

from livekit import rtc
from livekit.agents import AgentServer, AgentSession, JobContext, JobProcess, cli, llm
from livekit.plugins import silero
from livekit.plugins.turn_detector.multilingual import MultilingualModel

from .agent import MODE_TOOLS, CurevieAgent, DialogueState, PageBridge, spoken_digits
from .backend import Backend, BackendError, BrainError
from .providers import build_llm, build_stt, build_tts
from .speech import speak_phones, without_notes
from .usage import UsageMeter

AGENT_NAME = "curevie-voice"
USAGE_EVERY_SECONDS = 15
log = logging.getLogger("curevie.voice")


def prewarm(proc: JobProcess) -> None:
    proc.userdata["vad"] = silero.VAD.load()


# One warm process (the default is one per CPU core, each holding the models); calls are capped by the backend.
server = AgentServer(setup_fnc=prewarm, num_idle_processes=1)


@server.rtc_session(agent_name=AGENT_NAME)
async def entrypoint(ctx: JobContext) -> None:
    try:
        session_id = json.loads(ctx.job.metadata or "{}")["session_id"]
    except (ValueError, KeyError, TypeError):
        log.warning("job without a session id: ignored")
        return
    backend = Backend(session_id)
    try:
        brain = await backend.claim()
    except (BackendError, BrainError) as err:
        # Already claimed by another worker, ended, or the brain failed its check: say nothing, join nothing.
        log.warning("session %s not claimed: %s", session_id[:8], err)
        await backend.aclose()
        return

    state = DialogueState()
    transcript: list[dict[str, str]] = []
    meter = UsageMeter(brain)
    end = {"reason": "VISITOR_LEFT", "failed": False}
    lang = brain.get("language", "ar")

    def text(key: str) -> str:
        return brain["texts"].get(f"{key}_{lang}") or brain["texts"].get(f"{key}_ar", "")

    vad = ctx.proc.userdata["vad"]
    try:
        session: AgentSession = AgentSession(
            stt=build_stt(brain, vad),
            llm=build_llm(brain),
            tts=build_tts(brain),
            vad=vad,
            turn_handling={
                "turn_detection": MultilingualModel(),
                # Older callers: a longer wait before the turn ends (Sara starts at 0.30–1.60 s). The model has no
                # Arabic, so an Arabic turn ends min_delay after the last speech, once the final transcript is in
                # (measured 2026-12-19: ~0.6 s; the reply is then waiting on the model's first token, ~1.2 s).
                "endpointing": {"min_delay": 0.5, "max_delay": 3.0},
            },
            tts_text_transforms=["filter_markdown", "filter_emoji", speak_phones],
            max_tool_steps=4,
            user_away_timeout=30.0,
        )
    except Exception as err:
        log.error("session %s: providers could not start: %s", session_id[:8], err)
        await backend.end("PROVIDERS_FAILED", [], failed=True)
        await backend.aclose()
        return

    @session.on("metrics_collected")
    def _metrics(ev: Any) -> None:
        meter.add(ev.metrics)

    @session.on("conversation_item_added")
    def _item(ev: Any) -> None:
        item = ev.item
        role = getattr(item, "role", None)
        if role in ("user", "assistant") and getattr(item, "text_content", None):
            transcript.append({"role": role, "text": without_notes(item.text_content).strip()[:4000],
                               "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
            # Where a turn's time went (seconds), for tuning the reply delay: never what was said.
            timings = {k: round(v, 2) for k, v in (getattr(item, "metrics", None) or {}).items()
                       if isinstance(v, (int, float)) and not k.endswith("_at")}
            if timings:
                log.info("session %s %s turn timings: %s", session_id[:8], role, json.dumps(timings))

    page = PageBridge(ctx.room, state)
    agent = CurevieAgent(brain=brain, backend=backend, state=state, page=page)
    # The mode's tools only: order tools by voice, or page tools that work the form on the visitor's screen.
    allowed = MODE_TOOLS.get(brain.get("mode") or "voice", MODE_TOOLS["voice"])
    await agent.update_tools([tool for tool in agent.tools if tool.info.name in allowed])

    # What the page reports that the caller should hear about, when no tool was waiting for it. The page's own text
    # is never put in an instruction (it is the visitor's browser): the model reads the screen with read_page.
    page_lines = {
        "phone_verified": "The phone code was accepted on the screen. Tell them briefly and go on with the next step.",
        "code_error": "The phone code step shows an error on the screen. Call read_page and explain it simply.",
        "id_accepted": "The ID photo arrived and was accepted. Thank them and go on with the next step.",
        "id_failed": "The ID photo was not accepted. It must be the back of the ID card (the side with the lines of letters "
                     "and numbers), not the front: ask them to turn the card over and take it again in good light.",
        "order_error": "Sending the order did not work and the screen shows why. Call read_page and explain it simply.",
    }

    async def page_event(data: rtc.RpcInvocationData) -> str:
        if data.caller_identity != state.visitor_identity:
            return json.dumps({"ok": False})
        try:
            event = json.loads(data.payload or "{}")
        except ValueError:
            event = {}
        kind = event.get("type") if isinstance(event, dict) else None
        if not isinstance(kind, str) or page.deliver(event):
            return json.dumps({"ok": True})
        if kind == "order_sent":
            state.order_sent = True
            number = spoken_digits(event.get("reference") or "")
            session.generate_reply(instructions=(
                "The caller sent the order from the form and it went through."
                + (f" Its number, in words: {number}. Say the number with exactly these words." if number else "")
                + " Tell them the team will contact them to arrange the visit, and that the screen now shows how to"
                  " follow the order and a button to make an account from it."))
        elif kind in page_lines:
            session.generate_reply(instructions=page_lines[kind])
        return json.dumps({"ok": True})

    async def id_photo_done(data: rtc.RpcInvocationData) -> str:
        if data.caller_identity != state.visitor_identity:
            return json.dumps({"ok": False})
        try:
            token = json.loads(data.payload or "{}").get("token", "")
        except ValueError:
            token = ""
        result = await agent._tool("set_id_document", {"token": token})
        agent.state.forget_summary()
        if result.get("ok"):
            session.generate_reply(instructions="The ID photo has arrived for this order. Tell them briefly, thank "
                                                "them, and continue with the next booking step.")
        else:
            session.generate_reply(instructions=f"The ID photo step did not work: {result.get('guidance', '')} "
                                                "Explain simply.")
        return json.dumps({"ok": bool(result.get("ok"))})

    async def finish() -> None:
        items = meter.take()
        try:
            if items:
                await backend.usage(items)
            await backend.end(end["reason"], transcript, failed=end["failed"])
        except BackendError as err:
            log.warning("session %s: could not report the end: %s", session_id[:8], err)
        await backend.aclose()

    ctx.add_shutdown_callback(finish)

    await ctx.connect()
    ctx.room.local_participant.register_rpc_method("curevie.id_photo_done", id_photo_done)
    ctx.room.local_participant.register_rpc_method("curevie.page_event", page_event)
    visitor = await ctx.wait_for_participant()
    if not visitor.identity.startswith("visitor-"):
        end.update(reason="WRONG_PARTICIPANT", failed=True)
        ctx.shutdown("wrong participant")
        return
    state.visitor_identity = visitor.identity

    await session.start(agent, room=ctx.room)
    session.say(brain.get("greeting") or "", allow_interruptions=True)

    async def warm_model() -> None:
        """One short request while the greeting plays: it puts the prompt and tools in Claude's cache, so the
        first real answer reads them from there (measured: first token in ~0.6 s instead of ~1.4 s). Its reply is
        not spoken; it is read to the end so its tokens are metered like any other request."""
        try:
            warm = llm.ChatContext.empty()
            warm.add_message(role="system", content=brain["prompt"])
            warm.add_message(role="user", content="مرحبا")
            async with session.llm.chat(chat_ctx=warm, tools=agent.tools) as stream:
                async for _ in stream:
                    pass
        except Exception as err:  # the call goes on without it
            log.info("session %s: model warm-up skipped: %s", session_id[:8], err)

    warm_task = (asyncio.create_task(warm_model())
                 if (brain["llm"].get("primary") or {}).get("provider") == "ANTHROPIC" else None)

    async def stop_with(line: str, reason: str) -> None:
        end["reason"] = reason
        try:
            handle = session.say(line, allow_interruptions=False)
            await handle.wait_for_playout()
        finally:
            ctx.shutdown(reason)

    async def time_limit() -> None:
        await asyncio.sleep(max(int(brain["limits"]["max_seconds"]), 60))
        await stop_with(text("time_up"), "TIME_LIMIT")

    async def usage_loop() -> None:
        while True:
            await asyncio.sleep(USAGE_EVERY_SECONDS)
            items = meter.take()
            if not items:
                continue
            try:
                answer = await backend.usage(items)
            except BackendError as err:
                log.warning("usage not recorded: %s", err)
                continue
            if answer.get("stop"):
                await stop_with(text("budget"), answer.get("reason") or "BUDGET")
                return

    tasks = [t for t in (asyncio.create_task(time_limit()), asyncio.create_task(usage_loop()), warm_task) if t]

    @session.on("close")
    def _closed(ev: Any) -> None:
        for task in tasks:
            task.cancel()
        if state.order_sent and end["reason"] == "VISITOR_LEFT":
            end["reason"] = "ORDER_SENT"
        ctx.shutdown("session closed")


if __name__ == "__main__":
    cli.run_app(server)
