"""The Curevie backend as the voice worker sees it (modules/assistant/voice.routes.js, worker routes).

Inside Docker the backend is http://backend:5000 and these routes are refused by nginx from outside. Every call
carries ASSISTANT_WORKER_TOKEN. The worker holds no prompt, model choice, voice or key of its own: they come from
the claimed session's served brain (Sara's design).
"""

from __future__ import annotations

import hashlib
import json
import os
from typing import Any

import httpx

BACKEND_URL = os.environ.get("CUREVIE_BACKEND_URL", "http://backend:5000").rstrip("/")
TOKEN_VARIABLE = "ASSISTANT_WORKER_TOKEN"


class BackendError(Exception):
    def __init__(self, status: int, code: str | None, message: str) -> None:
        super().__init__(f"{status} {code or ''} {message}".strip())
        self.status = status
        self.code = code


class Backend:
    def __init__(self, session_id: str, *, base_url: str = BACKEND_URL, token: str | None = None,
                 client: httpx.AsyncClient | None = None) -> None:
        self.session_id = session_id
        token = token if token is not None else os.environ.get(TOKEN_VARIABLE, "")
        self._client = client or httpx.AsyncClient(
            base_url=f"{base_url}/api/v1/assistant/worker/sessions/{session_id}",
            headers={"Authorization": f"Bearer {token}"},
            timeout=httpx.Timeout(10.0, read=30.0),
        )

    async def _post(self, path: str, body: dict[str, Any] | None = None) -> Any:
        response = await self._client.post(path, json=body or {})
        if response.status_code >= 400:
            try:
                payload = response.json()
            except ValueError:
                payload = {}
            raise BackendError(response.status_code, payload.get("code"), payload.get("message", response.text[:200]))
        return response.json()["data"]

    async def claim(self) -> dict[str, Any]:
        """Takes the session (once) and returns its served brain, checked against its sha256."""
        brain = await self._post("/claim")
        verify_brain(brain)
        return brain

    async def tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        return await self._post(f"/tools/{name}", {"args": args})

    async def usage(self, items: list[dict[str, Any]]) -> dict[str, Any]:
        return await self._post("/usage", {"items": items})

    async def end(self, reason: str, transcript: list[dict[str, str]], failed: bool = False) -> dict[str, Any]:
        return await self._post("/end", {"reason": reason[:40], "transcript": transcript[-400:], "failed": failed})

    async def aclose(self) -> None:
        await self._client.aclose()


class BrainError(Exception):
    pass


def verify_brain(brain: dict[str, Any]) -> None:
    """The brain's sha256 is over its JSON without the sha256 field, as the backend serialised it (key order kept)."""
    if not isinstance(brain, dict) or "sha256" not in brain:
        raise BrainError("brain has no sha256")
    body = {k: v for k, v in brain.items() if k != "sha256"}
    digest = hashlib.sha256(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
    if digest != brain["sha256"]:
        raise BrainError("brain sha256 does not match")
    for field in ("prompt", "llm", "tts", "stt", "limits", "texts", "keys"):
        if field not in body:
            raise BrainError(f"brain has no {field}")
