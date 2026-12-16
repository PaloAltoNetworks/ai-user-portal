// The user portal's address in a hosted console, where no portal runs next to the console: Demo's Use for sign-in
// asks for it instead of saving http://localhost:3000, a loopback address counts as none, and the demo client allows
// only the portal's own address. Publish says why it would refuse a setup, and which setup step fixes it. An install that
// declares the address (AIUP_PORTAL_PUBLIC_URL) makes it the address, and setup never asks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { startFakeKeycloak } from '../dev/fake-keycloak.js';
import { startFakeKube } from '../dev/fake-kube.js';
import { kubeClient, portalSink } from '../src/cluster/kube.js';
import { createAdminConsole } from '../src/console/admin.js';
import { emptyConfig, saveConfig, loadConfig, installPortalAddress } from '../src/console/config.js';
import { DEMO_REALM } from '../src/console/demo-idp.js';

const PROXY = 'test-proxy-secret-0123456789abcdef0123456789';
const ORIGIN = 'https://tools.example.com';
const PORTAL = 'https://tools.example.com/portal';
const KC_PASSWORD = 'test-keycloak-admin-password';
let mock, kc, kube, dir;
const servers = [];

before(async () => {
  mock = await startMockMgmtPlane({ clientSecret: 'test-scm-secret-0123456789abcdef' });
  kc = await startFakeKeycloak({ path: '/idp', adminUser: 'kcadmin', adminPassword: KC_PASSWORD });
  kube = await startFakeKube({ secrets: { 'aiup-console-state': {}, 'aiup-portal-config': {} } });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-hosted-address-'));
});
after(async () => {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
  await Promise.all([kc.close(), kube.close(), mock.close()]);
  fs.rmSync(dir, { recursive: true, force: true });
});

