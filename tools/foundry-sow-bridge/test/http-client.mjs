// Called by the Python HTTP integration test against a real temporary SOW bridge.
import assert from 'node:assert/strict';
import { FoundrySowBridge } from '../scripts/bridge.mjs';

const url = process.env.SOW_TEST_FOUNDRY_URL;
const token = process.env.SOW_TEST_FOUNDRY_TOKEN;
const origin = 'http://localhost:30000';
const preflight = await fetch(url + '/foundry/events', { method: 'OPTIONS', headers: {
  Origin: origin, 'Access-Control-Request-Method': 'POST',
  'Access-Control-Request-Headers': 'authorization,content-type',
} });
assert.equal(preflight.status, 204);
assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), origin);
let attempts = 0;
const game = { user: { id: 'gm', isGM: true }, users: { activeGM: { id: 'gm' } },
  scenes: { active: { id: 'tavern' } }, settings: { get: (module, key) => ({ enabled: true, bridgeUrl: url, token })[key] } };
const bridge = new FoundrySowBridge({ game, makeId: () => 'foundry-http-event-1',
  now: () => '2026-12-02T08:00:00.123Z', delay: async () => {},
  fetchImpl: async (address, options) => {
    const response = await fetch(address, { ...options, headers: { ...options.headers, Origin: origin } });
    if (++attempts === 1) {
      assert.equal(response.status, 200);
      await response.json();
      throw new TypeError('Simulated response lost after SOW committed the event');
    }
    return response;
  } });
const result = await bridge.onSceneUpdate({ id: 'scene-market', name: 'Тестовый рынок' }, { active: true });
assert.equal(result.status, 'duplicate');
assert.equal(attempts, 2);
console.log(JSON.stringify({ ...result, attempts }));
