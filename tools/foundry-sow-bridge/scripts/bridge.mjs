export const MODULE_ID = 'foundry-sow-bridge';

function connectionSettings(game) {
  const url = new URL(game.settings.get(MODULE_ID, 'bridgeUrl'));
  const token = game.settings.get(MODULE_ID, 'token');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      typeof token !== 'string' || token.length < 20) {
    throw new Error('Configure the SOW loopback URL and token.');
  }
  return { url: url.origin + '/foundry/events', token };
}

export class FoundrySowBridge {
  constructor({ game, fetchImpl = (...args) => globalThis.fetch(...args), delay = (ms) => new Promise((r) => setTimeout(r, ms)),
    makeId = () => globalThis.crypto.randomUUID(), now = () => new Date().toISOString() }) {
    this.game = game;
    this.fetch = fetchImpl;
    this.delay = delay;
    this.makeId = makeId;
    this.now = now;
    this.activeSceneId = game.scenes.active?.id ?? null;
    this.pending = Promise.resolve();
  }

  onSceneUpdate(scene, changed) {
    if (changed.active === false && this.activeSceneId === scene.id) this.activeSceneId = null;
    if (changed.active !== true || scene.id === this.activeSceneId) return Promise.resolve(null);
    this.activeSceneId = scene.id;
    // updateScene runs on every client. Only the designated GM sends an event.
    if (!this.game.user?.isGM || this.game.users.activeGM?.id !== this.game.user.id ||
        !this.game.settings.get(MODULE_ID, 'enabled')) return Promise.resolve(null);
    let connection, data;
    try {
      connection = connectionSettings(this.game);
      data = { event_id: this.makeId(), type: 'scene.changed', occurred_at: this.now(),
        scene_id: scene.id, scene_name: scene.name };
    } catch {
      return Promise.reject(new Error('Configure the SOW loopback URL and token in module settings.'));
    }
    // Snapshot the event before waiting; retries and later scene updates keep its identity and time.
    const delivery = this.pending.catch(() => {}).then(() => this.send(connection, data));
    this.pending = delivery;
    return delivery;
  }

  async send(connection, data) {
    const body = JSON.stringify(data);
    for (let attempt = 0; attempt < 3; attempt++) {
      let response;
      try {
        response = await this.fetch(connection.url, {
          method: 'POST', mode: 'cors', credentials: 'omit', redirect: 'error',
          headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
          body, signal: AbortSignal.timeout(3000),
        });
        if (response.ok) return await response.json();
      } catch {
        if (attempt === 2) throw new Error('SOW connection failed. Check SOW and browser local network access.');
        response = undefined;
      }
      if (response && response.status < 500) throw new Error(`SOW rejected the scene event (HTTP ${response.status}).`);
      if (attempt === 2) throw new Error('SOW could not save the scene event after three attempts.');
      await this.delay(250);
    }
  }
}

export function registerFoundryModule({ hooks, game, notify, ...dependencies }) {
  const preparedSettingsForms = new WeakSet();
  hooks.on('renderSettingsConfig', (app) => {
    if (!game.user?.isGM || preparedSettingsForms.has(app)) return;
    const formOptions = app.options.form;
    const originalHandler = formOptions.handler;
    if (typeof originalHandler !== 'function') return;
    // Foundry saves every category sequentially. Another module's onChange may
    // reload the page before it reaches us, even while creating a default setting.
    // Keep the native submit path, but put our client settings first in its input.
    formOptions.handler = function saveBridgeSettingsBeforeOtherModules(event, form, formData) {
      const entries = Object.entries(formData.object);
      const bridgeEntries = entries.filter(([key]) => key.startsWith(MODULE_ID + '.'));
      if (bridgeEntries.length) {
        for (const [key] of entries) delete formData.object[key];
        Object.assign(formData.object, Object.fromEntries([
          ...bridgeEntries, ...entries.filter(([key]) => !key.startsWith(MODULE_ID + '.')),
        ]));
      }
      return originalHandler.call(this, event, form, formData);
    };
    preparedSettingsForms.add(app);
  });
  // User documents exist at setup in v14; game.user is not available at init.
  hooks.once('setup', () => {
    const common = { scope: 'client', config: Boolean(game.user?.isGM) };
    game.settings.register(MODULE_ID, 'enabled', { ...common, name: 'Передавать смену сцены в SOW',
      hint: 'Только на клиенте активного GM. Реплики NPC остаются ручными.', type: Boolean, default: false });
    game.settings.register(MODULE_ID, 'bridgeUrl', { ...common, name: 'SOW: адрес моста',
      hint: 'Поле url из .runtime-cache/discord-voice-bridge.json; http://127.0.0.1:порт.', type: String, default: '' });
    game.settings.register(MODULE_ID, 'token', { ...common, name: 'SOW: токен моста',
      hint: 'Поле token из того же файла. Хранится только в этом клиенте; обновите после перезапуска SOW.',
      type: String, default: '' });
  });
  hooks.once('ready', () => {
    const bridge = new FoundrySowBridge({ game, ...dependencies });
    hooks.on('updateScene', (scene, changed) => bridge.onSceneUpdate(scene, changed).catch((error) => notify(error.message)));
  });
}
