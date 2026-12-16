// The pages' styles and building blocks: app.css carries the site's tokens verbatim, both servers inline it
// at the page's marker, and the shared code no longer leans on the old UI libraries.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createApp } from '../src/portal/server.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, emptyConfig } from '../src/console/config.js';
import { compilePage } from '../src/portal/server.js';

const read = f => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const appCss = read('../src/ui/app.css');
const sharedJsx = read('../src/ui/shared.jsx');
const OLD_LIBS = /antd|ant-design|dayjs|recharts|prop-types/i;

let mock;
const servers = [];
const listen = async server => { await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server); return `http://127.0.0.1:${server.address().port}`; };
before(async () => { mock = await startMockMgmtPlane(); });
after(async () => {
  for (const s of servers) await new Promise(r => s.close(r));
  await mock.close?.();
});

test('app.css starts with the site tokens, character for character', () => {
  const site = read('../docs/styles.css').split('\n');
  const tokens = site.slice(1, site.findIndex(l => l.startsWith('/* Base */'))).join('\n').trimEnd();
  assert.ok(tokens.includes('--accent:       #3451E0'), 'the site token block was not found');
  assert.ok(appCss.includes(tokens), 'app.css does not carry docs/styles.css lines 2-112 verbatim');
});

test('the shared code and styles use none of the old UI libraries and nothing admin', () => {
  for (const [name, src] of [['shared.jsx', sharedJsx], ['app.css', appCss]]) {
    assert.ok(!OLD_LIBS.test(src), `${name} mentions an old UI library`);
    // The user page inlines both files, and it must carry nothing admin (see test/app.test.js).
    for (const s of ['/api/admin', 'MembersPage', 'AdminBadge', 'adminConsole', 'ADMIN_GROUPS', 'Members', 'admin portal', 'admin.html', 'Both portals']) {
      assert.ok(!src.includes(s), `${name} contains ${s}`);
    }
  }
  assert.equal(sharedJsx.match(/^const (\w+) =/m)?.[1], 'PRODUCT', 'the first top-level const of shared.jsx must stay PRODUCT');
});

