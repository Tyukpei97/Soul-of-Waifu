import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MAX_UTTERANCE_BYTES } from './core.mjs';

const here = dirname(fileURLToPath(import.meta.url));

export class WhisperBridge {
  constructor({ python, modelPath, language, onFatal = () => {} }) {
    this.queue = [];
    this.active = null;
    this.sequence = 0;
    this.closed = false;
    this.onFatal = onFatal;
    const args = ['-B', '-u', join(here, 'whisper_worker.py')];
    if (modelPath) args.push('--model-path', modelPath);
    if (language) args.push('--language', language);
    // The Discord token is used only by the Node client, never by the worker.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !['path', 'discord_bot_token'].includes(key.toLowerCase())));
    const pythonDir = dirname(python);
    env[process.platform === 'win32' ? 'Path' : 'PATH'] = [
      pythonDir, join(pythonDir, 'Library', 'bin'), join(pythonDir, 'Scripts'),
      process.env.Path ?? process.env.PATH ?? '',
    ].join(process.platform === 'win32' ? ';' : ':');
    Object.assign(env, { PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1',
      HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', CUDA_VISIBLE_DEVICES: '' });
    this.ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.startupTimer = setTimeout(() => this.fail(new Error('Whisper startup timed out.')), 120_000);
    this.child = spawn(python, args, { cwd: here, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', (line) => {
      try { this.handle(JSON.parse(line)); }
      catch (error) { this.fail(new Error(`Invalid Whisper response: ${error.message}`)); }
    });
    this.child.stderr.on('data', (data) => process.stderr.write(data));
    this.child.stdin.on('error', (error) => this.fail(error));
    this.child.on('error', (error) => this.fail(error));
    this.child.on('exit', (code, signal) => {
      if (!this.closed) this.fail(new Error(`Whisper exited: ${signal ?? code}`));
    });
  }

  handle(message) {
    if (message.type === 'ready') {
      // CTranslate2 reports CPU INT8 as int8_float32 (INT8 weights / FP32 activations).
      if (message.model !== 'small' || message.device !== 'cpu' ||
          !['int8', 'int8_float32'].includes(message.compute_type)) {
        throw new Error('Worker must use small on CPU/INT8.');
      }
      clearTimeout(this.startupTimer);
      this.info = message;
      this.readyResolve(message);
      this.pump();
      return;
    }
    const active = this.active;
    if (!active || message.id !== active.id || message.user_id !== active.userId ||
        !['result', 'error'].includes(message.type)) throw new Error('Whisper frame ID mismatch.');
    clearTimeout(this.jobTimer);
    this.active = null;
    if (message.type === 'error') active.reject(new Error(message.message));
    else active.resolve(message.text);
    this.pump();
  }

  transcribe(userId, pcm) {
    if (this.closed) return Promise.reject(new Error('Whisper worker is closed.'));
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 4 || pcm.length > MAX_UTTERANCE_BYTES) {
      return Promise.reject(new Error('Invalid PCM utterance.'));
    }
    // Bounded memory even when CPU transcription falls behind live speech.
    if (this.queue.length + Number(Boolean(this.active)) >= 8) {
      return Promise.reject(new Error('Whisper queue is full; this utterance was dropped.'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ id: ++this.sequence, userId, pcm, resolve, reject });
      this.pump();
    });
  }

  pump() {
    if (this.closed || !this.info || this.active || !this.queue.length) return;
    const job = this.queue.shift();
    const { pcm } = job;
    delete job.pcm;
    this.active = job;
    this.jobTimer = setTimeout(() => this.fail(new Error('Whisper transcription timed out.')), 180_000);
    const header = JSON.stringify({ id: job.id, user_id: job.userId, pcm_bytes: pcm.length });
    this.child.stdin.write(header + '\n');
    this.child.stdin.write(pcm);
  }

  fail(error) {
    if (this.closed) return;
    this.readyReject(error);
    this.close(error);
    this.onFatal(error);
  }

  close(error = new Error('Stopped.')) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.startupTimer);
    clearTimeout(this.jobTimer);
    this.active?.reject(error);
    this.active = null;
    for (const job of this.queue.splice(0)) job.reject(error);
    this.child.stdin.destroy();
    this.lines.close();
    this.child.kill();
  }
}
