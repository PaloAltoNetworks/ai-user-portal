// Getting started, over HTTP: a token asked for there comes back there, and one request goes through AI Gateway
// with a token or key the person gives, so the page can show the answer. Runs the user portal against the mock
// management plane, whose AI Gateway checks tokens as the real one does, and a stub sign-in provider.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { createApp } from '../src/portal/server.js';

const SECRET = 'test-secret-test-secret-test-secret';
let mock, idp;
const servers = [];

before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
  const { keys } = await (await fetch(`${idp.issuer}/keys`)).json();
  mock.state.auth.jwks = { keys: keys.filter(k => k.kty === 'RSA' && k.kid !== 'stub-weak') };
});
after(async () => {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
  await idp.close();
  await mock.close();
});

const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// The portal at its own address, and a browser for it: a cookie jar, and redirects followed by hand.
async function portal(extra = {}) {
  const port = await freePort(), at = `http://localhost:${port}`;
  const app = createApp({ ...mock.env, GATEWAY_URL: `${mock.url}/v1`, SESSION_SECRET: SECRET, PUBLIC_URL: at, PORT: String(port),
    OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: idp.clientId, OIDC_CLIENT_SECRET: idp.clientSecret, JWT_AUTH: 'on', ...extra });
  await new Promise(r => app.listen(port, r));
  servers.push(app);
  const jar = new Map();
  const go = async (url, opts = {}) => {
    const r = await fetch(new URL(url, at), { redirect: 'manual', ...opts, headers: { ...(String(new URL(url, at)).startsWith(at) && { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }), ...opts.headers } });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (v) jar.set(k, v); else jar.delete(k); }
    return r;
  };
  // Follows redirects until the portal answers with something other than a redirect to itself or the provider.
  const follow = async start => {
    let r = await go(start), hops = [];
    for (let i = 0; i < 8 && r.status === 302; i++) {
      const to = new URL(r.headers.get('location'), at);
      hops.push(to);
      if (to.origin === at && !to.pathname.startsWith('/auth/')) break;
      r = await go(to);
    }
    return { hops, landed: hops.at(-1) };
  };
  await follow('/auth/login');
  const from = { origin: at, 'sec-fetch-site': 'same-origin' };
  const pickUp = async () => (await go('/api/token', { method: 'POST', headers: from })).json();
  const send = (wsId, body, headers = from) => go(`/api/w/${wsId}/try`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    .then(async r => ({ status: r.status, headers: r.headers, body: await r.json() }));
  const json = async p => (await go(p)).json();
  return { at, app, go, follow, pickUp, send, json };
}
const where = u => u.pathname + u.search + u.hash;

test('a token asked for on Getting started comes back to Getting started, and Token still asks for its own page', async () => {
  const p = await portal();
  assert.equal(where((await p.follow('/auth/token?from=start')).landed), '/?token=ready#start');
  assert.equal((await p.pickUp()).token.split('.').length, 3);
  assert.equal(where((await p.follow('/auth/token?from=keys')).landed), '/?token=ready#keys');
  assert.equal(where((await p.follow('/auth/token')).landed), '/?token=ready#keys', 'as before, with no page named');
  assert.equal(where((await p.follow('/auth/token?from=//evil.example')).landed), '/?token=ready#keys', 'a page of the portal, or Token');
});

test('every outcome lands on the page that asked', async () => {
  const p = await portal();
  idp.state.scopeError = true;
  assert.equal(where((await p.follow('/auth/token?from=start')).landed), '/?token=scope#start');
  idp.state.scopeError = false;
  // A provider that wants a prompt is asked once more, and the retry remembers the page.
  idp.state.silentError = 'login_required';
  const { hops, landed } = await p.follow('/auth/token?from=start');
  idp.state.silentError = null;
  assert.ok(hops.some(h => h.pathname === '/auth/token' && h.searchParams.get('again') === '1' && h.searchParams.get('from') === 'start'));
  assert.equal(where(landed), '/?token=ready#start');
  const off = await portal({ JWT_AUTH: 'off' });
  assert.equal(where((await off.follow('/auth/token?from=start')).landed), '/?token=off#start');
});

