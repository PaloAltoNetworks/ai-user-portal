// The hosted console says when a newer release is out, and does nothing else about it: one plain GET to GitHub's
// public API at startup and once a day, the release's upgrade note read only from this repository's downloads, nothing
// shown and at most a log line a day when that fails, and no request at all with AIUP_UPDATE_CHECK=off.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { emptyConfig, saveConfig } from '../src/console/config.js';
import { createUpdateCheck, isNewer, updateCheckSetting, LATEST_RELEASE, UPGRADE_NOTE } from '../src/console/update-check.js';

const DL = 'https://github.com/PaloAltoNetworks/ai-user-portal/releases/download';
// A stand-in fetch: answers by URL, and records every request.
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), headers: opts.headers || {} });
    const r = routes[String(url)];
    if (r instanceof Error) throw r;
    if (!r) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(r.body ?? r), { status: r.status ?? 200 });
  };
  fn.calls = calls;
  return fn;
}
const release = (tag, note) => ({
  tag_name: tag,
  assets: [{ name: 'ai-user-portal-hosted.yaml', browser_download_url: `${DL}/${tag}/ai-user-portal-hosted.yaml` },
    ...(note !== undefined ? [{ name: UPGRADE_NOTE, browser_download_url: `${DL}/${tag}/${UPGRADE_NOTE}` }] : [])],
});

test('versions compare by number, and a pre-release or a stray tag is never newer', () => {
  assert.ok(isNewer('v1.34.0', '1.33.0'));
  assert.ok(isNewer('1.10.0', '1.9.9'));
  assert.ok(!isNewer('v1.33.0', '1.33.0'));
  assert.ok(!isNewer('v1.32.9', '1.33.0'));
  for (const odd of ['v2.0.0-rc.1', 'latest', '', null]) assert.ok(!isNewer(odd, '1.33.0'), String(odd));
});

test('AIUP_UPDATE_CHECK: empty or on checks, off does not, and anything else is refused', () => {
  for (const on of [undefined, '', 'on', ' ON ']) assert.equal(updateCheckSetting(on), true, String(on));
  for (const off of ['off', 'OFF']) assert.equal(updateCheckSetting(off), false);
  assert.throws(() => updateCheckSetting('false'), /AIUP_UPDATE_CHECK must be off, on or empty/);
});

