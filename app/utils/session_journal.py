"""Durable SessionEvent journal for the first GM Assistant session scenario."""
import argparse
from contextlib import closing
from dataclasses import asdict, dataclass
import json
from pathlib import Path
import sqlite3


TEST_CAMPAIGN_ID = "test-campaign"
TEST_SESSION_ID = "test-session"
DEFAULT_JOURNAL_PATH = Path(__file__).resolve().parents[2] / ".soul/session-journal.sqlite3"


@dataclass(frozen=True)
class SessionEvent:
    event_id: str
    campaign_id: str
    session_id: str
    type: str
    source: str
    occurred_at: str
    received_at: str
    actor_id: str | None
    payload: dict
    schema_version: int = 1

    def to_dict(self):
        return asdict(self)


class SessionJournal:
    def __init__(self, path=DEFAULT_JOURNAL_PATH):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute("""
                CREATE TABLE IF NOT EXISTS session_events (
                    event_id TEXT PRIMARY KEY NOT NULL,
                    campaign_id TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    type TEXT NOT NULL,
                    source TEXT NOT NULL,
                    occurred_at TEXT NOT NULL,
                    received_at TEXT NOT NULL,
                    actor_id TEXT,
                    payload TEXT NOT NULL,
                    schema_version INTEGER NOT NULL
                )
            """)
            connection.execute("""
                CREATE INDEX IF NOT EXISTS session_events_session
                ON session_events(campaign_id, session_id)
            """)

    def contains(self, event_id):
        with closing(sqlite3.connect(self.path)) as connection:
            return connection.execute(
                "SELECT 1 FROM session_events WHERE event_id = ?", (event_id,)
            ).fetchone() is not None

    def append(self, event):
        """Commit once per event_id; a retry never replaces the original event."""
        values = event.to_dict()
        values["payload"] = json.dumps(values["payload"], ensure_ascii=False)
        with closing(sqlite3.connect(self.path)) as connection, connection:
            result = connection.execute("""
                INSERT INTO session_events (
                    event_id, campaign_id, session_id, type, source, occurred_at,
                    received_at, actor_id, payload, schema_version
                ) VALUES (
                    :event_id, :campaign_id, :session_id, :type, :source, :occurred_at,
                    :received_at, :actor_id, :payload, :schema_version
                ) ON CONFLICT(event_id) DO NOTHING
            """, values)
            return result.rowcount == 1

    def read(self, campaign_id=TEST_CAMPAIGN_ID, session_id=TEST_SESSION_ID):
        """Read in acceptance order, including late STT results at their receipt position."""
        return read_session_events(self.path, campaign_id, session_id)


def read_session_events(path=DEFAULT_JOURNAL_PATH, campaign_id=TEST_CAMPAIGN_ID,
                        session_id=TEST_SESSION_ID):
    # The reader also works while SOW is stopped and never creates a missing DB.
    uri = Path(path).resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as connection:
        connection.row_factory = sqlite3.Row
        rows = connection.execute("""
            SELECT event_id, campaign_id, session_id, type, source, occurred_at,
                   received_at, actor_id, payload, schema_version
            FROM session_events WHERE campaign_id = ? AND session_id = ? ORDER BY rowid
        """, (campaign_id, session_id)).fetchall()
        events = []
        for row in rows:
            values = dict(row)
            values["payload"] = json.loads(values["payload"])
            events.append(SessionEvent(**values))
        return events


def main():
    parser = argparse.ArgumentParser(description="Read the saved SOW session journal as JSON.")
    parser.add_argument("--database", type=Path, default=DEFAULT_JOURNAL_PATH)
    parser.add_argument("--campaign-id", default=TEST_CAMPAIGN_ID)
    parser.add_argument("--session-id", default=TEST_SESSION_ID)
    args = parser.parse_args()
    try:
        events = read_session_events(args.database, args.campaign_id, args.session_id)
    except sqlite3.Error as error:
        parser.error(f"Cannot read session journal: {error}")
    print(json.dumps({"campaign_id": args.campaign_id, "session_id": args.session_id,
                      "events": [event.to_dict() for event in events]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