test('Send request goes through AI Gateway with the person\'s token, and says what came back', async () => {
  const p = await portal();
  await p.follow('/auth/token?from=start');
  const t = await p.pickUp();
  const me = await p.json('/api/me');
  assert.ok(me.workspaces.length > 1, 'a person in several workspaces');
  const ws = me.workspaces[1];
  const before = mock.state.jwtCalls.length;
  const r = await p.send(ws.id, { credential: t.token, model: '@anthropic-prod/claude-haiku-4-5' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual([r.body.ok, r.body.status, r.body.reply, r.body.error], [true, 200, 'OK', null]);
  assert.equal(typeof r.body.ms, 'number');
  assert.equal(JSON.parse(r.body.raw).choices[0].message.content, 'OK');
  assert.equal(mock.state.jwtCalls.length, before + 1, 'one request reached AI Gateway');
  assert.equal(mock.state.jwtCalls.at(-1).slug, ws.slug, 'a token that names no workspace is sent with the one the page is on');
});

test('an API key goes the same way, and AI Gateway\'s refusal is shown as it said it', async () => {
  const p = await portal();
  const [ws] = (await p.json('/api/me')).workspaces;
  const r = await p.send(ws.id, { credential: 'not-a-real-key', model: 'm' });
  assert.equal(r.status, 200, 'the portal answered; AI Gateway refused');
  assert.deepEqual([r.body.ok, r.body.status, r.body.reply], [false, 401, null]);
  assert.equal(r.body.error, 'Invalid API key.');
  assert.ok(!JSON.stringify(r.body).includes('not-a-real-key'), 'the key does not come back');
});

test('the token or key is neither kept nor logged', async () => {
  const p = await portal();
  await p.follow('/auth/token?from=start');
  const t = await p.pickUp();
  const [ws] = (await p.json('/api/me')).workspaces;
  const key = `key-${crypto.randomUUID()}`;   // made here, so no key-shaped text sits in the source
  const lines = [], log = console.log, err = console.error;
  console.log = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  try { await p.send(ws.id, { credential: t.token, model: 'm' }); await p.send(ws.id, { credential: key, model: 'm' }); } finally { console.log = log; console.error = err; }
  const audits = lines.filter(l => l.includes('"audit":"try"')).map(l => JSON.parse(l));
  assert.deepEqual(audits.map(a => [a.outcome, a.actor, a.status]), [['ok', 'sarah.chen@example.com', 200], ['refused', 'sarah.chen@example.com', 401]]);
  for (const l of lines) assert.ok(!l.includes(t.token) && !l.includes(key), 'no credential in the log');
});

test('Send request answers only the portal\'s own page, for a signed-in person, in their own workspace', async () => {
  const p = await portal();
  const [ws] = (await p.json('/api/me')).workspaces;
  const body = { credential: 'k', model: 'm' };
  assert.equal((await p.send(ws.id, body, {})).status, 403, 'no origin');
  assert.equal((await p.send(ws.id, body, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await p.send('ws-nobody-has', body)).status, 404, 'a workspace they are not in');
  const stranger = await fetch(`${p.at}/api/w/${ws.id}/try`, { method: 'POST', headers: { 'content-type': 'application/json', origin: p.at, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify(body) });
  assert.equal(stranger.status, 401, 'no session');
  assert.equal((await p.go(`/api/w/${ws.id}/try`)).status, 404, 'GET is no way in');
});

test('Send request refuses what is not a token, a key or a model, before anything leaves the portal', async () => {
  const p = await portal();
  const [ws] = (await p.json('/api/me')).workspaces;
  const before = mock.state.raw.length;
  const bad = async (body, error) => {
    const r = await p.send(ws.id, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, error);
  };
  await bad({ model: 'm' }, 'Add your token or API key first.');
  await bad({ credential: '  ', model: 'm' }, 'Add your token or API key first.');
  await bad({ credential: 'Bearer abc', model: 'm' }, 'That is not a token or key. Paste only its value.');
  await bad({ credential: 'abc\r\nx-other: 1', model: 'm' }, 'That is not a token or key. Paste only its value.');
  await bad({ credential: 'abc' }, 'Choose a model first.');
  await bad({ credential: 'abc', model: 'x'.repeat(201) }, 'Choose a model first.');
  assert.equal(mock.state.raw.length, before, 'AI Gateway saw nothing');
});

test('Send request says so when AI Gateway cannot be reached', async () => {
  const port = await freePort();
  const p = await portal({ GATEWAY_URL: `http://127.0.0.1:${port}/v1` });
  const [ws] = (await p.json('/api/me')).workspaces;
  const r = await p.send(ws.id, { credential: 'abc', model: 'm' });
  assert.deepEqual([r.status, r.body.error, r.body.code], [502, 'Could not reach AI Gateway.', 'GATEWAY_UNREACHABLE']);
});
