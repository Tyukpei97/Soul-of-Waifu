// Offline integration: Windows speech synthesis -> Opus -> PCM -> real CPU Whisper.
// Audio stays in pipes and memory; no Discord login or audio files.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import OpusScript from 'opusscript';
import { WhisperBridge } from '../whisper.mjs';
import { SAMPLE_RATE, CHANNELS, validateConfig } from '../core.mjs';
import { readFile } from 'node:fs/promises';
import { SowSink } from '../sow_sink.mjs';

const { values: args } = parseArgs({ options: {
  python: { type: 'string' }, 'model-path': { type: 'string' },
  sow: { type: 'boolean', default: false }, 'sow-discovery': { type: 'string' },
} });
assert.ok(args.python, '--python is required');
// Offline tests use fictional fixtures; live SOW delivery uses the local allowlist.
const config = validateConfig(JSON.parse(await readFile(
  new URL(args.sow ? '../config.json' : '../config.example.json', import.meta.url), 'utf8')));
const [firstUserId, secondUserId] = config.allowedUserIds;
const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
$english = @($speaker.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq 'en' })
if ($english.Count) { $speaker.SelectVoice($english[0].VoiceInfo.Name) }
$format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(48000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Stereo)
$memory = [System.IO.MemoryStream]::new()
$speaker.SetOutputToAudioStream($memory, $format)
$speaker.Speak($env:SOW_TEST_TEXT)
$speaker.Dispose()
$bytes = $memory.ToArray()
[Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
$memory.Dispose()
`;

function speech(text) {
  const env = { ...process.env, SOW_TEST_TEXT: text };
  delete env.DISCORD_BOT_TOKEN;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    env, windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr?.toString('utf8') || result.error?.message);
  let pcm = result.stdout;
  if (pcm.subarray(0, 4).toString() === 'RIFF') {
    let offset = 12;
    while (offset + 8 <= pcm.length) {
      const size = pcm.readUInt32LE(offset + 4);
      if (pcm.subarray(offset, offset + 4).toString() === 'data') {
        pcm = pcm.subarray(offset + 8, offset + 8 + size);
        break;
      }
      offset += 8 + size + (size % 2);
    }
  }
  assert.ok(pcm.length > SAMPLE_RATE * 4);
  const codec = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);
  const decoded = [];
  try {
    for (let offset = 0; offset < pcm.length; offset += 3840) {
      const frame = Buffer.alloc(3840);
      pcm.copy(frame, 0, offset, Math.min(offset + frame.length, pcm.length));
      decoded.push(Buffer.from(codec.decode(codec.encode(frame, 960))));
    }
  } finally { codec.delete(); }
  return Buffer.concat(decoded);
}

const capturedAt = [];
capturedAt.push(new Date().toISOString());
const first = speech('Hello. This is a Discord voice recognition test.');
capturedAt.push(new Date().toISOString());
const second = speech('The second speaker is testing a different sentence.');
const bridge = new WhisperBridge({ python: args.python, modelPath: args['model-path'], language: 'en' });
try {
  const info = await bridge.ready;
  assert.equal(info.device, 'cpu');
  const results = await Promise.all([
    bridge.transcribe(firstUserId, first),
    bridge.transcribe(secondUserId, second),
  ]);
  assert.match(results[0], /discord/i);
  assert.match(results[1], /second|speaker/i);
  assert.notEqual(results[0], results[1]);
  console.log(`Speaker 1 → ${results[0]}`);
  console.log(`Speaker 2 → ${results[1]}`);
  if (args.sow) {
    const sink = new SowSink(config, { discoveryPath: args['sow-discovery'] });
    try {
      const target = await sink.connect();
      for (let index = 0; index < results.length; index++) {
        const delivery = await sink.send(config.allowedUserIds[index], results[index], capturedAt[index]);
        assert.equal(delivery.status, 'draft');
        assert.equal(delivery.mode, 'Manual');
      }
      console.log(`Both transcripts delivered to SOW draft for ${target.character}. Press Send in SOW to generate manually.`);
    } finally { sink.close(); }
  }
  console.log('Offline Opus/Whisper integration passed; no audio files were created.');
} finally { bridge.close(); }
