import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SowSink } from '../sow_sink.mjs';

const config = { voiceChannelId: '111111111111111111', allowedUserIds: ['222222222222222222', '333333333333333333'] };

test('delivery preserves speaker/target and retries busy without creating a second event', async () => {
  const posts = [];
  const token = 'local-test-token-not-a-discord-token';
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/status') {
      response.end(JSON.stringify({ mode: 'Manual', provider: 'Local LLM', character: 'NPC', chat_id: 'chat-1',
        voice_channel_id: config.voiceChannelId, allowed_user_ids: config.allowedUserIds }));
      return;
    }
    assert.equal(request.url, '/utterances');
    let raw = '';
    for await (const chunk of request) raw += chunk;
    posts.push(JSON.parse(raw));
    if (posts.length === 1) {
      response.statusCode = 409;
      response.end(JSON.stringify({ error: 'generation_busy', retryable: true }));
    } else response.end(JSON.stringify({ status: 'draft', mode: 'Manual' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const directory = await mkdtemp(join(tmpdir(), 'sow-sink-'));
  const discoveryPath = join(directory, 'bridge.json');
  await writeFile(discoveryPath, JSON.stringify({ protocol: 1, token, url: `http://127.0.0.1:${server.address().port}` }));
  const sink = new SowSink(config, { discoveryPath });
  try {
    await sink.connect();
    await Promise.all([sink.send(config.allowedUserIds[0], 'First.'), sink.send(config.allowedUserIds[1], 'Second.')]);
    assert.equal(posts.length, 3);
    assert.equal(posts[0].event_id, posts[1].event_id);
    assert.notEqual(posts[1].event_id, posts[2].event_id);
    assert.deepEqual(posts.map((p) => p.discord_user_id), [config.allowedUserIds[0], config.allowedUserIds[0], config.allowedUserIds[1]]);
    assert.ok(posts.every((p) => p.character === 'NPC' && p.chat_id === 'chat-1' && p.voice_channel_id === config.voiceChannelId));
    await assert.rejects(sink.send('999999999999999999', 'Ignored.'));
  } finally {
    sink.close();
    await new Promise((resolve) => server.close(resolve));
    await unlink(discoveryPath);
    await rmdir(directory);
  }
});
