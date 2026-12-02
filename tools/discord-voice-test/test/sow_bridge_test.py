import asyncio
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import sqlite3
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

os.environ["QT_QPA_PLATFORM"] = "offscreen"
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from PyQt6.QtWidgets import QApplication, QStackedWidget, QWidget, QTextEdit
from aiohttp import ClientSession
from app.utils.discord_voice_bridge import DiscordVoiceBridge
from app.utils.mock_vtt_adapter import MockVttAdapter, MOCK_SCENE_EVENT_ID
from app.utils.session_event_bus import SessionEventBus
from app.utils.session_journal import SessionEvent, SessionJournal, read_session_events

app = QApplication.instance() or QApplication([])
TEST_CONFIG = {"voiceChannelId": "111111111111111111",
               "allowedUserIds": ["222222222222222222", "333333333333333333"]}


class ManualBridgeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.page = QWidget()
        self.stack = QStackedWidget()
        self.stack.addWidget(self.page)
        self.editor = QTextEdit()
        self.editor.setPlainText("Master's existing draft")
        self.info = {"conversation_method": "Local LLM", "current_chat": "chat-1", "chats": {"chat-1": {}, "chat-2": {}}}
        self.signals = SimpleNamespace(current_active_character="NPC", textEdit_write_user_message=self.editor,
            ui=SimpleNamespace(stackedWidget=self.stack, chat_page=self.page), handle_user_message=AsyncMock(),
            configuration_characters=SimpleNamespace(load_configuration=lambda: {"character_list": {"NPC": self.info}}))
        self.journal_path = Path(self.directory.name) / "journal.sqlite3"
        self.bridge = self.new_bridge()
        await self.connect_bridge()
        self.payload = {"event_id": "event-1", "voice_channel_id": self.bridge.channel_id,
                        "discord_user_id": "222222222222222222", "text": "First speaker.",
                        "occurred_at": "2026-11-24T12:00:00.123Z",
                        "character": "NPC", "chat_id": "chat-1"}

    def new_bridge(self, actor_bindings=None, event_bus=None):
        local_config = Path(__file__).resolve().parents[1] / "config.json"
        original_read_text = Path.read_text

        def fixture_read_text(path, *args, **kwargs):
            if path == local_config:
                return json.dumps({**TEST_CONFIG, "actorBindings": actor_bindings or {}})
            return original_read_text(path, *args, **kwargs)

        # The unit test must work without a private config.json or real Discord IDs.
        with patch.object(Path, "read_text", fixture_read_text):
            options = {"event_bus": event_bus} if event_bus is not None else {"journal_path": self.journal_path}
            return DiscordVoiceBridge(self.signals, Path(self.directory.name) / "bridge.json",
                                      **options)

    async def connect_bridge(self):
        await self.bridge.start()
        info = json.loads(self.bridge.discovery_path.read_text())
        self.url = info["url"]
        self.client = ClientSession(headers={"Authorization": "Bearer " + info["token"]})

    async def asyncTearDown(self):
        await self.client.close()
        await self.bridge.close()
        self.assertFalse(self.bridge.discovery_path.exists())
        self.editor.close()
        self.stack.close()
        self.directory.cleanup()

    async def post(self, **changes):
        return await self.client.post(self.url + "/utterances", json={**self.payload, **changes})

    async def post_foundry(self, **changes):
        return await self.client.post(self.url + "/foundry/events", json={
            "event_id": "foundry-event-1", "type": "scene.changed",
            "occurred_at": "2026-12-02T08:00:00.123Z", "scene_id": "scene-market",
            "scene_name": "Тестовый рынок", **changes,
        }, headers={"Origin": "http://localhost:30000"})

    async def events(self):
        response = await self.client.get(self.url + "/session-events")
        self.assertEqual(response.status, 200)
        body = await response.json()
        self.assertEqual(body["campaign_id"], "test-campaign")
        self.assertEqual(body["session_id"], "test-session")
        return body["events"]

    async def test_manual_delivery_preserves_draft_and_never_calls_generation(self):
        response = await self.post()
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["mode"], "Manual")
        self.assertEqual(self.editor.toPlainText(), "Master's existing draft\n222222222222222222 → First speaker.")
        response = await self.post(event_id="event-2", discord_user_id="333333333333333333", text="Second speaker.")
        self.assertEqual(response.status, 200)
        self.assertIn("333333333333333333 → Second speaker.", self.editor.toPlainText())
        self.signals.handle_user_message.assert_not_called()
        events = await self.events()
        self.assertEqual([event["event_id"] for event in events], ["event-1", "event-2"])
        self.assertEqual([event["payload"]["discord_user_id"] for event in events], TEST_CONFIG["allowedUserIds"])

    async def test_discord_and_mock_vtt_use_the_same_bus_session_and_deduplication(self):
        await self.client.close()
        await self.bridge.close()
        bus = SessionEventBus(SessionJournal(self.journal_path))
        self.bridge = self.new_bridge(event_bus=bus)
        await self.connect_bridge()
        self.assertIs(self.bridge.event_bus, bus)
        received, scenes = [], []
        bus.subscribe(received.append)
        bus.subscribe(scenes.append, event_type="scene.changed")
        mock_vtt = MockVttAdapter(bus)

        self.assertEqual((await self.post()).status, 200)
        draft = self.editor.toPlainText()
        self.assertTrue(mock_vtt.publish_scene_change())
        self.assertEqual(self.editor.toPlainText(), draft)
        events = await self.events()
        self.assertEqual([event["event_id"] for event in events], ["event-1", MOCK_SCENE_EVENT_ID])
        self.assertEqual([event["type"] for event in events], ["speech.transcribed", "scene.changed"])
        self.assertEqual([event["source"] for event in events], ["discord_voice", "mock_vtt"])
        self.assertTrue(all(event["campaign_id"] == bus.campaign_id and
                            event["session_id"] == bus.session_id for event in events))
        self.assertEqual(events[1]["payload"], {"previous_scene_id": "mock-tavern",
                         "scene_id": "mock-market", "scene_name": "Тестовый рынок"})
        self.assertIsNone(events[1]["actor_id"])
        self.assertEqual(events[1]["schema_version"], 1)
        self.assertEqual([event.to_dict() for event in received], events)
        self.assertEqual(scenes, [mock_vtt.event])
        self.assertEqual((await (await self.post()).json())["status"], "duplicate")
        self.assertFalse(mock_vtt.publish_scene_change())
        self.assertEqual(await self.events(), events)
        self.assertEqual(len(received), 2)
        self.assertEqual(len(scenes), 1)
        self.assertEqual(self.editor.toPlainText(), draft)
        self.signals.handle_user_message.assert_not_called()

    async def test_observer_failure_preserves_delivery_to_other_subscribers_and_manual_draft(self):
        received = []

        def broken_subscriber(event):
            raise RuntimeError("test observer failure")

        self.bridge.event_bus.subscribe(broken_subscriber)
        self.bridge.event_bus.subscribe(received.append)
        with self.assertLogs("Session Event Bus", level="ERROR"):
            response = await self.post()
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["status"], "draft")
        self.assertEqual(len(received), 1)
        self.assertEqual(len(await self.events()), 1)
        self.assertIn("First speaker.", self.editor.toPlainText())
        self.signals.handle_user_message.assert_not_called()

    async def test_foundry_http_and_discord_share_the_bus_and_session_without_automatic_generation(self):
        self.assertIs(self.bridge.foundry_receiver.event_bus, self.bridge.event_bus)
        received = []
        self.bridge.event_bus.subscribe(received.append)
        self.assertEqual((await self.post()).status, 200)
        draft = self.editor.toPlainText()
        before = datetime.now(timezone.utc)
        # A scene change does not depend on the chat page or a running NPC generation.
        self.signals.current_active_character = None
        self.bridge.generation_started()
        response = await self.post_foundry(received_at="2000-01-01T00:00:00Z",
                                           campaign_id="foreign-campaign", session_id="foreign-session")
        after = datetime.now(timezone.utc)
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["status"], "published")
        self.assertEqual(response.headers["Access-Control-Allow-Origin"], "http://localhost:30000")
        events = await self.events()
        self.assertEqual([event["type"] for event in events], ["speech.transcribed", "scene.changed"])
        self.assertEqual([event["source"] for event in events], ["discord_voice", "foundry"])
        self.assertTrue(all(event["campaign_id"] == "test-campaign" and
                            event["session_id"] == "test-session" for event in events))
        self.assertEqual(events[1]["payload"], {"scene_id": "scene-market", "scene_name": "Тестовый рынок"})
        self.assertEqual(events[1]["occurred_at"], "2026-12-02T08:00:00.123000+00:00")
        self.assertLessEqual(before, datetime.fromisoformat(events[1]["received_at"]))
        self.assertLessEqual(datetime.fromisoformat(events[1]["received_at"]), after)
        self.assertIsNone(events[1]["actor_id"])
        self.assertEqual(events[1]["schema_version"], 1)
        response = await self.post_foundry(scene_name="Retry must not overwrite the original")
        self.assertEqual((await response.json())["status"], "duplicate")
        self.assertEqual(await self.events(), events)
        self.assertEqual([event.to_dict() for event in received], events)
        self.assertEqual(self.editor.toPlainText(), draft)
        self.signals.handle_user_message.assert_not_called()

    async def test_foundry_module_retries_lost_http_response_without_a_second_journal_record(self):
        project = Path(__file__).resolve().parents[3]
        node = project / "tools/discord-voice-test/.runtime/node-v24.23.0-win-x64/node.exe"
        if not node.is_file():
            node = shutil.which("node")
        if not node:
            self.skipTest("Node.js is needed to test the Foundry module HTTP client")
        self.assertEqual((await self.post()).status, 200)
        draft = self.editor.toPlainText()
        child = await asyncio.create_subprocess_exec(
            str(node), str(project / "tools/foundry-sow-bridge/test/http-client.mjs"),
            cwd=project, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env={**os.environ, "SOW_TEST_FOUNDRY_URL": self.url, "SOW_TEST_FOUNDRY_TOKEN": self.bridge.token},
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        )
        try:
            stdout, stderr = await asyncio.wait_for(child.communicate(), timeout=15)
        except BaseException:
            if child.returncode is None:
                child.kill()
                await child.communicate()
            raise
        self.assertEqual(child.returncode, 0, stderr.decode("utf-8"))
        self.assertEqual(json.loads(stdout)["attempts"], 2)
        self.assertEqual(json.loads(stdout)["status"], "duplicate")
        events = await self.events()
        self.assertEqual([event["event_id"] for event in events], ["event-1", "foundry-http-event-1"])
        self.assertEqual([event["source"] for event in events], ["discord_voice", "foundry"])
        self.assertTrue(all(event["campaign_id"] == self.bridge.campaign_id and
                            event["session_id"] == self.bridge.session_id for event in events))
        self.assertEqual(self.editor.toPlainText(), draft)
        self.signals.handle_user_message.assert_not_called()

    async def test_foundry_preflight_authentication_and_origin_restrictions(self):
        headers = {"Origin": "http://localhost:30000", "Access-Control-Request-Method": "POST",
                   "Access-Control-Request-Headers": "authorization,content-type",
                   "Access-Control-Request-Private-Network": "true"}
        async with ClientSession() as anonymous:
            response = await anonymous.options(self.url + "/foundry/events", headers=headers)
            self.assertEqual(response.status, 204)
            self.assertEqual(response.headers["Access-Control-Allow-Origin"], headers["Origin"])
            self.assertEqual(response.headers["Access-Control-Allow-Private-Network"], "true")
            response = await anonymous.post(self.url + "/foundry/events", json={}, headers={"Origin": headers["Origin"]})
            self.assertEqual(response.status, 401)
            self.assertEqual(response.headers["Access-Control-Allow-Origin"], headers["Origin"])
            response = await anonymous.post(self.url + "/foundry/events", json={}, headers={"Authorization": "Bearer wrong-token"})
            self.assertEqual(response.status, 401)
            response = await anonymous.options(self.url + "/utterances", headers=headers)
            self.assertEqual(response.status, 401)
            response = await anonymous.options(self.url + "/foundry/events", headers={**headers, "Origin": "https://untrusted.example"})
            self.assertEqual(response.status, 403)
            response = await anonymous.options(self.url + "/foundry/events", headers={**headers, "Access-Control-Request-Headers": "x-other"})
            self.assertEqual(response.status, 403)
        response = await self.client.post(self.url + "/foundry/events", json={}, headers={"Origin": "https://untrusted.example"})
        self.assertEqual(response.status, 403)
        self.assertEqual(await self.events(), [])

    async def test_foundry_invalid_input_and_storage_failure_can_retry_without_side_effects(self):
        for changes in [{"event_id": ""}, {"event_id": []}, {"type": "actor.changed"},
                        {"scene_id": None}, {"scene_name": " "}, {"occurred_at": []},
                        {"occurred_at": "2026-12-02T08:00:00"}]:
            self.assertEqual((await self.post_foundry(**changes)).status, 400)
        for payload in [[], None]:
            response = await self.client.post(self.url + "/foundry/events", json=payload)
            self.assertEqual(response.status, 400)
        self.assertEqual(await self.events(), [])
        received = []
        self.bridge.event_bus.subscribe(received.append)
        with patch.object(self.bridge.journal, "append", side_effect=sqlite3.OperationalError("test failure")):
            with self.assertLogs("Foundry Bridge", level="ERROR"):
                response = await self.post_foundry()
        self.assertEqual(response.status, 503)
        self.assertTrue((await response.json())["retryable"])
        self.assertEqual(received, [])
        self.assertEqual(await self.events(), [])
        self.assertEqual((await self.post_foundry()).status, 200)
        self.assertEqual(len(received), 1)
        self.assertEqual(self.editor.toPlainText(), "Master's existing draft")
        self.signals.handle_user_message.assert_not_called()

    async def test_session_event_contract_and_separate_capture_and_receipt_times(self):
        text = "  Привет, мастер!\nВторая строка.  "
        before = datetime.now(timezone.utc)
        response = await self.post(text=text, occurred_at="2026-11-24T19:00:00.123+07:00",
                                   received_at="2000-01-01T00:00:00Z")
        after = datetime.now(timezone.utc)
        self.assertEqual(response.status, 200)
        event, = await self.events()
        received_at = event.pop("received_at")
        self.assertLessEqual(before, datetime.fromisoformat(received_at))
        self.assertLessEqual(datetime.fromisoformat(received_at), after)
        self.assertEqual(event, {
            "event_id": "event-1", "campaign_id": "test-campaign", "session_id": "test-session",
            "type": "speech.transcribed", "source": "discord_voice",
            "occurred_at": "2026-11-24T12:00:00.123000+00:00", "actor_id": None,
            "payload": {"discord_user_id": self.payload["discord_user_id"], "text": text},
            "schema_version": 1,
        })
        self.assertIn("Привет, мастер! Вторая строка.", self.editor.toPlainText())
        self.signals.handle_user_message.assert_not_called()

    async def test_known_actor_binding_is_saved_separately_from_discord_speaker(self):
        await self.client.close()
        await self.bridge.close()
        self.bridge = self.new_bridge({self.payload["discord_user_id"]: "foundry-actor-1"})
        await self.connect_bridge()
        self.assertEqual((await self.post()).status, 200)
        event, = await self.events()
        self.assertEqual(event["actor_id"], "foundry-actor-1")
        self.assertEqual(event["payload"]["discord_user_id"], self.payload["discord_user_id"])

    async def test_retry_deduplication_and_generation_clear_race(self):
        self.bridge.generation_started()
        response = await self.post()
        self.assertEqual(response.status, 409)
        self.assertTrue((await response.json())["retryable"])
        self.assertEqual(await self.events(), [])
        self.editor.clear()  # Existing send handler clears the submitted draft.
        self.bridge.generation_finished()
        self.assertEqual((await self.post()).status, 200)
        response = await self.post()
        self.assertEqual((await response.json())["status"], "duplicate")
        self.assertEqual(self.editor.toPlainText().count("First speaker."), 1)
        self.assertEqual(len(await self.events()), 1)

    async def test_journal_and_deduplication_survive_bridge_restart(self):
        self.assertEqual((await self.post()).status, 200)
        self.assertTrue(MockVttAdapter(self.bridge.event_bus).publish_scene_change())
        self.assertEqual((await self.post_foundry()).status, 200)
        original = await self.events()
        await self.client.close()
        await self.bridge.close()
        self.editor.clear()
        self.bridge = self.new_bridge()
        await self.connect_bridge()
        received = []
        self.bridge.event_bus.subscribe(received.append)
        response = await self.post(text="Different retry must not replace the original.")
        self.assertEqual((await response.json())["status"], "duplicate")
        self.assertFalse(MockVttAdapter(self.bridge.event_bus).publish_scene_change())
        self.assertEqual((await (await self.post_foundry()).json())["status"], "duplicate")
        self.assertEqual(received, [])
        self.assertEqual(await self.events(), original)
        self.assertEqual(self.editor.toPlainText(), "")
        self.assertEqual([event.to_dict() for event in read_session_events(self.journal_path)], original)
        # The offline reader uses only the standard library and does not start SOW.
        result = subprocess.run([sys.executable, "-B", "-m", "app.utils.session_journal",
                                 "--database", str(self.journal_path)],
                                cwd=Path(__file__).resolve().parents[3], capture_output=True,
                                text=True, encoding="utf-8", timeout=10,
                                env={**os.environ, "PYTHONUTF8": "1"},
                                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["events"], original)
        self.signals.handle_user_message.assert_not_called()

    async def test_invalid_capture_time_or_full_draft_does_not_persist(self):
        for value in [None, [], 42, "", "not-a-date", "2026-11-24T12:00:00"]:
            self.assertEqual((await self.post(occurred_at=value)).status, 400)
        self.assertEqual((await self.post(event_id="")).status, 400)
        self.assertEqual((await self.post(text="  ")).status, 400)
        self.assertEqual(await self.events(), [])
        self.editor.setPlainText("x" * 64000)
        self.assertEqual((await self.post()).status, 409)
        self.assertEqual(await self.events(), [])

    async def test_storage_failure_does_not_modify_draft_and_delivery_can_retry(self):
        draft = self.editor.toPlainText()
        received = []
        self.bridge.event_bus.subscribe(received.append)
        with patch.object(self.bridge.journal, "append", side_effect=sqlite3.OperationalError("test failure")):
            with self.assertLogs("Discord Voice Bridge", level="ERROR"):
                response = await self.post()
        self.assertEqual(response.status, 503)
        self.assertTrue((await response.json())["retryable"])
        self.assertEqual(self.editor.toPlainText(), draft)
        self.assertEqual(await self.events(), [])
        self.assertEqual(received, [])
        self.assertEqual((await self.post()).status, 200)
        self.assertEqual(len(await self.events()), 1)
        self.assertEqual(len(received), 1)
        self.signals.handle_user_message.assert_not_called()

    async def test_auth_allowlist_channel_and_target_fail_closed(self):
        async with ClientSession() as anonymous:
            self.assertEqual((await anonymous.get(self.url + "/status")).status, 401)
            self.assertEqual((await anonymous.get(self.url + "/session-events")).status, 401)
        self.assertEqual((await self.post(discord_user_id="999999999999999999")).status, 403)
        self.assertEqual((await self.post(discord_user_id=[])).status, 403)
        self.assertEqual((await self.post(voice_channel_id="999999999999999999")).status, 403)
        self.info["current_chat"] = "chat-2"
        self.assertEqual((await self.post()).status, 409)
        self.info["current_chat"] = "chat-1"
        self.info["conversation_method"] = "OpenRouter"
        self.assertEqual((await self.post()).status, 409)
        self.assertEqual(self.editor.toPlainText(), "Master's existing draft")
        self.assertEqual(await self.events(), [])
        self.signals.handle_user_message.assert_not_called()


