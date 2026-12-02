import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, canReceive, UtteranceBuffer } from '../core.mjs';

const config = validateConfig({ voiceChannelId: '111111111111111111',
  allowedUserIds: ['222222222222222222', '333333333333333333'] });

test('only the two allowed users in the configured channel are eligible', () => {
  for (const userId of config.allowedUserIds) assert.equal(canReceive(config, userId, config.voiceChannelId, config.voiceChannelId), true);
  assert.equal(canReceive(config, '999999999999999999', config.voiceChannelId, config.voiceChannelId), false);
  assert.equal(canReceive(config, config.allowedUserIds[0], '999999999999999999', config.voiceChannelId), false);
  assert.equal(canReceive(config, config.allowedUserIds[0], config.voiceChannelId, '999999999999999999'), false);
  assert.equal(canReceive(config, config.allowedUserIds[0], undefined, config.voiceChannelId), false);
});

test('invalid, duplicate, numeric and expanded allowlists fail closed', () => {
  for (const ids of [[], ['222222222222222222'], [...config.allowedUserIds, '999999999999999999'],
    [config.allowedUserIds[0], config.allowedUserIds[0]], [222222222222222222, config.allowedUserIds[1]]]) {
    assert.throws(() => validateConfig({ ...config, allowedUserIds: ids }));
  }
});

test('overlapping speakers retain separate PCM and speaker attribution', () => {
  const received = [];
  const a = new UtteranceBuffer((pcm) => received.push(['A', [...pcm]]), { maxBytes: 16, minBytes: 4 });
  const b = new UtteranceBuffer((pcm) => received.push(['B', [...pcm]]), { maxBytes: 16, minBytes: 4 });
  a.push(Buffer.alloc(4, 1)); b.push(Buffer.alloc(4, 2)); a.push(Buffer.alloc(4, 3));
  b.flush(); a.flush();
  assert.deepEqual(received, [['B', [2,2,2,2]], ['A', [1,1,1,1,3,3,3,3]]]);
});

test('long speech is split without losing or mixing samples', () => {
  const chunks = [];
  const audio = new UtteranceBuffer((pcm) => chunks.push(pcm), { maxBytes: 16, minBytes: 4 });
  const pcm = Buffer.from(Array.from({ length: 40 }, (_, index) => index));
  audio.push(pcm); audio.flush();
  assert.deepEqual(chunks.map((part) => part.length), [16, 16, 8]);
  assert.deepEqual(Buffer.concat(chunks), pcm);
  assert.equal(audio.bytes, 0);
});

test('cancelled and too-short utterances are discarded', () => {
  const chunks = [];
  const audio = new UtteranceBuffer((pcm) => chunks.push(pcm), { maxBytes: 16, minBytes: 8 });
  audio.push(Buffer.alloc(4)); audio.flush();
  audio.push(Buffer.alloc(8)); audio.abort(); audio.flush();
  assert.equal(chunks.length, 0);
  assert.throws(() => audio.push(Buffer.alloc(3)));
});

test('capture time belongs to the first PCM packet and resets for each utterance', () => {
  const chunks = [];
  let time = '2026-12-01T15:00:00.000Z';
  const audio = new UtteranceBuffer((pcm, capturedAt) => chunks.push(capturedAt),
    { maxBytes: 16, minBytes: 4, now: () => time });
  audio.push(Buffer.alloc(4));
  time = '2026-12-01T15:00:02.000Z';
  audio.push(Buffer.alloc(4));
  audio.flush();
  audio.push(Buffer.alloc(16)); // A full buffer is a separate utterance.
  audio.push(Buffer.alloc(4));
  audio.abort();
  time = '2026-12-01T15:00:03.000Z';
  audio.push(Buffer.alloc(4));
  audio.flush();
  assert.deepEqual(chunks, ['2026-12-01T15:00:00.000Z', '2026-12-01T15:00:02.000Z',
    '2026-12-01T15:00:03.000Z']);
});
