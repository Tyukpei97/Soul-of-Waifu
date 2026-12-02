import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export class SowSink {
  constructor(config, { discoveryPath = resolve(here, '../../.runtime-cache/discord-voice-bridge.json') } = {}) {
    this.config = config;
    this.discoveryPath = discoveryPath;
    this.queue = [];
    this.closed = false;
    this.sending = false;
    this.lifetime = new AbortController();
  }

  async connect() {
    let info;
    try { info = JSON.parse(await readFile(this.discoveryPath, 'utf8')); }
    catch { throw new Error('SOW voice bridge not found. Start SOW with F5 and open the NPC chat first.'); }
    const url = new URL(info.url);
    if (info.protocol !== 1 || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
        !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        typeof info.token !== 'string' || info.token.length < 20) {
      throw new Error('Invalid SOW loopback bridge descriptor.');
    }
    this.url = url.origin;
    this.token = info.token;
    const target = await this.request('/status');
    if (target.mode !== 'Manual' || target.provider !== 'Local LLM' ||
        target.voice_channel_id !== this.config.voiceChannelId ||
        JSON.stringify([...target.allowed_user_ids].sort()) !== JSON.stringify([...this.config.allowedUserIds].sort())) {
      throw new Error('SOW Manual bridge target or allowlist does not match this adapter.');
    }
    this.target = target;
    return target;
  }

  async request(path, data) {
    const response = await fetch(this.url + path, {
      method: data ? 'POST' : 'GET', redirect: 'error',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(3000)]),
    });
    const body = response.headers.get('content-type')?.includes('application/json')
      ? await response.json() : { error: await response.text() };
    if (!response.ok) {
      const error = new Error(`SOW ${response.status}: ${body.error ?? 'request failed'}`);
      error.retryable = [409, 503].includes(response.status) && body.retryable === true;
      throw error;
    }
    return body;
  }

  send(userId, text, capturedAt) {
    if (this.closed || !this.target) return Promise.reject(new Error('SOW bridge is not connected.'));
    if (!this.config.allowedUserIds.includes(userId)) return Promise.reject(new Error('Speaker is not allowed.'));
    if (typeof capturedAt !== 'string' || !Number.isFinite(Date.parse(capturedAt))) {
      return Promise.reject(new Error('Speech capture time is required.'));
    }
    if (this.queue.length + Number(this.sending) >= 64) return Promise.reject(new Error('SOW delivery queue is full.'));
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject, data: {
        event_id: randomUUID(), voice_channel_id: this.config.voiceChannelId,
        occurred_at: capturedAt,
        discord_user_id: userId, text, character: this.target.character, chat_id: this.target.chat_id,
      } });
      this.pump();
    });
  }

  async pump() {
    if (this.sending) return;
    this.sending = true;
    while (this.queue.length && !this.closed) {
      const job = this.queue.shift();
      const deadline = Date.now() + 180_000;
      try {
        for (;;) {
          try { job.resolve(await this.request('/utterances', job.data)); break; }
          catch (error) {
            if (this.closed || !error.retryable || Date.now() >= deadline) throw error;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
        }
      } catch (error) { job.reject(error); }
    }
    this.sending = false;
  }

  close() {
    this.closed = true;
    this.lifetime.abort();
    for (const job of this.queue.splice(0)) job.reject(new Error('SOW delivery stopped.'));
  }
}