class SessionJournalTests(unittest.TestCase):
    def test_database_uniqueness_and_session_isolation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "journal.sqlite3"
            first = SessionJournal(path)
            second = SessionJournal(path)
            event = SessionEvent("same-id", "campaign-a", "session-a", "speech.transcribed",
                                 "discord_voice", "2026-11-24T12:00:00+00:00",
                                 "2026-11-24T12:00:05+00:00", None,
                                 {"discord_user_id": "222222222222222222", "text": "Привет"})
            self.assertTrue(first.append(event))
            self.assertFalse(second.append(event))
            self.assertEqual(second.read("campaign-a", "session-a"), [event])
            self.assertEqual(second.read("campaign-a", "session-b"), [])
            self.assertEqual(second.read("campaign-b", "session-a"), [])

    def test_bus_persists_before_observers_and_rejects_another_session(self):
        with tempfile.TemporaryDirectory() as directory:
            journal = SessionJournal(Path(directory) / "journal.sqlite3")
            bus = SessionEventBus(journal)
            observed = []
            bus.subscribe(lambda event: observed.append(journal.read()))
            mock = MockVttAdapter(bus)
            self.assertTrue(mock.publish_scene_change())
            self.assertEqual(observed, [[mock.event]])
            other_bus = SessionEventBus(journal, session_id="other-session")
            with self.assertRaisesRegex(ValueError, "different campaign or session"):
                other_bus.publish(mock.event)
            self.assertEqual(journal.read(bus.campaign_id, "other-session"), [])

    def test_mock_cli_publishes_only_one_scene_change_on_repeated_runs(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "journal.sqlite3"
            statuses = []
            for _ in range(2):
                result = subprocess.run([sys.executable, "-B", "-m", "app.utils.mock_vtt_adapter",
                                         "--database", str(path)],
                                        cwd=Path(__file__).resolve().parents[3], capture_output=True,
                                        text=True, encoding="utf-8", timeout=10,
                                        env={**os.environ, "PYTHONUTF8": "1"},
                                        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0)
                self.assertEqual(result.returncode, 0, result.stderr)
                statuses.append(json.loads(result.stdout)["status"])
            self.assertEqual(statuses, ["published", "duplicate"])
            events = read_session_events(path)
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0].type, "scene.changed")


if __name__ == "__main__":
    unittest.main()
