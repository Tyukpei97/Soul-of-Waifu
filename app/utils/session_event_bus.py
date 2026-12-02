"""Small in-process bus for one active session and fast synchronous subscribers."""
from collections.abc import Callable
import logging

from app.utils.session_journal import (
    SessionEvent, SessionJournal, TEST_CAMPAIGN_ID, TEST_SESSION_ID,
)

logger = logging.getLogger("Session Event Bus")


class SessionEventBus:
    def __init__(self, journal: SessionJournal, campaign_id=TEST_CAMPAIGN_ID,
                 session_id=TEST_SESSION_ID):
        self.journal = journal
        self.campaign_id = campaign_id
        self.session_id = session_id
        self._subscribers: list[tuple[str | None, Callable[[SessionEvent], None]]] = []

    def subscribe(self, handler: Callable[[SessionEvent], None], *, event_type=None):
        """Observe accepted events, optionally restricted to an exact event type."""
        self._subscribers.append((event_type, handler))

    def contains(self, event_id):
        return self.journal.contains(event_id)

    def publish(self, event: SessionEvent) -> bool:
        """Persist first; deliver a new event once, in subscription order.

        The journal is the required first subscriber and the durable deduplication
        authority. Storage errors propagate so the adapter can retry. Other
        subscribers are observers: their failures are logged without undoing an
        accepted event or preventing delivery to remaining subscribers.
        """
        if (event.campaign_id, event.session_id) != (self.campaign_id, self.session_id):
            raise ValueError("Event belongs to a different campaign or session")
        if not self.journal.append(event):
            return False
        for event_type, handler in tuple(self._subscribers):
            if event_type is None or event_type == event.type:
                try:
                    handler(event)
                except Exception:
                    logger.exception("Session event subscriber failed for event %s", event.event_id)
        return True