test('a newer release is noticed with one plain GET that says nothing about the install', async () => {
  const get = fakeFetch({ [LATEST_RELEASE]: release('v1.34.0', { version: 'v1.34.0', unattended: true }), [`${DL}/v1.34.0/${UPGRADE_NOTE}`]: { version: 'v1.34.0', unattended: true } });
  const u = createUpdateCheck({ current: '1.33.0', fetch: get, log: () => {} });
  assert.equal(u.notice(), null, 'nothing before the first check');
  await u.check();
  assert.deepEqual(u.notice(), { version: '1.34.0', manual: false });
  assert.equal(get.calls[0].url, 'https://api.github.com/repos/PaloAltoNetworks/ai-user-portal/releases/latest');
  for (const c of get.calls) {
    assert.deepEqual(Object.keys(c.headers).sort(), ['accept', 'user-agent']);
    assert.equal(c.headers['user-agent'], 'ai-user-portal', 'no version, host or install in the User-Agent');
    assert.ok(!/[?#]/.test(c.url), 'no query');
  }
});

test('a release whose note says it is not unattended is marked manual steps', async () => {
  const get = fakeFetch({ [LATEST_RELEASE]: release('v1.34.0', {}), [`${DL}/v1.34.0/${UPGRADE_NOTE}`]: { version: 'v1.34.0', unattended: false, manualSteps: ['Set X.'] } });
  const u = createUpdateCheck({ current: '1.33.0', fetch: get, log: () => {} });
  await u.check();
  assert.deepEqual(u.notice(), { version: '1.34.0', manual: true });
});

test('a note from anywhere but this release\'s downloads, or for another version, is not read or not believed', async () => {
  const elsewhere = { tag_name: 'v1.34.0', assets: [{ name: UPGRADE_NOTE, browser_download_url: 'https://evil.example.com/ai-user-portal-upgrade.json' }] };
  let get = fakeFetch({ [LATEST_RELEASE]: elsewhere });
  let u = createUpdateCheck({ current: '1.33.0', fetch: get, log: () => {} });
  await u.check();
  assert.deepEqual(get.calls.map(c => c.url), [LATEST_RELEASE]);
  assert.deepEqual(u.notice(), { version: '1.34.0', manual: false });
  get = fakeFetch({ [LATEST_RELEASE]: release('v1.34.0', {}), [`${DL}/v1.34.0/${UPGRADE_NOTE}`]: { version: 'v1.33.0', unattended: false } });
  u = createUpdateCheck({ current: '1.33.0', fetch: get, log: () => {} });
  await u.check();
  assert.equal(u.notice().manual, false);
});

test('the same or an older release shows nothing', async () => {
  for (const tag of ['v1.33.0', 'v1.32.1']) {
    const u = createUpdateCheck({ current: '1.33.0', fetch: fakeFetch({ [LATEST_RELEASE]: release(tag) }), log: () => {} });
    await u.check();
    assert.equal(u.notice(), null, tag);
  }
});

test('with the check off, no request is ever made', async () => {
  const get = fakeFetch({ [LATEST_RELEASE]: release('v9.0.0') });
  const u = createUpdateCheck({ current: '1.33.0', enabled: false, fetch: get, log: () => {} });
  u.start();
  await u.check();
  u.stop();
  assert.deepEqual(get.calls, []);
  assert.equal(u.notice(), null);
});

test('a failed check shows nothing, never throws, and logs at most one line a day', async () => {
  let t = 0;
  const logs = [];
  for (const answer of [new TypeError('fetch failed'), { status: 403, body: { message: 'API rate limit exceeded' } }, { status: 200, body: { tag_name: 'nightly' } }]) {
    const u = createUpdateCheck({ current: '1.33.0', fetch: fakeFetch({ [LATEST_RELEASE]: answer }), log: l => logs.push(l), now: () => t });
    await u.check();
    await u.check();
    assert.equal(u.notice(), null);
    t += 25 * 60 * 60 * 1000;
    await u.check();
  }
  assert.equal(logs.length, 6, logs.join('\n'));
  assert.match(logs[0], /Could not check for a newer release: fetch failed\. The console works the same without it\./);
  assert.match(logs[2], /api\.github\.com answered 403/);
});

test('a check that fails after one succeeded keeps showing what it knew', async () => {
  let fail = false;
  const get = async url => { if (fail) throw new TypeError('fetch failed'); return new Response(JSON.stringify(url === LATEST_RELEASE ? release('v1.34.0') : {})); };
  const u = createUpdateCheck({ current: '1.33.0', fetch: get, log: () => {} });
  await u.check();
  fail = true;
  await u.check();
  assert.deepEqual(u.notice(), { version: '1.34.0', manual: false });
});

/* ── In the console ── */
const SECRET = 'test-proxy-secret-0123456789abcdef0123456789';
const ORIGIN = 'https://tools.example.com';
let mock, dir;
const servers = [];
before(async () => {
  mock = await startMockMgmtPlane();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-update-'));
});
after(async () => {
  for (const s of servers) await new Promise(r => s.close(r));
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
async function consoleWith(updates) {
  const configPath = path.join(dir, `config-${servers.length}.json`);
  const c = emptyConfig();
  c.endpoints = { authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL };
  Object.assign(c.scm, { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
  c.gateway.url = 'https://gateway.example.com/v1';
  c.steps = { ...c.steps, scm: 'x', gateway: 'x' };
  c.setupDone = true;
  saveConfig(configPath, c);
  const server = createAdminConsole({ configPath, updates, proxy: { secret: SECRET, origin: ORIGIN } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const at = `http://127.0.0.1:${server.address().port}`;
  return role => fetch(`${at}/api/admin/me`, { headers: { 'x-aiup-proxy-secret': SECRET, 'x-aiup-role': role } }).then(r => r.json());
}

test('editors and viewers both see the notice; without the check there is none', async () => {
  const u = createUpdateCheck({ current: '1.33.0', fetch: fakeFetch({ [LATEST_RELEASE]: release('v1.34.0', {}), [`${DL}/v1.34.0/${UPGRADE_NOTE}`]: { version: 'v1.34.0', unattended: false } }), log: () => {} });
  await u.check();
  const me = await consoleWith(u);
  for (const role of ['editor', 'viewer']) assert.deepEqual((await me(role)).update, { version: '1.34.0', manual: true }, role);
  const plain = await consoleWith(null);
  assert.equal((await plain('editor')).update, null);
});

test('the console has no way to upgrade itself: no route, no button, nothing that writes a workload', () => {
  const src = ['src/console/admin.js', 'src/console/update-check.js', 'src/ui/admin.html', 'src/ui/console.jsx'].map(f => fs.readFileSync(path.join(import.meta.dir, '..', f), 'utf8')).join('\n');
  assert.ok(!/['"`](?:POST|PUT|PATCH) \/api\/[^'"`]*(?:upgrade|update-now|self-update)/i.test(src), 'an upgrade route');
  assert.ok(!/>\s*(?:Upgrade|Update now|Install update)\s*</.test(src), 'an upgrade button');
  assert.ok(!/apis\/apps\/v1|deployments|replicasets/i.test(fs.readFileSync(path.join(import.meta.dir, '..', 'src/cluster/kube.js'), 'utf8')), 'the console\'s Kubernetes client reaches only Secrets');
});
