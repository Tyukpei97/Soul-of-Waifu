export const SAMPLE_RATE = 48_000;
export const CHANNELS = 2;
export const BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * 2;
export const MAX_UTTERANCE_BYTES = 20 * BYTES_PER_SECOND;
export const MIN_UTTERANCE_BYTES = Math.floor(0.25 * BYTES_PER_SECOND);

export function validateConfig(config) {
  const isId = (value) => typeof value === 'string' && /^[0-9]{17,20}$/.test(value);
  if (!isId(config.voiceChannelId)) throw new Error('voiceChannelId must be a Discord ID string.');
  if (!Array.isArray(config.allowedUserIds) || config.allowedUserIds.length !== 2 ||
      !config.allowedUserIds.every(isId) || new Set(config.allowedUserIds).size !== 2) {
    throw new Error('allowedUserIds must contain exactly two different Discord ID strings.');
  }
  return Object.freeze({
    voiceChannelId: config.voiceChannelId,
    allowedUserIds: Object.freeze([...config.allowedUserIds]),
  });
}

export function canReceive(config, userId, userChannelId, botChannelId) {
  return config.allowedUserIds.includes(userId) &&
    userChannelId === config.voiceChannelId && botChannelId === config.voiceChannelId;
}

// One accumulator per speaker; long uninterrupted speech is split at 20 seconds.
export class UtteranceBuffer {
  constructor(onUtterance, { maxBytes = MAX_UTTERANCE_BYTES, minBytes = MIN_UTTERANCE_BYTES,
    now = () => new Date().toISOString() } = {}) {
    this.onUtterance = onUtterance;
    this.maxBytes = maxBytes;
    this.minBytes = minBytes;
    this.now = now;
    this.chunks = [];
    this.bytes = 0;
    this.capturedAt = null;
  }

  push(pcm) {
    if (pcm.length % 4 !== 0) throw new Error('PCM must be stereo signed 16-bit samples.');
    let offset = 0;
    while (offset < pcm.length) {
      if (this.bytes === 0) this.capturedAt = this.now();
      const length = Math.min(this.maxBytes - this.bytes, pcm.length - offset);
      this.chunks.push(Buffer.from(pcm.subarray(offset, offset + length)));
      this.bytes += length;
      offset += length;
      if (this.bytes === this.maxBytes) this.flush();
    }
  }

  flush() {
    const chunks = this.chunks;
    const bytes = this.bytes;
    const capturedAt = this.capturedAt;
    this.abort();
    if (bytes >= this.minBytes) this.onUtterance(Buffer.concat(chunks, bytes), capturedAt);
  }

  abort() {
    this.chunks = [];
    this.bytes = 0;
    this.capturedAt = null;
  }
}
