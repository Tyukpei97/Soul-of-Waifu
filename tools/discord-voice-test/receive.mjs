import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { getCiphers } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Events, GatewayIntentBits, ChannelType, PermissionFlagsBits } from 'discord.js';
import { joinVoiceChannel, entersState, VoiceConnectionStatus, EndBehaviorType,
  generateDependencyReport } from '@discordjs/voice';
import * as davey from '@snazzah/davey';
import OpusScript from 'opusscript';
import { validateConfig, canReceive, UtteranceBuffer, SAMPLE_RATE, CHANNELS, BYTES_PER_SECOND } from './core.mjs';
import { WhisperBridge } from './whisper.mjs';
import { SowSink } from './sow_sink.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({ options: {
  python: { type: 'string', default: process.env.SOW_PYTHON ?? '' },
  'model-path': { type: 'string', default: process.env.WHISPER_MODEL_PATH ?? '' },
  language: { type: 'string', default: process.env.WHISPER_LANGUAGE ?? '' },
  check: { type: 'boolean', default: false },
  sow: { type: 'boolean', default: false },
} });
const config = validateConfig(JSON.parse(await readFile(join(here, 'config.json'), 'utf8')));
const token = process.env.DISCORD_BOT_TOKEN?.trim() ?? '';
const log = (message) => console.error(message.replaceAll(token || '\0', '[REDACTED]'));
let client;
let connection;
let whisper;
let targetGuildId;
let sowSink;
let stopping = false;
const captures = new Map();
const lifetime = new AbortController();

function stopCapture(userId, flush = false) {
  const capture = captures.get(userId);
  if (!capture) return;
  captures.delete(userId);
  if (flush) capture.audio.flush();
  else capture.audio.abort();
  capture.stream.destroy();
  capture.decoder.delete();
}

function shutdown(reason, code = 0) {
  if (stopping) return;
  stopping = true;
  lifetime.abort();
  process.exitCode = code;
  log(reason);
  for (const userId of [...captures.keys()]) stopCapture(userId);
  if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
  client?.destroy();
  whisper?.close();
  sowSink?.close();
}

function eligible(guild, userId) {
  return !stopping && connection?.state.status === VoiceConnectionStatus.Ready &&
    connection.joinConfig.channelId === config.voiceChannelId &&
    canReceive(config, userId, guild.voiceStates.cache.get(userId)?.channelId,
      guild.voiceStates.cache.get(client.user.id)?.channelId);
}

function startCapture(guild, userId) {
  // No subscription or Opus decoding is created for anyone outside the allowlist.
  if (!eligible(guild, userId) || captures.has(userId)) return;
  const decoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);
  const stream = connection.receiver.subscribe(userId, {
    end: { behavior: EndBehaviorType.AfterSilence, duration: 800 },
  });
  const audio = new UtteranceBuffer((pcm, capturedAt) => {
    whisper.transcribe(userId, pcm).then(async (text) => {
      if (!stopping && text.trim()) {
        console.log(`${userId} → ${text.replace(/\s+/g, ' ').trim()}`);
        if (sowSink) await sowSink.send(userId, text, capturedAt);
      }
    }).catch((error) => { if (!stopping) log(`[${userId}] ${error.message}`); });
  });
  captures.set(userId, { stream, decoder, audio });
  stream.on('data', (packet) => {
    if (!eligible(guild, userId)) { stopCapture(userId); return; }
    try { audio.push(decoder.decode(packet)); }
    catch (error) {
      log(`[${userId}] Opus decode failed; utterance discarded: ${error.message}`);
      stopCapture(userId);
    }
  });
  stream.on('end', () => stopCapture(userId, eligible(guild, userId)));
  stream.on('error', (error) => {
    log(`[${userId}] Voice/DAVE receive failed; utterance discarded: ${error.message}`);
    stopCapture(userId);
  });
  stream.on('close', () => stopCapture(userId));
}

