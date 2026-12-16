// The hosted console's setup across upgrades and rollbacks: every save stamps its format, a setup in an older format
// moves forward at startup with the old value kept in state.prev, and a console that finds a setup it cannot read
// refuses to start without writing anything. Opening the setup never touches the portal's Secret.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startFakeKube } from '../dev/fake-kube.js';
import { b64, kubeClient, unb64 } from '../src/cluster/kube.js';
import { openKubeState, openState, sealState, stateKey, PREV_KEY, STATE_FORMAT, READABLE_FROM } from '../src/console/console-state.js';
import { emptyConfig } from '../src/console/config.js';

const KEY = crypto.randomBytes(32).toString('base64');
const WHERE = 'aiup/aiup-console-state';
const kubes = [];
after(async () => { for (const k of kubes) await k.close(); });
const quiet = () => {};

// A fake cluster whose state Secret holds doc, sealed as a console would have saved it.
async function clusterWith(doc) {
  const data = doc ? { state: b64(sealState(JSON.stringify(doc), stateKey(KEY), WHERE)) } : {};
  const k = await startFakeKube({ secrets: { 'aiup-console-state': data, 'aiup-portal-config': {} } });
  kubes.push(k);
  return { k, client: kubeClient({ base: k.base, namespace: 'aiup', token: () => 't' }) };
}
const stored = k => JSON.parse(openState(unb64(k.secret('aiup-console-state').data.state), stateKey(KEY), WHERE));
const writes = k => k.calls.filter(c => c.method !== 'GET' && !c.dryRun);
const setup = (name = 'Before') => { const c = emptyConfig(); c.gateway.portalName = name; c.setupDone = true; return c; };

test('this release writes format 1, readable from format 1', () => {
  assert.equal(STATE_FORMAT, 1);
  assert.equal(READABLE_FROM, 1, 'raising it makes the release one-way: older consoles could not read what it saves');
});

test('a setup saved before formats existed opens as format 1, unchanged until a save stamps it', async () => {
  const { k, client } = await clusterWith(setup());
  const store = await openKubeState({ kube: client, key: KEY, log: quiet });
  assert.equal(store.load().gateway.portalName, 'Before');
  assert.equal(store.load().stateFormat, undefined, 'the stamp is not part of the setup');
  assert.deepEqual(writes(k), [], 'opening writes nothing');
  store.save({ ...store.load(), gateway: { ...store.load().gateway, portalName: 'After' } });
  await store.flush();
  assert.deepEqual(stored(k).stateFormat, { version: 1, readableFrom: 1 });
  assert.equal(stored(k).gateway.portalName, 'After');
  assert.equal(k.secret('aiup-console-state').data[PREV_KEY], undefined, 'a save is not a migration');
});

test('a setup from a newer release that this one can still read opens, and keeps what it does not know', async () => {
  const { k, client } = await clusterWith({ ...setup(), fromLater: { kept: true }, stateFormat: { version: 2, readableFrom: 1 } });
  const store = await openKubeState({ kube: client, key: KEY, log: quiet });
  assert.deepEqual(writes(k), []);
  store.save({ ...store.load(), gateway: { ...store.load().gateway, portalName: 'Rolled back' } });
  await store.flush();
  // It stamps its own format, so the newer release moves it forward again on its next start.
  assert.deepEqual(stored(k).stateFormat, { version: 1, readableFrom: 1 });
  assert.deepEqual(stored(k).fromLater, { kept: true });
});

test('a setup this release cannot read stops it at startup, and nothing is written', async () => {
  const { k, client } = await clusterWith({ ...setup(), stateFormat: { version: 3, readableFrom: 2 } });
  const before = k.secret('aiup-console-state');
  await assert.rejects(openKubeState({ kube: client, key: KEY, log: quiet }),
    /saved by a newer release, in format 3, which this release \(format 1\) cannot read\. Nothing was changed\. Run the newer release again; or, .*copy the Secret's state\.prev entry over its state entry/);
  assert.deepEqual(writes(k), []);
  assert.deepEqual(k.secret('aiup-console-state'), before);
});

test('an older format moves forward at startup, keeping the value it replaces in state.prev', async () => {
  const { k, client } = await clusterWith(setup());
  const old = k.secret('aiup-console-state').data.state;
  const logs = [];
  const migrations = { 2: c => ({ ...c, gateway: { ...c.gateway, portalName: `${c.gateway.portalName}, moved` } }) };
  const store = await openKubeState({ kube: client, key: KEY, log: l => logs.push(l), format: 2, readableFrom: 1, migrations });
  assert.equal(store.load().gateway.portalName, 'Before, moved');
  const s = k.secret('aiup-console-state');
  assert.equal(s.data[PREV_KEY], old, 'the sealed value from before, byte for byte');
  assert.deepEqual(stored(k).stateFormat, { version: 2, readableFrom: 1 });
  assert.match(logs.join('\n'), /Moved the setup in Secret aiup-console-state from format 1 to 2\. The previous one is kept in its state\.prev entry\./);
  assert.deepEqual(writes(k).map(c => c.path), ['/api/v1/namespaces/aiup/secrets/aiup-console-state'], 'one write, to the console\'s own Secret');
  assert.ok(!k.calls.some(c => c.path.endsWith('/aiup-portal-config')), 'opening the setup never touches the portal\'s Secret');

  // Rolled back to a format 1 release: it reads the forward-moved setup.
  const back = await openKubeState({ kube: client, key: KEY, log: quiet });
  assert.equal(back.load().gateway.portalName, 'Before, moved');
  // And state.prev restores the setup exactly as the older release had it.
  k.touch('aiup-console-state', { state: s.data[PREV_KEY] });
  assert.equal((await openKubeState({ kube: client, key: KEY, log: quiet })).load().gateway.portalName, 'Before');
});

test('a migration that fails stops startup, and nothing is written', async () => {
  const { k, client } = await clusterWith(setup());
  await assert.rejects(openKubeState({ kube: client, key: KEY, log: quiet, format: 2, migrations: { 2: () => { throw new Error('no gateway'); } } }),
    /could not be moved from format 1 to 2: no gateway\. Nothing was changed\./);
  assert.deepEqual(writes(k), []);
});

test('an empty Secret is a new setup in this release\'s format, with nothing to migrate', async () => {
  const { k, client } = await clusterWith(null);
  const store = await openKubeState({ kube: client, key: KEY, log: quiet, format: 2, migrations: { 2: () => { throw new Error('not run'); } } });
  assert.equal(store.load().setupDone, emptyConfig().setupDone);
  assert.deepEqual(writes(k), []);
});
