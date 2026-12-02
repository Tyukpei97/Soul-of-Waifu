"""Authenticated Foundry scene input on the existing SOW loopback HTTP server."""
from datetime import datetime, timezone
import logging
import os
import sqlite3

from aiohttp import web

from app.utils.session_journal import SessionEvent

logger = logging.getLogger("Foundry Bridge")
FOUNDRY_EVENTS_PATH = "/foundry/events"
DEFAULT_FOUNDRY_ORIGINS = "http://localhost:30000,http://127.0.0.1:30000"


class FoundryEventReceiver:
    def __init__(self, event_bus):
        self.event_bus = event_bus
        self.allowed_origins = frozenset(
            origin.strip() for origin in os.environ.get(
                "SOW_FOUNDRY_ORIGINS", DEFAULT_FOUNDRY_ORIGINS
            ).split(",") if origin.strip()
        )

    @web.middleware
    async def cors(self, request, handler):
        if request.path != FOUNDRY_EVENTS_PATH:
            return await handler(request)
        origin = request.headers.get("Origin")
        if origin is not None and origin not in self.allowed_origins:
            raise web.HTTPForbidden(text="Foundry origin is not allowed")
        if request.method == "OPTIONS":
            headers = {value.strip().lower() for value in
                       request.headers.get("Access-Control-Request-Headers", "").split(",") if value.strip()}
            if not origin or request.headers.get("Access-Control-Request-Method") != "POST" or not headers <= {
                "authorization", "content-type"
            }:
                raise web.HTTPForbidden(text="Invalid Foundry preflight")
            response = web.Response(status=204)
            response.headers["Access-Control-Allow-Methods"] = "POST"
            response.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
            if request.headers.get("Access-Control-Request-Private-Network") == "true":
                response.headers["Access-Control-Allow-Private-Network"] = "true"
        else:
            try:
                response = await handler(request)
            except web.HTTPException as error:
                if origin:
                    error.headers["Access-Control-Allow-Origin"] = origin
                    error.headers["Vary"] = "Origin"
                raise
        if origin:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"
        return response

    async def receive(self, request):
        received_at = datetime.now(timezone.utc).isoformat()
        try:
            data = await request.json()
        except (ValueError, UnicodeError):
            raise web.HTTPBadRequest(text="Invalid JSON")
        if not isinstance(data, dict):
            raise web.HTTPBadRequest(text="Expected a JSON object")
        event_id = data.get("event_id")
        scene_id, scene_name = data.get("scene_id"), data.get("scene_name")
        if not isinstance(event_id, str) or not 1 <= len(event_id) <= 80:
            raise web.HTTPBadRequest(text="Invalid event ID")
        if data.get("type") != "scene.changed":
            raise web.HTTPBadRequest(text="Unsupported Foundry event type")
        if not isinstance(scene_id, str) or not scene_id.strip() or len(scene_id) > 128:
            raise web.HTTPBadRequest(text="Invalid scene ID")
        if not isinstance(scene_name, str) or not scene_name.strip() or len(scene_name) > 1000:
            raise web.HTTPBadRequest(text="Invalid scene name")
        try:
            occurred_at = data.get("occurred_at")
            if not isinstance(occurred_at, str):
                raise ValueError()
            occurred = datetime.fromisoformat(occurred_at.replace("Z", "+00:00"))
            if occurred.utcoffset() is None:
                raise ValueError()
            occurred_at = occurred.astimezone(timezone.utc).isoformat()
        except (ValueError, OverflowError):
            raise web.HTTPBadRequest(text="occurred_at must be an ISO 8601 scene activation time with timezone")
        event = SessionEvent(
            event_id=event_id, campaign_id=self.event_bus.campaign_id,
            session_id=self.event_bus.session_id, type="scene.changed", source="foundry",
            occurred_at=occurred_at, received_at=received_at, actor_id=None,
            payload={"scene_id": scene_id, "scene_name": scene_name},
        )
        try:
            accepted = self.event_bus.publish(event)
        except (sqlite3.Error, OSError):
            logger.exception("Cannot persist the Foundry scene event")
            return web.json_response({"error": "journal_unavailable", "retryable": True}, status=503)
        return web.json_response({"status": "published" if accepted else "duplicate",
                                  "event_id": event_id, "campaign_id": event.campaign_id,
                                  "session_id": event.session_id})
