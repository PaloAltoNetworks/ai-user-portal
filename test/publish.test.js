// Publish: the hosted console writes the user portal's settings Secret, a real portal in file mode picks them up
// (a stand-in kubelet copies the Secret into its mounted file), and the console checks it at its in-cluster address.
// Covers rejected settings keeping the old ones, rollback, concurrent publish, the issuer confirmation, and a grep
// for every secret across every answer, log line and audit line.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { startFakeKube } from '../dev/fake-kube.js';
import { kubeClient, portalSink, unb64 } from '../src/cluster/kube.js';
import { createConfigRuntime } from '../src/portal/portal-runtime.js';
import { createAdminConsole } from '../src/console/admin.js';
import { emptyConfig, saveConfig, loadConfig } from '../src/console/config.js';
import { newDeliveryKey } from '../src/shared/seal.js';

const PROXY = 'test-proxy-secret-0123456789abcdef0123456789';
const ORIGIN = 'https://tools.example.com';
const SCM_SECRET = `scm-${crypto.randomBytes(16).toString('hex')}`;
const IDP_SECRET = `idp-${crypto.randomBytes(16).toString('hex')}`;
const SESSION = crypto.randomBytes(48).toString('base64url');
const DELIVERY = newDeliveryKey();
const SECRETS = [SCM_SECRET, IDP_SECRET, SESSION, DELIVERY, PROXY];

let mock, idp, idp2, kube, dir, portal, portalUrl, kubelet, file;
const consoles = [], captured = [];
const orig = { log: console.log, error: console.error, warn: console.warn };

