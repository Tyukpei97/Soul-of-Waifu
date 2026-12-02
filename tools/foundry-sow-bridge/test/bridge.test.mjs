import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { FoundrySowBridge, MODULE_ID, registerFoundryModule } from '../scripts/bridge.mjs';

function fixture() {
  const settings = { enabled: true, bridgeUrl: 'http://127.0.0.1:12345', token: 'local-test-token-for-sow' };
  const game = { user: { id: 'gm-1', isGM: true }, users: { activeGM: { id: 'gm-1' } },
    scenes: { active: { id: 'tavern' } }, settings: {
      get: (module, key) => { assert.equal(module, MODULE_ID); return settings[key]; },
    } };
  const calls = [];
  let ids = 0;
  const dependencies = { game, makeId: () => `event-${++ids}`,
    now: () => '2026-12-02T01:02:03.004Z', delay: async () => {},
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      return { ok: true, status: 200, json: async () => ({ status: 'published' }) };
    } };
  return { game, settings, calls, dependencies, bridge: new FoundrySowBridge(dependencies) };
}

const market = { id: 'market', name: 'Тестовый рынок' };

test('v14 manifest loads the module entry point', async () => {
  const manifest = JSON.parse(await readFile(new URL('../module.json', import.meta.url)));
  assert.equal(manifest.id, MODULE_ID);
  assert.equal(manifest.compatibility.minimum, '14');
  assert.equal(manifest.compatibility.maximum, '14');
  for (const path of manifest.esmodules) assert.ok((await readFile(new URL('../' + path, import.meta.url))).length);
});