async function checkNodeDependencies() {
  if (!getCiphers().includes('aes-256-gcm')) throw new Error('Native aes-256-gcm is unavailable.');
  const maxProtocol = davey.DAVE_PROTOCOL_VERSION;
  if (!(maxProtocol >= 1)) throw new Error('DAVE native library is unavailable.');
  const session = new davey.DAVESession(maxProtocol, config.allowedUserIds[0], config.voiceChannelId);
  try {
    if (!session.getSerializedKeyPackage().length) throw new Error('DAVE key-package generation failed.');
  } finally { session.reset(); }
  const codec = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);
  try {
    const pcm = Buffer.alloc(960 * CHANNELS * 2);
    const decoded = codec.decode(codec.encode(pcm, 960));
    if (decoded.length !== pcm.length) throw new Error('Opus round-trip failed.');
  } finally { codec.delete(); }
  return maxProtocol;
}

async function main() {
  if (!args.python) throw new Error('Provide --python or use run.ps1.');
  if (!args.check && !token) throw new Error('Set DISCORD_BOT_TOKEN in the process environment.');
  const maxProtocol = await checkNodeDependencies();
  if (args.check) log(generateDependencyReport());
  if (args.sow && !args.check) {
    sowSink = new SowSink(config);
    const target = await sowSink.connect();
    log(`SOW Manual: ${target.character}; chat ${target.chat_id}. Only the master's Send action generates a reply.`);
  }
  whisper = new WhisperBridge({ python: args.python, modelPath: args['model-path'],
    language: args.language, onFatal: (error) => shutdown(error.message, 1) });
  const model = await whisper.ready;
  log(`Faster-Whisper ${model.model}: ${model.device}/${model.compute_type}; DAVE protocol ${maxProtocol}.`);
  if (args.check) {
    const result = await whisper.transcribe(config.allowedUserIds[0], Buffer.alloc(BYTES_PER_SECOND));
    if (result !== '') throw new Error('Silence was unexpectedly transcribed as speech.');
    log(`Checks passed. Local model: ${model.model_path}. No Discord connection was made.`);
    whisper.close();
    return;
  }

  client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  client.on(Events.Error, (error) => shutdown(`Discord client: ${error.message}`, 1));
  client.on(Events.VoiceStateUpdate, (_oldState, state) => {
    if (!targetGuildId || state.guild.id !== targetGuildId) return;
    if (state.id === client.user?.id && state.channelId !== config.voiceChannelId) {
      shutdown('Bot left or was moved out of the configured channel. Stopped.');
    } else if (config.allowedUserIds.includes(state.id) && state.channelId !== config.voiceChannelId) {
      stopCapture(state.id);
    }
  });
  const ready = new Promise((resolve) => client.once(Events.ClientReady, resolve));
  await client.login(token);
  await ready;
  if (stopping) return;
  // Fetch and join this exact channel once. There is no command to join another channel.
  const channel = await client.channels.fetch(config.voiceChannelId);
  if (!channel || channel.type !== ChannelType.GuildVoice) throw new Error('Configured channel must be a guild voice channel.');
  targetGuildId = channel.guild.id;
  const permissions = channel.permissionsFor(await channel.guild.members.fetchMe());
  if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
    throw new Error('Bot requires View Channel and Connect permissions in the configured channel.');
  }
  connection = joinVoiceChannel({
    channelId: config.voiceChannelId, guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator, group: 'sow-voice-test',
    selfDeaf: false, selfMute: true, daveEncryption: true,
  });
  connection.on('error', (error) => shutdown(`Voice connection: ${error.message}`, 1));
  connection.on('stateChange', (_oldState, state) => {
    if (connection.joinConfig.channelId !== config.voiceChannelId) {
      shutdown('Voice target changed. Stopped.');
    } else if (state.status === VoiceConnectionStatus.Disconnected) {
      shutdown('Voice disconnected. Restart the test to reconnect.', 1);
    }
  });
  connection.receiver.speaking.on('start', (userId) => startCapture(channel.guild, userId));
  await entersState(connection, VoiceConnectionStatus.Ready,
    AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]));
  if (stopping) return;
  log(`Connected only to ${config.voiceChannelId}; allowed users: ${config.allowedUserIds.join(', ')}.`);
  log(`DAVE enabled; encrypted session ${connection.voicePrivacyCode ? 'negotiated' : 'awaiting participants'}. Ctrl+C to stop.`);
  for (const userId of config.allowedUserIds) {
    if (connection.receiver.speaking.users.has(userId)) startCapture(channel.guild, userId);
  }
}

process.on('SIGINT', () => shutdown('Stopped.'));
process.on('SIGTERM', () => shutdown('Stopped.'));
main().catch((error) => shutdown(error.message, 1));