before(async () => {
  for (const k of Object.keys(orig)) console[k] = (...a) => captured.push(a.map(x => (x instanceof Error ? x.stack : typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  mock = await startMockMgmtPlane({ clientSecret: SCM_SECRET });
  idp = await startStubIdp({ clientSecret: IDP_SECRET });
  idp2 = await startStubIdp({ clientSecret: IDP_SECRET, path: '/realms/other' });
  kube = await startFakeKube({ secrets: { 'aiup-console-state': {}, 'aiup-portal-config': {} } });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-publish-'));
  file = path.join(dir, 'mount', 'config.json');
  fs.mkdirSync(path.dirname(file));
  fs.mkdirSync(path.join(dir, 'state'), { mode: 0o700 });
  // The portal, as the install runs it: file mode, reading the mounted Secret.
  // Show key keeps its record in a folder (the install uses REVEAL_STORE=kubernetes).
  portal = createConfigRuntime({ file, allowHttp: true, processEnv: { STATE_DIR: path.join(dir, 'state') }, pollMs: 25, log: l => captured.push(l) });
  await new Promise(r => portal.listen(0, '127.0.0.1', r));
  portalUrl = `http://127.0.0.1:${portal.address().port}`;
  portal.warm();
  // The kubelet: copies the Secret's config.json into the mounted file when it changes, by rename (as a symlink swap).
  let last = null;
  kubelet = setInterval(() => {
    if (kubelet.paused) return;
    const v = kube.secret('aiup-portal-config').data?.['config.json'];
    if (v && v !== last) { last = v; fs.writeFileSync(`${file}.tmp`, unb64(v)); fs.renameSync(`${file}.tmp`, file); }
  }, 20);
});
after(async () => {
  clearInterval(kubelet);
  for (const c of consoles) c.close();
  portal.close();
  await Promise.all([mock.close(), idp.close(), idp2.close(), kube.close()]);
  fs.rmSync(dir, { recursive: true, force: true });
  Object.assign(console, orig);
});

const configPath = () => path.join(dir, 'console', 'config.json');
function setup(over = c => c) {
  const c = emptyConfig();
  c.endpoints = { authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL };
  Object.assign(c.scm, { clientId: mock.env.SCM_CLIENT_ID, clientSecret: SCM_SECRET, tsgId: mock.env.SCM_TSG_ID });
  c.gateway.url = 'https://gateway.example.com/v1';
  Object.assign(c.portal, { publicUrl: portalUrl.replace('127.0.0.1', 'localhost'), sessionSecret: SESSION, deliveryKey: DELIVERY });
  Object.assign(c.sso, { issuer: idp.issuer, clientId: idp.clientId, clientSecret: IDP_SECRET });
  c.steps = { scm: 'x', gateway: 'x', sso: 'x' };
  c.setupDone = true;
  fs.mkdirSync(path.dirname(configPath()), { recursive: true, mode: 0o700 });
  saveConfig(configPath(), over(c));
}
const sink = () => portalSink({ kube: kubeClient({ base: kube.base, namespace: 'aiup', token: () => 'sa' }), serviceUrl: portalUrl });
async function openConsole({ portalSinkOf = sink(), publishOpts = {} } = {}) {
  const server = createAdminConsole({ configPath: configPath(), portal: portalSinkOf, proxy: { secret: PROXY, origin: ORIGIN },
    publishOpts: { allowHttp: true, pollMs: 25, waitMs: 8000, agree: 2, ...publishOpts } });
  consoles.push(server);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${server.address().port}`;
  const headers = role => ({ 'x-aiup-proxy-secret': PROXY, 'x-aiup-role': role, 'x-aiup-user': `${role}@example.com` });
  const bodies = [];
  const keep = async r => { const text = await r.text(); bodies.push(text); return { status: r.status, body: JSON.parse(text) }; };
  return {
    bodies,
    get: (p, role = 'editor') => fetch(at + p, { headers: headers(role) }).then(keep),
    post: (p, body = {}, role = 'editor') => fetch(at + p, { method: 'POST', body: JSON.stringify(body), headers: { ...headers(role), 'content-type': 'application/json', origin: ORIGIN } }).then(keep),
    async settle() {
      for (let i = 0; i < 400; i++) { const r = await this.get('/api/publish'); if (!r.body.run || r.body.run.step === 'done') return r.body; await new Promise(x => setTimeout(x, 25)); }
      throw new Error('publish did not finish');
    },
  };
}
const health = async () => (await fetch(`${portalUrl}/healthz`)).json();
const allBodies = [];

test('publish writes the Secret, the portal picks it up, and the checks run against its in-cluster address', async () => {
  setup();
  const c = await openConsole();
  const me = (await c.get('/api/admin/me')).body;
  assert.deepEqual(me.managed, { secret: 'Secret aiup-portal-config (namespace aiup)' });
  assert.equal(me.portalUrl, null, 'no link to a portal that answers 503 until its first publish');
  assert.equal((await c.get('/api/publish')).body.pending, null);
  const r = await c.post('/api/publish');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.run.label, /^1-[0-9a-f]{8}$/);
  const done = await c.settle();
  assert.equal(done.run.ok, true, JSON.stringify(done.run));
  assert.deepEqual(done.run.checks.map(x => x.name), ['Portal is up', 'Sign-in is wired', 'Keys reach people']);
  assert.equal(done.live.label, done.run.label);
  assert.equal(done.lastGood.label, done.run.label);
  assert.equal(done.live.by, 'editor@example.com');
  assert.equal(done.pending, false);
  assert.equal((await c.get('/api/admin/me')).body.portalUrl, loadConfig(configPath()).portal.publicUrl);
  assert.equal((await health()).configRevision, done.run.label);
  const doc = JSON.parse(unb64(kube.secret('aiup-portal-config').data['config.json']));
  assert.equal(doc.revision, 1);
  assert.equal(doc.settings.SESSION_SECRET, SESSION, 'the settings go into the Secret, and only there');
  assert.ok(!('NODE_ENV' in doc.settings));
  // The managed deploy page lists names, never a value; viewers cannot publish.
  const files = (await c.get('/api/deploy?target=docker')).body;
  assert.equal(files.managed, true);
  assert.deepEqual(files.settings.find(v => v.name === 'SCM_CLIENT_SECRET'), { name: 'SCM_CLIENT_SECRET', secret: true, value: null });
  assert.equal((await c.post('/api/publish', {}, 'viewer')).status, 403);
  allBodies.push(...c.bodies);
});

test('a second publish while one runs is refused, and a publish from elsewhere in between is a conflict', async () => {
  const c = await openConsole();
  const [a, b] = await Promise.all([c.post('/api/publish'), c.post('/api/publish')]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.match([a, b].find(x => x.status === 409).body.error, /A publish is already running/);
  await c.settle();
  // Another console writes the Secret between this one's read and write.
  const s = sink();
  const racing = await openConsole({ portalSinkOf: { ...s, write: async (prev, doc) => { kube.touch('aiup-portal-config'); return s.write(prev, doc); } } });
  const r = await racing.post('/api/publish');
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'CONFLICT');
  assert.match(r.body.error, /Someone else published at the same time/);
  allBodies.push(...c.bodies, ...racing.bodies);
});

test('settings the portal refuses: it keeps the old ones, the console says so, and rollback puts the last good back', async () => {
  const good = (await health()).configRevision;
  // Passes the console's schema, but the portal refuses it (SESSION_HOURS above a week).
  setup(cfg => { cfg.sessions = { hours: 9999, idleMinutes: 60 }; cfg.publish = loadConfig(configPath()).publish; return cfg; });
  const c = await openConsole();
  await c.post('/api/publish');
  const done = await c.settle();
  assert.equal(done.run.ok, false);
  assert.match(done.run.error, /The portal refused revision \d+-[0-9a-f]{8} and keeps running/);
  const h = await health();
  assert.equal(h.configRevision, good, 'the portal still runs the last good settings');
  assert.equal(h.phase, 'config_rejected');
  assert.equal(done.canRollback, true);
  const rb = await c.post('/api/publish/rollback');
  assert.equal(rb.status, 200, JSON.stringify(rb.body));
  const after = await c.settle();
  assert.equal(after.run.kind, 'rollback');
  assert.equal(after.run.ok, true, JSON.stringify(after.run));
  const now = await health();
  assert.notEqual(now.phase, 'config_rejected');
  assert.equal(now.configRevision.split('-')[1], good.split('-')[1], 'the same settings as the last good revision');
  assert.ok(Number(now.configRevision.split('-')[0]) > Number(good.split('-')[0]), 'published again as a newer revision');
  allBodies.push(...c.bodies);
});

test('a new sign-in provider takes over sign-in, so publish waits for the editor to confirm it', async () => {
  setup(cfg => { cfg.sso.issuer = idp2.issuer; cfg.publish = loadConfig(configPath()).publish; return cfg; });
  const c = await openConsole();
  const r = await c.post('/api/publish');
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'CONFIRM_ISSUER');
  assert.deepEqual(r.body.confirm, { from: idp.issuer, to: idp2.issuer });
  assert.equal((await c.post('/api/publish', { confirmIssuer: 'https://someone-else.example.com' })).body.code, 'CONFIRM_ISSUER');
  const ok = await c.post('/api/publish', { confirmIssuer: idp2.issuer });
  assert.equal(ok.status, 200);
  assert.equal((await c.settle()).run.ok, true);
  allBodies.push(...c.bodies);
});

test('the page knows when the setup changed since the live revision', async () => {
  // The setup the last test published.
  setup(cfg => { cfg.sso.issuer = idp2.issuer; cfg.publish = loadConfig(configPath()).publish; return cfg; });
  const c = await openConsole();
  assert.equal((await c.get('/api/publish')).body.pending, false);
  const r = await c.post('/api/setup/gateway', { url: 'https://gateway.example.com/v1', portalName: 'Renamed', skipCheck: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await c.get('/api/publish')).body.pending, true);
  allBodies.push(...c.bodies);
});

test('a portal that never picks the Secret up: a clear message, not a hang', async () => {
  kubelet.paused = true;
  try {
    setup(cfg => { cfg.gateway.portalName = 'Paused'; cfg.sso.issuer = idp2.issuer; cfg.publish = loadConfig(configPath()).publish; return cfg; });
    const c = await openConsole({ publishOpts: { waitMs: 300 } });
    await c.post('/api/publish');
    const done = await c.settle();
    assert.equal(done.run.ok, false);
    assert.match(done.run.error, /still runs .* not .* Check that the portal mounts aiup-portal-config as a volume, not a subPath/);
    allBodies.push(...c.bodies);
  } finally { kubelet.paused = false; }
});

test('no secret appears in any console answer (editor or viewer), the portal\'s /healthz, a log line or the audit log', async () => {
  const c = await openConsole();
  for (const role of ['editor', 'viewer']) for (const p of ['/api/publish', '/api/deploy', '/api/deploy?target=kubernetes', '/api/admin/me', '/api/setup', '/api/publish/preview']) await c.get(p, role);
  allBodies.push(...c.bodies, JSON.stringify(await health()));
  const auditLog = fs.readFileSync(path.join(dir, 'console', 'audit.log'), 'utf8');
  assert.match(auditLog, /"audit":"portal.publish","t":"[^"]+","by":"editor@example.com","revision":"1-[0-9a-f]{8}"/);
  assert.match(auditLog, /"issuerChanged":true/);
  const everything = [...allBodies, ...captured, auditLog].join('\n');
  for (const s of SECRETS) assert.ok(!everything.includes(s), `a secret leaked (${s.slice(0, 4)}…)`);
  assert.ok(allBodies.length > 20);
});
