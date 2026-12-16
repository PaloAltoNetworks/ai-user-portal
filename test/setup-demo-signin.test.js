// Setup's Sign-in step with a demo provider at an address: one request starts it (in the background), and once it
// runs, the next signs people in to the user portal with it. Directory sync and the setup's directory stay as they
// are. Without a demo provider at an address, the step offers nothing and the route refuses. Tests run in order.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { startFakeKeycloak } from '../dev/fake-keycloak.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig } from '../src/console/config.js';
import { DEMO_REALM, DEMO_CLIENT } from '../src/console/demo-idp.js';

const TOKEN = 'test-setup-demo-token-0123456789abcdef0123456789';
const KC_PASSWORD = 'test-keycloak-admin-password';
const PORTAL = 'https://tools.example.com/portal';
const docker = async () => { throw Object.assign(new Error('Docker is not installed'), { code: 'NO_DOCKER' }); };
let mock, kc, dir;
const servers = [];

before(async () => {
  mock = await startMockMgmtPlane();
  kc = await startFakeKeycloak({ path: '/idp', adminUser: 'kcadmin', adminPassword: KC_PASSWORD });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-setup-demo-'));
});
after(async () => {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
  await kc.close();
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function open(name, keycloak) {
  const configPath = path.join(dir, `${name}.json`);
  saveConfig(configPath, { ...emptyConfig(), endpoints: {
    authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL } });
  const s = createAdminConsole({ configPath, token: TOKEN, reuseLaunchCode: true, demo: { docker, keycloak, readySeconds: 1 } });
  servers.push(s);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${s.address().port}`;
  const session = (await (await fetch(`${b}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: b }, body: JSON.stringify({ code: TOKEN }) })).json()).session;
  const call = async (method, p, body) => {
    const r = await fetch(b + p, { method, headers: { authorization: `Bearer ${session}`, ...(body !== undefined && { 'content-type': 'application/json', origin: b }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { cfg: () => loadConfig(configPath), get: p => call('GET', p), post: (p, body = {}) => call('POST', p, body) };
}
const ok = r => assert.equal(r.status, 200, JSON.stringify(r.body));

test('with a demo provider at an address, Sign-in starts it and then signs people in with it, leaving the directory alone', async () => {
  const c = await open('at-url', { url: kc.url, adminUser: 'kcadmin', adminPassword: KC_PASSWORD });
  assert.equal((await c.get('/api/setup')).body.demoAtUrl, kc.url);
  // It needs the service account first, as Demo does.
  assert.equal((await c.post('/api/setup/sso/demo', { publicUrl: PORTAL })).status, 400);
  ok(await c.post('/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID }));
  ok(await c.post('/api/setup/gateway', { url: `${mock.url}/v1`, portalName: 'AI User Portal', skipCheck: true }));
  const before = c.cfg();
  // An address the portal cannot have is refused before anything starts.
  assert.match((await c.post('/api/setup/sso/demo', { publicUrl: 'https://tools.example.com/a?b' })).body.error, /\? or #/);

  let r = await c.post('/api/setup/sso/demo', { publicUrl: PORTAL });
  ok(r);
  assert.equal(r.body.signIn, false, 'starting comes first');
  for (let i = 0; i < 100 && r.body.phase; i++) { await new Promise(x => setTimeout(x, 50)); r = await c.get('/api/setup/sso/demo'); }
  assert.deepEqual([r.body.phase, r.body.error, r.body.running], [null, null, true]);
  r = await c.post('/api/setup/sso/demo', { publicUrl: PORTAL });
  ok(r);
  assert.equal(r.body.signIn, true);

  const after = c.cfg();
  assert.ok(after.steps.sso);
  assert.deepEqual([after.sso.issuer, after.sso.clientId, after.portal.publicUrl], [`${kc.url}/realms/${DEMO_REALM}`, DEMO_CLIENT, PORTAL]);
  assert.ok(kc.state.realms[DEMO_REALM].clients[0].redirectUris.includes(`${PORTAL}/auth/callback`));
  assert.deepEqual([after.directory, after.onboard], [before.directory, before.onboard], 'directory sync stays as it was');
  const setup = (await c.get('/api/setup')).body;
  assert.deepEqual([setup.steps.sso, setup.values.sso.demo], [true, true]);
  // Asking again changes nothing.
  ok(await c.post('/api/setup/sso/demo', {}));
  assert.equal(c.cfg().portal.publicUrl, PORTAL, 'an empty address keeps the saved one');
  // A new address: the demo client allows it too.
  ok(await c.post('/api/setup/sso/demo', { publicUrl: 'https://tools.example.com/other' }));
  assert.ok(kc.state.realms[DEMO_REALM].clients[0].redirectUris.includes('https://tools.example.com/other/auth/callback'));
  // So does a new address saved with the sign-in form, which keeps the demo provider's settings.
  ok(await c.post('/api/setup/sso', { publicUrl: 'https://tools.example.com/third', issuer: `${kc.url}/realms/${DEMO_REALM}`, clientId: DEMO_CLIENT, clientSecret: '' }));
  assert.ok(kc.state.realms[DEMO_REALM].clients[0].redirectUris.includes('https://tools.example.com/third/auth/callback'));
  assert.equal((await c.get('/api/setup')).body.values.sso.demo, true);
});

test('without a demo provider at an address, Sign-in offers none and the route refuses', async () => {
  const c = await open('docker', null);
  assert.equal((await c.get('/api/setup')).body.demoAtUrl, null);
  const r = await c.post('/api/setup/sso/demo', { publicUrl: PORTAL });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /no demo provider at an address/);
  assert.equal((await c.get('/api/setup/sso/demo')).status, 400);
});