// A hosted console with setup done and no sign-in yet; over(c) changes the setup first.
async function hosted(name, over = c => c, { portalUrl = '' } = {}) {
  const configPath = path.join(dir, `${name}.json`);
  const c = emptyConfig();
  c.endpoints = { authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL };
  Object.assign(c.scm, { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
  c.gateway.url = 'https://gateway.example.com/v1';
  c.steps = { scm: 'x', gateway: 'x' };
  c.setupDone = true;
  saveConfig(configPath, over(c));
  const sink = portalSink({ kube: kubeClient({ base: kube.base, namespace: 'aiup', token: () => 'sa' }), serviceUrl: 'http://127.0.0.1:9' });
  const s = createAdminConsole({ configPath, portal: sink, proxy: { secret: PROXY, origin: ORIGIN }, portalUrl,
    demo: { docker: async () => { throw new Error('no Docker'); }, keycloak: { url: kc.url, adminUser: 'kcadmin', adminPassword: KC_PASSWORD }, readySeconds: 1 } });
  servers.push(s);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${s.address().port}`;
  const headers = { 'x-aiup-proxy-secret': PROXY, 'x-aiup-role': 'editor', 'x-aiup-user': 'editor@example.com' };
  const keep = async r => ({ status: r.status, body: await r.json() });
  return {
    cfg: () => loadConfig(configPath),
    get: p => fetch(at + p, { headers }).then(keep),
    post: (p, body = {}) => fetch(at + p, { method: 'POST', body: JSON.stringify(body), headers: { ...headers, 'content-type': 'application/json', origin: ORIGIN } }).then(keep),
  };
}
async function started(c) {
  let r = await c.post('/api/demo/start');
  for (let i = 0; i < 100 && r.body.phase; i++) { await new Promise(x => setTimeout(x, 50)); r = await c.get('/api/demo'); }
  assert.equal(r.body.running, true, JSON.stringify(r.body));
  return r.body;
}
const redirects = () => kc.state.realms[DEMO_REALM].clients[0].redirectUris;

test('Use for sign-in with no address saved asks for one, and never saves http://localhost:3000', async () => {
  const c = await hosted('no-address');
  const s = await started(c);
  assert.equal(s.publicUrl, null);
  assert.ok(!redirects().some(u => u.includes('localhost')), `no preview addresses behind a proxy: ${redirects()}`);
  let r = await c.post('/api/demo/sign-in', { use: true });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Enter the user portal address/);
  r = await c.post('/api/demo/sign-in', { use: true, publicUrl: 'http://localhost:3000' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /No user portal runs next to this console/);
  assert.equal(c.cfg().portal.publicUrl, '', 'nothing saved');
  assert.equal(c.cfg().steps.sso, undefined);
  r = await c.post('/api/demo/sign-in', { use: true, publicUrl: `${PORTAL}/` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.signIn, r.body.publicUrl, c.cfg().portal.publicUrl], [true, PORTAL, PORTAL]);
  assert.deepEqual(redirects(), [`${PORTAL}/auth/callback`]);
});

test('a loopback address saved earlier counts as none, and Publish says where to set the address', async () => {
  const c = await hosted('loopback', cfg => { cfg.portal.publicUrl = 'http://localhost:3000'; return cfg; });
  assert.equal((await started(c)).publicUrl, null);
  assert.match((await c.post('/api/demo/sign-in', { use: true })).body.error, /Enter the user portal address/);
  assert.equal(c.cfg().portal.publicUrl, 'http://localhost:3000', 'left as it was until the admin gives one');
  // Publish refuses it before anything is written, and the page sees that at once, with the step that fixes it.
  const view = (await c.get('/api/publish')).body;
  assert.equal(view.refused.code, 'PORTAL_ADDRESS', JSON.stringify(view.refused));
});

test('an address the portal refuses: Publish names it and links to Sign-in, before and on Publish', async () => {
  const c = await hosted('http-address', cfg => {
    cfg.portal.publicUrl = 'http://portal.example.com';
    Object.assign(cfg.sso, { issuer: 'https://login.example.com', clientId: 'portal', clientSecret: 'test-client-secret' });
    cfg.steps.sso = 'x';
    return cfg;
  });
  const view = (await c.get('/api/publish')).body;
  assert.equal(view.refused.code, 'PORTAL_ADDRESS');
  assert.match(view.refused.error, /PUBLIC_URL must start with https:\/\/\. Set the user portal address in Setup, on the Sign-in step\./);
  const r = await c.post('/api/publish');
  assert.equal(r.status, 400);
  assert.deepEqual([r.body.code, r.body.error], ['PORTAL_ADDRESS', view.refused.error]);
  assert.equal(kube.secret('aiup-portal-config').data?.['config.json'], undefined, 'nothing written');
});

test('the install\'s address: saved at startup in place of another, shown as fixed, and used for every sign-in', async () => {
  const c = await hosted('install-address', cfg => { cfg.portal.publicUrl = 'https://old.example.com'; return cfg; }, { portalUrl: `${PORTAL}/` });
  assert.equal(c.cfg().portal.publicUrl, PORTAL, 'saved at startup');
  const setup = (await c.get('/api/setup')).body;
  assert.deepEqual(setup.values.portal, { publicUrl: PORTAL, fixed: true });
  const s = await started(c);
  assert.equal(s.publicUrl, PORTAL, 'Demo does not ask');
  assert.deepEqual(redirects(), [`${PORTAL}/auth/callback`]);
  // An address in the request gives way to the install's.
  let r = await c.post('/api/demo/sign-in', { use: true, publicUrl: 'https://elsewhere.example.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.signIn, c.cfg().portal.publicUrl], [true, PORTAL]);
  r = await c.post('/api/setup/sso/demo', { publicUrl: 'https://elsewhere.example.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(c.cfg().portal.publicUrl, PORTAL);
  assert.deepEqual(redirects(), [`${PORTAL}/auth/callback`]);
});

test('without the install\'s address, setup asks as before', async () => {
  const c = await hosted('install-empty', cfg => cfg, { portalUrl: '  ' });
  assert.deepEqual((await c.get('/api/setup')).body.values.portal, { publicUrl: '', fixed: false });
});

test('an install address the portal would refuse stops the console', async () => {
  assert.equal(installPortalAddress(''), '');
  assert.equal(installPortalAddress(`${PORTAL}/`, { proxy: true }), PORTAL);
  assert.throws(() => installPortalAddress('http://portal.example.com', { proxy: true }), /AIUP_PORTAL_PUBLIC_URL must start with https:\/\//);
  assert.throws(() => installPortalAddress(`${PORTAL}?x=1`, { proxy: true }), /AIUP_PORTAL_PUBLIC_URL cannot have a \? or # part/);
  assert.throws(() => installPortalAddress('http://localhost:3000', { proxy: true }), /no user portal runs next to a console behind a proxy/);
  assert.equal(installPortalAddress('http://localhost:3000'), 'http://localhost:3000', 'a console on this computer may use its preview');
  assert.throws(() => createAdminConsole({ configPath: path.join(dir, 'bad.json'), proxy: { secret: PROXY, origin: ORIGIN }, portalUrl: 'portal.example.com' }), /AIUP_PORTAL_PUBLIC_URL is not a URL/);
  // The binary refuses before it does anything else, and says which setting.
  const p = Bun.spawn(['bun', 'src/main.js', 'admin', '--hosted', '--public-origin', ORIGIN], { stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, AIUP_NO_OPEN: '1', AIUP_PROXY_SECRET: PROXY, AIUP_STATE_KEY: 'x'.repeat(44), AIUP_PORTAL_PUBLIC_URL: 'http://portal.example.com' } });
  assert.equal(await p.exited, 2);
  assert.match(await new Response(p.stderr).text(), /AIUP_PORTAL_PUBLIC_URL must start with https:\/\//);
});