test('both servers inline app.css at the marker, and no marker is left in a served page', async () => {
  const user = await listen(createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: 'test-secret-test-secret-test-secret', DEV_LOGIN_EMAIL: 'sarah.chen@example.com' }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-pages-'));
  const configPath = path.join(dir, 'config.json');
  saveConfig(configPath, emptyConfig());
  const admin = await listen(createAdminConsole({ configPath, token: 'test-pages-token-0123456789abcdef0123' }));
  // The console serves Deploy and Settings at / once setup is done.
  const doneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-pages-'));
  const donePath = path.join(doneDir, 'config.json');
  saveConfig(donePath, { ...emptyConfig(), setupDone: true });
  const done = await listen(createAdminConsole({ configPath: donePath, token: 'test-pages-token-0123456789abcdef0124' }));
  const pages = [[user, '/', '../src/ui/index.html'], [admin, '/setup', '../src/ui/setup.html'], [done, '/', '../src/ui/admin.html']];
  for (const [base, p, file] of pages) {
    const html = await (await fetch(base + p)).text();
    const name = file.split('/').pop();
    assert.ok(html.includes(read(file).match(/<title>[^<]+<\/title>/)[0]), `${p} did not serve ${name}`);
    assert.ok(read(file).includes('/* @app-css */'), `${name} has no /* @app-css */ marker`);
    assert.ok(!html.includes('/* @app-css */'), `${name}: the /* @app-css */ marker is still in the page`);
    assert.ok(html.includes('--accent:       #3451E0') && html.includes('.btn-primary'), `${name}: app.css is not inlined`);
    // No script from another site. React and ReactDOM come from the app itself, pinned with Subresource
    // Integrity, and the hash matches the file it serves.
    assert.deepEqual(html.match(/<script src="https?:[^"]+"[^>]*>/g) || [], [], `${name} loads a script from another site`);
    const own = [...html.matchAll(/<script src="(vendor\/[^"]+)" integrity="(sha384-[A-Za-z0-9+/]{64})"><\/script>/g)];
    assert.deepEqual(own.map(m => m[1]), ['vendor/react@18.3.1.js', 'vendor/react-dom@18.3.1.js'], name);
    for (const [, src, sri] of own) {
      const r = await fetch(`${base}/${src}`);
      assert.equal(r.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      const body = Buffer.from(await r.arrayBuffer());
      assert.equal(`sha384-${crypto.createHash('sha384').update(body).digest('base64')}`, sri, `${src} does not match its integrity hash`);
    }
    assert.ok(!OLD_LIBS.test(html), `${name} still names an old UI library`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(doneDir, { recursive: true, force: true });
});

test('the kit gallery compiles with the shared code and styles', () => {
  const html = read('../dev/kit.html').replace('/* @app-css */', () => appCss).replace('/* @shared */', () => sharedJsx);
  assert.ok(compilePage(html, 'dev/kit.html')('test-nonce').includes('React.createElement'));
});

test('the user page carries the portal name in its title, escaped', async () => {
  const env = { ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: 'test-secret-test-secret-test-secret', DEV_LOGIN_EMAIL: 'sarah.chen@example.com' };
  const named = await listen(createApp({ ...env, PORTAL_NAME: 'Acme <AI> & "Co"' }));
  const html = await (await fetch(named + '/')).text();
  assert.ok(html.includes('<title>Acme &#60;AI&#62; &#38; &#34;Co&#34;</title>'), html.match(/<title>[^<]*<\/title>/)?.[0]);
  assert.ok(!html.includes('<AI>'));
  const plain = await listen(createApp(env));
  assert.ok((await (await fetch(plain + '/')).text()).includes('<title>AI User Portal</title>'));
});

test('admin Deploy has no Try it on this machine flow, and Keys has no stale-files warning banner', () => {
  const adminHtml = read('../src/ui/admin.html');
  const deployStart = adminHtml.indexOf('const DeployPage =');
  const deployEnd = adminHtml.indexOf('/* ── Settings', deployStart);
  const deploySrc = adminHtml.slice(deployStart, deployEnd);
  assert.ok(!deploySrc.includes('Try it on this machine'), 'DeployPage still mentions Try it on this machine');
  assert.ok(!deploySrc.includes('/api/deploy/local'), 'DeployPage still calls /api/deploy/local');
  assert.ok(!adminHtml.includes('useLocalPortal') && !adminHtml.includes('LocalPanel'), 'admin.html still defines local-try components');
  assert.ok(!adminHtml.includes('People cannot see the keys you make until the user portal runs its latest files'), 'Keys still renders the stale-files warning banner');
});

test('the admin console shows its own version at the foot of the sidebar', async () => {
  const pkg = JSON.parse(read('../package.json'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-pages-'));
  const configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), setupDone: true });
  const base = await listen(createAdminConsole({ configPath, token: 'test-pages-token-0123456789abcdef0125' }));
  const html = await (await fetch(base + '/')).text();
  assert.ok(!html.includes('@app-version'), 'the version marker is still in the page');
  assert.match(html, new RegExp(`APP_VERSION = ${JSON.stringify(pkg.version).replace(/\./g, '\\.')}`));
  assert.ok(html.includes('side-version'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('behind a proxy, no page offers what the server refuses there, and the portal opens from Publish and the sidebar', () => {
  const adminHtml = read('../src/ui/admin.html');
  const slice = (from, to) => { const i = adminHtml.indexOf(from); assert.ok(i >= 0, from); return adminHtml.slice(i, adminHtml.indexOf(to, i)); };
  // Demo: the preview on this computer only when the console runs on it; a publishing console sends the admin to Publish.
  const demo = slice('const DemoPage =', '/* ── App');
  const local = demo.indexOf("'api/deploy/local'");
  assert.ok(local > 0 && demo.lastIndexOf('onThisComputer() ?', local) > 0, 'Try it on this machine is not behind onThisComputer()');
  assert.equal(demo.split("'api/deploy/local'").length, 2, 'DemoPage calls the preview from one place only');
  assert.match(demo, /me\.managed \? \(live\s*\? <Button[^>]*href=\{d\.publicUrl\}[^]*?Go to Publish/);
  // Deploy: Your cluster needs this computer's kubeconfig.
  assert.match(adminHtml, /const targetsHere = \(\) => TARGETS\.filter\(t => t\.value !== 'cluster' \|\| onThisComputer\(\)\)/);
  assert.ok(!slice('const DeployPage =', '/* ── Readiness').includes('TARGETS.map'), 'DeployPage lists every target');
  // Publish: Open the user portal once a revision is live; the sidebar links to it too.
  assert.match(slice('const PublishPage =', 'const deploySteps'), /\{p\.live && portalUrl && <Button href=\{portalUrl\}[^>]*>Open the user portal<\/Button>\}/);
  assert.match(slice('function App()', 'sessionReady'), /\{portalUrl && <a className="side-link" href=\{portalUrl\}/);
  // A refusal the Sign-in step fixes links there, as Keys links to the key admin step; Publish waits while refused.
  assert.match(adminHtml, /<Button size="sm" href="setup#sso">\{SETUP_FIX\[r\.code\]\}<\/Button>/);
  assert.match(slice('const PublishPage =', 'const deploySteps'), /disabled=\{!me\.signIn \|\| running \|\| !!p\.refused\}/);
  // Demo: behind a proxy with no address saved, Use for sign-in asks for it and sends it.
  assert.match(demo, /const askAddress = !d\.signIn && !onThisComputer\(\) && !d\.publicUrl;/);
  assert.match(demo, /'api\/demo\/sign-in', \{ use: true, \.\.\.\(askAddress && \{ publicUrl: address\.trim\(\) \}\) \}/);
  // Setup: with a demo provider at an address, Sign-in offers it.
  assert.match(read('../src/ui/setup.html'), /setup\.demoAtUrl \? <DemoSignIn url=\{setup\.demoAtUrl\}/);
  // Setup: an address the install declares is shown read-only, with where it comes from.
  assert.match(read('../src/ui/setup.html'), /\{pv\.fixed\s+\? <Field label="User portal address" help="Set by the install, in AIUP_PORTAL_PUBLIC_URL\.">\s+<Input value=\{pv\.publicUrl\} readOnly \/>/);
});
