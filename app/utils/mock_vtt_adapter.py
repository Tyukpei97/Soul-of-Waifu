"""Explicitly publish one mock scene change through the session event bus."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path

from app.utils.session_event_bus import SessionEventBus
from app.utils.session_journal import DEFAULT_JOURNAL_PATH, SessionEvent, SessionJournal

MOCK_SCENE_EVENT_ID = "mock-vtt-scene-change-1"


class MockVttAdapter:
    def __init__(self, event_bus: SessionEventBus, event_id=MOCK_SCENE_EVENT_ID):
        self.event_bus = event_bus
        self.event_id = event_id
        self.event = None

    def publish_scene_change(self) -> bool:
        """Publish the same test event on each call, including its original times."""
        if self.event is None:
            now = datetime.now(timezone.utc).isoformat()
            self.event = SessionEvent(
                event_id=self.event_id, campaign_id=self.event_bus.campaign_id,
                session_id=self.event_bus.session_id, type="scene.changed", source="mock_vtt",
                occurred_at=now, received_at=now, actor_id=None,
                payload={"previous_scene_id": "mock-tavern", "scene_id": "mock-market",
                         "scene_name": "Тестовый рынок"},
            )
        return self.event_bus.publish(self.event)


def main():
    parser = argparse.ArgumentParser(description="Publish one mock scene change to the SOW session journal.")
    parser.add_argument("--database", type=Path, default=DEFAULT_JOURNAL_PATH)
    args = parser.parse_args()
    bus = SessionEventBus(SessionJournal(args.database))
    adapter = MockVttAdapter(bus)
    accepted = adapter.publish_scene_change()
    print(json.dumps({"status": "published" if accepted else "duplicate",
                      "event_id": adapter.event_id, "campaign_id": bus.campaign_id,
                      "session_id": bus.session_id}))


if __name__ == "__main__":
    main()