test('only activating a different scene sends its snapshot with token and occurrence time', async () => {
  const { bridge, calls } = fixture();
  await bridge.onSceneUpdate(market, { name: 'Rename only' });
  await bridge.onSceneUpdate({ id: 'tavern' }, { active: true });
  assert.equal(calls.length, 0);
  await bridge.onSceneUpdate(market, { active: true });
  await bridge.onSceneUpdate(market, { active: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:12345/foundry/events');
  assert.equal(calls[0].headers.Authorization, 'Bearer local-test-token-for-sow');
  assert.equal(calls[0].credentials, 'omit');
  assert.equal(calls[0].redirect, 'error');
  assert.deepEqual(JSON.parse(calls[0].body), { event_id: 'event-1', type: 'scene.changed',
    occurred_at: '2026-12-02T01:02:03.004Z', scene_id: market.id, scene_name: market.name });
});

test('players, secondary GMs and disabled clients do not send events', async () => {
  for (const change of [(f) => { f.game.user.isGM = false; },
    (f) => { f.game.users.activeGM.id = 'other-gm'; }, (f) => { f.settings.enabled = false; }]) {
    const f = fixture();
    change(f);
    await f.bridge.onSceneUpdate(market, { active: true });
    assert.equal(f.calls.length, 0);
  }
});

test('rapid scene changes remain ordered and retries preserve event_id, time and scene name', async () => {
  const f = fixture();
  const posts = [];
  const bridge = new FoundrySowBridge({ ...f.dependencies, fetchImpl: async (url, options) => {
    posts.push(JSON.parse(options.body));
    if (posts.length === 1) throw new TypeError('Simulated lost response');
    if (posts.length === 2) return { ok: false, status: 503 };
    return { ok: true, status: 200, json: async () => ({ status: 'published' }) };
  } });
  const first = bridge.onSceneUpdate({ ...market }, { active: true });
  const second = bridge.onSceneUpdate({ id: 'forest', name: 'Forest' }, { active: true });
  await Promise.all([first, second]);
  assert.equal(posts.length, 4);
  assert.deepEqual(posts[0], posts[1]);
  assert.deepEqual(posts[1], posts[2]);
  assert.equal(posts[3].scene_id, 'forest');
  assert.notEqual(posts[2].event_id, posts[3].event_id);
});

test('auth rejection is not retried and a later activation can still be delivered', async () => {
  const f = fixture();
  let attempts = 0;
  const bridge = new FoundrySowBridge({ ...f.dependencies, fetchImpl: async () => {
    attempts++;
    return attempts === 1 ? { ok: false, status: 401 }
      : { ok: true, json: async () => ({ status: 'published' }) };
  } });
  await assert.rejects(bridge.onSceneUpdate(market, { active: true }), /HTTP 401/);
  assert.equal(attempts, 1);
  await bridge.onSceneUpdate({ id: 'forest', name: 'Forest' }, { active: true });
  assert.equal(attempts, 2);
});

test('network failure is bounded to three attempts and never exposes token in the error', async () => {
  const f = fixture();
  let attempts = 0;
  const bridge = new FoundrySowBridge({ ...f.dependencies, fetchImpl: async () => {
    attempts++;
    throw new Error(f.settings.token);
  } });
  await assert.rejects(bridge.onSceneUpdate(market, { active: true }), (error) => !error.message.includes(f.settings.token));
  assert.equal(attempts, 3);
});

test('connection settings never send the token to a non-loopback or unexpected URL', async () => {
  for (const url of ['https://example.com', 'http://127.0.0.1:12345/other',
    'http://user:password@127.0.0.1:12345', 'http://127.0.0.1:12345/?token=x']) {
    const f = fixture();
    f.settings.bridgeUrl = url;
    await assert.rejects(f.bridge.onSceneUpdate(market, { active: true }), /Configure/);
    assert.equal(f.calls.length, 0);
  }
});

test('module registers GM client settings at setup and handles hook delivery errors', async () => {
  const f = fixture();
  const once = new Map(), on = new Map(), registered = new Map(), notices = [];
  const hooks = { once: (name, handler) => once.set(name, handler), on: (name, handler) => on.set(name, handler) };
  f.game.settings.register = (module, key, setting) => registered.set(key, setting);
  const gm = f.game.user;
  f.game.user = undefined; // Real Foundry v14 has no User document at init.
  registerFoundryModule({ hooks, ...f.dependencies, notify: (message) => notices.push(message) });
  f.game.user = gm;
  once.get('setup')();
  assert.equal(registered.size, 3);
  assert.ok([...registered.values()].every((setting) => setting.scope === 'client' && setting.config));
  assert.equal(registered.get('enabled').default, false);
  once.get('ready')();
  await on.get('updateScene')(market, { active: true });
  assert.equal(f.calls.length, 1);
  f.settings.token = '';
  await on.get('updateScene')({ id: 'forest', name: 'Forest' }, { active: true });
  assert.equal(notices.length, 1);
});

test('ordinary settings submit persists bridge client values before another module reloads', async () => {
  const f = fixture();
  const callbacks = new Map();
  const hooks = { once: () => {}, on: (name, handler) => callbacks.set(name, handler) };
  registerFoundryModule({ hooks, ...f.dependencies, notify: () => {} });
  const stored = new Map(), order = [];
  const reload = new Error('Simulated reload from another module onChange');
  f.game.settings.set = async (namespace, key, value) => {
    order.push(namespace + '.' + key);
    if (namespace === 'ru-ru') throw reload;
    stored.set(key, value);
  };
  const app = { options: { form: { handler: async function(event, form, formData) {
    assert.equal(this, app);
    for (const [name, value] of Object.entries(formData.object)) {
      const [namespace, key] = name.split('.');
      await f.game.settings.set(namespace, key, value);
    }
  } } } };
  callbacks.get('renderSettingsConfig')(app);
  const handler = app.options.form.handler;
  callbacks.get('renderSettingsConfig')(app);
  assert.equal(app.options.form.handler, handler); // Partial renders do not wrap twice.
  const formData = { object: { 'ru-ru.translateCPR': true,
    [MODULE_ID + '.enabled']: true, [MODULE_ID + '.bridgeUrl']: f.settings.bridgeUrl,
    [MODULE_ID + '.token']: f.settings.token } };
  await assert.rejects(handler.call(app, {}, {}, formData), (error) => error === reload);
  assert.deepEqual(order, [MODULE_ID + '.enabled', MODULE_ID + '.bridgeUrl', MODULE_ID + '.token', 'ru-ru.translateCPR']);
  assert.equal(stored.get('enabled'), true);
  assert.equal(stored.get('bridgeUrl'), f.settings.bridgeUrl);
  assert.ok(stored.get('token') === f.settings.token, 'Token is preserved without displaying its value');
  assert.equal(formData.object['ru-ru.translateCPR'], true);
});

test('settings integration preserves native handling of other fields and does not modify player forms', async () => {
  const f = fixture(), callbacks = new Map();
  registerFoundryModule({ hooks: { once: () => {}, on: (n, h) => callbacks.set(n, h) },
    ...f.dependencies, notify: () => {} });
  const formData = { object: { 'other.first': false, 'other.second': 'value' } };
  const native = function(event, form, data) { return data; };
  const gmApp = { options: { form: { handler: native } } };
  callbacks.get('renderSettingsConfig')(gmApp);
  assert.equal(gmApp.options.form.handler({}, {}, formData), formData);
  assert.deepEqual(Object.keys(formData.object), ['other.first', 'other.second']);
  f.game.user.isGM = false;
  const playerApp = { options: { form: { handler: native } } };
  callbacks.get('renderSettingsConfig')(playerApp);
  assert.equal(playerApp.options.form.handler, native);
});

test('entry point waits for init before accessing game and registering the module', async () => {
  const previousHooks = globalThis.Hooks, previousGame = globalThis.game;
  try {
    const once = new Map(), on = new Map();
    globalThis.Hooks = { once: (name, handler) => once.set(name, handler), on: (name, handler) => on.set(name, handler) };
    delete globalThis.game;
    await import('../scripts/module.mjs?init-regression');
    assert.deepEqual([...once.keys()], ['init']);
    globalThis.game = fixture().game;
    once.get('init')();
    assert.ok(once.has('setup'));
    assert.ok(once.has('ready'));
    assert.ok(on.has('renderSettingsConfig'));
  } finally {
    globalThis.Hooks = previousHooks;
    globalThis.game = previousGame;
  }
});

test('default transport calls browser fetch with the global receiver', async () => {
  const originalFetch = globalThis.fetch;
  const f = fixture();
  let requests = 0;
  try {
    globalThis.fetch = function() {
      if (this !== globalThis) throw new TypeError('Illegal invocation');
      requests++;
      return Promise.resolve({ ok: true, json: async () => ({ status: 'published' }) });
    };
    const bridge = new FoundrySowBridge({ game: f.game, makeId: f.dependencies.makeId,
      now: f.dependencies.now, delay: f.dependencies.delay });
    const result = await bridge.onSceneUpdate(market, { active: true });
    assert.equal(result.status, 'published');
    assert.equal(requests, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
