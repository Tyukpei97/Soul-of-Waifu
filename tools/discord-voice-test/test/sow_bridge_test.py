import json
import os
from pathlib import Path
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
        local_config = Path(__file__).resolve().parents[1] / "config.json"
        original_read_text = Path.read_text

        def fixture_read_text(path, *args, **kwargs):
            if path == local_config:
                return json.dumps(TEST_CONFIG)
            return original_read_text(path, *args, **kwargs)

        # The unit test must work without a private config.json or real Discord IDs.
        with patch.object(Path, "read_text", fixture_read_text):
            self.bridge = DiscordVoiceBridge(self.signals, Path(self.directory.name) / "bridge.json")
        await self.bridge.start()
        info = json.loads(self.bridge.discovery_path.read_text())
        self.url = info["url"]
        self.client = ClientSession(headers={"Authorization": "Bearer " + info["token"]})
        self.payload = {"event_id": "event-1", "voice_channel_id": self.bridge.channel_id,
                        "discord_user_id": "222222222222222222", "text": "First speaker.",
                        "character": "NPC", "chat_id": "chat-1"}

    async def asyncTearDown(self):
        await self.client.close()
        await self.bridge.close()
        self.assertFalse(self.bridge.discovery_path.exists())
        self.editor.close()
        self.stack.close()
        self.directory.cleanup()

    async def post(self, **changes):
        return await self.client.post(self.url + "/utterances", json={**self.payload, **changes})

    async def test_manual_delivery_preserves_draft_and_never_calls_generation(self):
        response = await self.post()
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["mode"], "Manual")
        self.assertEqual(self.editor.toPlainText(), "Master's existing draft\n222222222222222222 → First speaker.")
        response = await self.post(event_id="event-2", discord_user_id="333333333333333333", text="Second speaker.")
        self.assertEqual(response.status, 200)
        self.assertIn("333333333333333333 → Second speaker.", self.editor.toPlainText())
        self.signals.handle_user_message.assert_not_called()

    async def test_retry_deduplication_and_generation_clear_race(self):
        self.bridge.generation_started()
        response = await self.post()
        self.assertEqual(response.status, 409)
        self.assertTrue((await response.json())["retryable"])
        self.editor.clear()  # Existing send handler clears the submitted draft.
        self.bridge.generation_finished()
        self.assertEqual((await self.post()).status, 200)
        response = await self.post()
        self.assertEqual((await response.json())["status"], "duplicate")
        self.assertEqual(self.editor.toPlainText().count("First speaker."), 1)

    async def test_auth_allowlist_channel_and_target_fail_closed(self):
        async with ClientSession() as anonymous:
            self.assertEqual((await anonymous.get(self.url + "/status")).status, 401)
        self.assertEqual((await self.post(discord_user_id="999999999999999999")).status, 403)
        self.assertEqual((await self.post(discord_user_id=[])).status, 403)
        self.assertEqual((await self.post(voice_channel_id="999999999999999999")).status, 403)
        self.info["current_chat"] = "chat-2"
        self.assertEqual((await self.post()).status, 409)
        self.info["current_chat"] = "chat-1"
        self.info["conversation_method"] = "OpenRouter"
        self.assertEqual((await self.post()).status, 409)
        self.assertEqual(self.editor.toPlainText(), "Master's existing draft")
        self.signals.handle_user_message.assert_not_called()


if __name__ == "__main__":
    unittest.main()
