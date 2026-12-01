"""Opt-in, loopback-only Discord transcripts -> existing chat draft (Manual)."""
import json
import logging
import os
from pathlib import Path
import secrets
from collections import deque

from aiohttp import web
from PyQt6.QtGui import QTextCursor

logger = logging.getLogger("Discord Voice Bridge")


class DiscordVoiceBridge:
    def __init__(self, signals, discovery_path=None):
        self.signals = signals
        self.project = Path(__file__).resolve().parents[2]
        config = json.loads((self.project / "tools/discord-voice-test/config.json").read_text(encoding="utf-8"))
        self.channel_id = config["voiceChannelId"]
        self.allowed_users = frozenset(config["allowedUserIds"])
        self.discovery_path = Path(discovery_path or self.project / ".runtime-cache/discord-voice-bridge.json")
        self.token = secrets.token_urlsafe(32)
        self.runner = None
        self.busy = 0
        self.seen = set()
        self.seen_order = deque()

    def generation_started(self):
        self.busy += 1

    def generation_finished(self):
        self.busy = max(0, self.busy - 1)

    def target(self):
        name = self.signals.current_active_character
        ui = self.signals.ui
        if not name or ui.stackedWidget.currentWidget() is not ui.chat_page:
            raise web.HTTPConflict(text="Open the selected NPC's ordinary chat in SOW.")
        info = self.signals.configuration_characters.load_configuration().get("character_list", {}).get(name, {})
        if info.get("conversation_method", "Local LLM") != "Local LLM":
            raise web.HTTPConflict(text="Select Local LLM for this NPC before starting the voice test.")
        chat_id = info.get("current_chat")
        if not chat_id or chat_id not in info.get("chats", {}):
            raise web.HTTPConflict(text="The NPC does not have an open chat.")
        return {"character": name, "chat_id": chat_id, "provider": "Local LLM", "mode": "Manual"}

    async def start(self):
        @web.middleware
        async def authenticate(request, handler):
            if not secrets.compare_digest(request.headers.get("Authorization", "").encode(), ("Bearer " + self.token).encode()):
                raise web.HTTPUnauthorized()
            return await handler(request)

        app = web.Application(client_max_size=24 * 1024, middlewares=[authenticate])
        app.router.add_get("/status", self.status)
        app.router.add_post("/utterances", self.receive)
        self.runner = web.AppRunner(app, access_log=None)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        try:
            await site.start()
            port = self.runner.addresses[0][1]
            self.discovery_path.parent.mkdir(parents=True, exist_ok=True)
            descriptor = {"url": f"http://127.0.0.1:{port}", "token": self.token,
                          "pid": os.getpid(), "protocol": 1}
            temporary = self.discovery_path.with_suffix(".tmp")
            temporary.write_text(json.dumps(descriptor), encoding="utf-8")
            temporary.replace(self.discovery_path)
        except Exception:
            await self.close()
            raise
        self.signals.discord_voice_bridge = self
        logger.info("Discord voice bridge ready on 127.0.0.1:%s; Manual draft only", port)

    async def status(self, request):
        return web.json_response({**self.target(), "voice_channel_id": self.channel_id,
                                  "allowed_user_ids": sorted(self.allowed_users)})

    async def receive(self, request):
        try:
            data = await request.json()
        except (ValueError, UnicodeError):
            raise web.HTTPBadRequest(text="Invalid JSON")
        if not isinstance(data, dict):
            raise web.HTTPBadRequest(text="Expected a JSON object")
        user_id, text, event_id = data.get("discord_user_id"), data.get("text"), data.get("event_id")
        if data.get("voice_channel_id") != self.channel_id or not isinstance(user_id, str) or user_id not in self.allowed_users:
            raise web.HTTPForbidden(text="Channel or speaker is not allowed")
        if not isinstance(text, str) or not text.strip() or len(text) > 8000:
            raise web.HTTPBadRequest(text="Invalid transcript")
        if not isinstance(event_id, str) or not 1 <= len(event_id) <= 80:
            raise web.HTTPBadRequest(text="Invalid event ID")
        if event_id in self.seen:
            return web.json_response({"status": "duplicate", "event_id": event_id})
        target = self.target()
        if data.get("character") != target["character"] or data.get("chat_id") != target["chat_id"]:
            raise web.HTTPConflict(text="The selected NPC or chat changed. Restart the adapter for the new target.")
        if self.busy:
            return web.json_response({"error": "generation_busy", "retryable": True}, status=409)
        editor = self.signals.textEdit_write_user_message
        line = f"{user_id} → {' '.join(text.split())}"
        if len(editor.toPlainText()) + len(line) > 64000:
            raise web.HTTPConflict(text="Chat draft is full. Send or edit it before continuing.")
        cursor = editor.textCursor()
        cursor.movePosition(QTextCursor.MoveOperation.End)
        cursor.insertText(("\n" if editor.toPlainText() else "") + line)
        # Do not emit Enter, click Send, add history or call handle_user_message here.
        self.seen.add(event_id)
        self.seen_order.append(event_id)
        if len(self.seen_order) > 2048:
            self.seen.remove(self.seen_order.popleft())
        return web.json_response({"status": "draft", "event_id": event_id, **target})

    async def close(self):
        if self.runner:
            await self.runner.cleanup()
            self.runner = None
        try:
            current = json.loads(self.discovery_path.read_text(encoding="utf-8"))
            if current.get("token") == self.token:
                self.discovery_path.unlink()
        except (OSError, ValueError):
            pass
