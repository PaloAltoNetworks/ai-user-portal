// Every release publishes an upgrade note (deploy/upgrade.json, as ai-user-portal-upgrade.json) that operators' pipelines
// read to decide whether to upgrade a hosted install without a person. The release checks it against how the install
// and permissions files differ from the last published release's, and refuses a note that calls unsafe safe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { facts, problems, published, imageOnlyNote, withoutImages, newer } from '../.github/scripts/upgrade-note.mjs';
import { REQUIRED_KEYS, CONFIG_KEYS, parseConfigFile } from '../src/shared/portal-config.js';
import { newDeliveryKey } from '../src/shared/seal.js';

const root = path.resolve(import.meta.dir, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const INSTALL = read('deploy/hosted.yaml'), RBAC = read('deploy/rbac.yaml');
// The repository's install as a release publishes it, pinned to an image.
const released = text => text.replaceAll('@IMAGE_DIGEST', `:v1.0.0@sha256:${'ab'.repeat(32)}`);
const prev = { install: released(INSTALL), rbac: RBAC };
const note = (over = {}) => ({ version: 'v2.0.0', unattended: true, install: { changed: false, newSettings: [] }, rbac: { changed: false }, state: { migration: 'none', minFrom: 'v1.0.0' }, manualSteps: [], ...over });
const check = (n, cur = { install: INSTALL, rbac: RBAC }, extra = {}) => problems(n, { version: 'v2.0.0', previous: 'v1.0.0', f: facts(prev, cur), ...extra });
const addSetting = (text, line) => text.replace('  AIUP_PORTAL_PUBLIC_URL: ""\n', `  AIUP_PORTAL_PUBLIC_URL: ""\n${line}\n`);

test('the repository\'s note is for the version in package.json, and well formed', () => {
  const n = JSON.parse(read('deploy/upgrade.json'));
  const version = `v${JSON.parse(read('package.json')).version}`;
  assert.deepEqual(problems(n, { version, previous: null, changelog: '- **Manual steps**' }), []);
});

test('only the image differs: the install has not changed, and the note may say unattended', () => {
  assert.equal(withoutImages(prev.install), withoutImages(INSTALL));
  const f = facts(prev, { install: INSTALL, rbac: RBAC });
  assert.deepEqual(f, { installChanged: false, rbacChanged: false, addedSettings: {}, removedSettings: [], removed: [], broken: [] });
  assert.deepEqual(check(note()), []);
});

test('a note that disagrees with the files is refused', () => {
  assert.match(check(note({ install: { changed: true, newSettings: [] } })).join('\n'), /install\.changed is true, but deploy\/hosted\.yaml is the same as v1\.0\.0's/);
  const rbac = { install: INSTALL, rbac: RBAC + '# a comment\n' };
  assert.match(check(note(), rbac).join('\n'), /rbac\.changed is false, but deploy\/rbac\.yaml differs from v1\.0\.0's/);
});

test('a changed permissions file is never unattended', () => {
  const cur = { install: INSTALL, rbac: RBAC.replace('verbs: ["get", "update", "patch"]', 'verbs: ["get", "update", "patch", "list"]') };
  assert.notDeepEqual(cur.rbac, RBAC, 'the fixture changed the file');
  assert.match(check(note({ rbac: { changed: true } }), cur).join('\n'), /unattended is true, but the permissions file changed/);
  assert.deepEqual(check(note({ rbac: { changed: true }, unattended: false, manualSteps: ['Apply ai-user-portal-rbac.yaml.'] }), cur, { changelog: '- **Manual steps**: apply it.' }), []);
});

test('a new install setting must be listed, optional and empty to be unattended', () => {
  const cur = { install: addSetting(INSTALL, '  AIUP_NEW: ""'), rbac: RBAC };
  const setting = { key: 'AIUP_NEW', where: 'aiup-install', required: false, default: '', doc: 'Does a new thing.' };
  assert.match(check(note({ install: { changed: true, newSettings: [] } }), cur).join('\n'), /aiup-install has a new setting AIUP_NEW that newSettings does not list/);
  assert.deepEqual(check(note({ install: { changed: true, newSettings: [setting] } }), cur), []);
  // Shipped with a value: not the old behaviour.
  const valued = { install: addSetting(INSTALL, '  AIUP_NEW: "x"'), rbac: RBAC };
  assert.match(check(note({ install: { changed: true, newSettings: [setting] } }), valued).join('\n'), /AIUP_NEW ships as "x" in deploy\/hosted\.yaml, not its default ""/);
  // Required: a person must set it.
  const required = { ...setting, required: true };
  assert.match(check(note({ install: { changed: true, newSettings: [required] } }), cur).join('\n'), /unattended is true, but AIUP_NEW is a required new setting/);
  assert.match(check(note({ install: { changed: true, newSettings: [{ ...setting, key: 'AIUP_GONE' }] } }), cur).join('\n'), /newSettings lists AIUP_GONE, which is not a new setting in aiup-install/);
});

test('a removed object or setting, or a changed selector, port or Secret name, is never unattended', () => {
  const svc = INSTALL.replace(/(name: aiup-portal\n[\s\S]*?targetPort: )3000/, '$14000');
  assert.notEqual(svc, INSTALL);
  const n = note({ install: { changed: true, newSettings: [] } });
  assert.match(check(n, { install: svc, rbac: RBAC }).join('\n'), /Service aiup-portal changed its selector, ports or the Secrets and ConfigMaps it uses/);
  const secret = INSTALL.replace('secretName: aiup-portal-config', 'secretName: aiup-portal-settings');
  assert.match(check(n, { install: secret, rbac: RBAC }).join('\n'), /Deployment aiup-portal changed/);
  const gone = INSTALL.split('\n---\n').filter(d => !/kind: NetworkPolicy/.test(d)).join('\n---\n');
  assert.match(check(n, { install: gone, rbac: RBAC }).join('\n'), /NetworkPolicy aiup-console was removed or renamed/);
  const noKey = INSTALL.replace('  AIUP_BASE_PATH: ""\n', '');
  assert.match(check(n, { install: noKey, rbac: RBAC }).join('\n'), /aiup-install no longer has AIUP_BASE_PATH/);
});

test('a one-way setup is never unattended, and a person\'s steps go in the note and the changelog', () => {
  assert.match(check(note({ state: { migration: 'one-way', minFrom: 'v1.0.0' } })).join('\n'), /the setup moves one way/);
  const manual = note({ unattended: false, state: { migration: 'one-way', minFrom: 'v1.0.0' } });
  assert.match(check(manual).join('\n'), /list the steps a person must take in manualSteps/);
  manual.manualSteps = ['Back up the Secret aiup-console-state.'];
  assert.match(check(manual).join('\n'), /add a "- \*\*Manual steps\*\*" bullet/);
  assert.deepEqual(check(manual, undefined, { changelog: 'Intro.\n\n- **Manual steps.** Back up the Secret.' }), []);
  assert.match(check(note({ manualSteps: ['Do this.'] })).join('\n'), /unattended is true, but there are manual steps/);
});

test('a malformed note says what is wrong, and previous is the release\'s to fill in', () => {
  assert.match(check({ ...note(), previous: 'v1.0.0' }).join('\n'), /previous is filled in by the release/);
  assert.match(check(note({ version: 'v1.9.0' })).join('\n'), /version is v1\.9\.0, but package\.json is v2\.0\.0/);
  assert.match(check(note({ state: { migration: 'sideways', minFrom: 'v1.0.0' } })).join('\n'), /state\.migration must be one of none, forward, one-way/);
  assert.match(check(note({ state: { migration: 'none', minFrom: 'v1.5.0' } })).join('\n'), /state\.minFrom v1\.5\.0 is newer than the previous release v1\.0\.0/);
  assert.match(check(note({ install: { changed: false, newSettings: [{ key: 'AIUP_X', where: 'elsewhere', required: false, default: '', doc: 'x' }] } })).join('\n'), /where must be aiup-install or aiup-console-env/);
});

test('the published note fills in previous, in the documented order', () => {
  const out = JSON.parse(published(note(), 'v1.0.0'));
  assert.deepEqual(Object.keys(out), ['version', 'previous', 'unattended', 'install', 'rbac', 'state', 'manualSteps']);
  assert.equal(out.previous, 'v1.0.0');
  const image = JSON.parse(imageOnlyNote('v2.0.1', 'v1.30.0'));
  assert.deepEqual(problems(image, { version: 'v2.0.1', previous: 'v2.0.0', f: facts(prev, { install: INSTALL, rbac: RBAC }) }), []);
  assert.ok(newer('v1.10.0', 'v1.9.0') && !newer('v1.9.0', 'v1.9.0'));
});

test('the release publishes the note: built, attested, summed, uploaded and verified', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /bun \.github\/scripts\/upgrade-note\.mjs build dist\/ai-user-portal-upgrade\.json/);
  assert.equal(wf.match(/^ +dist\/ai-user-portal-upgrade\.json$/gm)?.length, 3, 'in each of the three attestation tries');
  assert.match(wf, /gh release create (.*\\\n)+.*dist\/ai-user-portal-upgrade\.json/);
  assert.match(wf, /kustomize\.tar\.gz upgrade\.json binaries\.cdx\.json/, 'the published job downloads it');
  assert.equal(wf.match(/UPGRADE_NOTE: required/g)?.length, 2, 'both verifications require it');
  assert.match(read('.github/scripts/verify-release.sh'), /UPGRADE_NOTE:-\}" = required/);
  assert.match(wf, /bun \.github\/scripts\/upgrade-note\.mjs check/);
  assert.match(read('.github/workflows/ci.yml'), /bun \.github\/scripts\/upgrade-note\.mjs check/);
  // The upgrade-then-rollback test gates the tag and the publish.
  assert.match(wf, /\n  upgrade:\n(.*\n)*?\s+run: \.github\/scripts\/upgrade-rollback\.sh/);
  assert.match(wf, /\n  release:\n(.*\n)*?\s+needs: \[test, scan, binaries, image, upgrade\]/);
});

// Mixed versions during a rollout: a newer portal accepts what an older console published, because no setting it adds
// is required. Adding one is a breaking change: an upgrade note cannot then say unattended.
test('the portal\'s required settings stay as they are, so a newer portal reads an older console\'s settings', () => {
  assert.deepEqual([...REQUIRED_KEYS].sort(), ['GATEWAY_URL', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_ISSUER', 'PUBLIC_URL', 'SCM_CLIENT_ID', 'SCM_CLIENT_SECRET', 'SCM_TSG_ID', 'SESSION_SECRET']);
  const minimal = Object.fromEntries(REQUIRED_KEYS.map(k => [k, /URL|ISSUER/.test(k) ? 'https://example.com' : 'x'.repeat(40)]));
  assert.doesNotThrow(() => parseConfigFile({ revision: 1, settings: minimal }));
  // An older portal refuses a setting it does not know, and keeps its last good revision (portal-runtime.js).
  assert.throws(() => parseConfigFile({ revision: 2, settings: { ...minimal, FROM_A_NEWER_CONSOLE: 'x' } }), /Unknown settings: FROM_A_NEWER_CONSOLE/);
  assert.ok(CONFIG_KEYS.includes('KEY_DELIVERY_KEY') && newDeliveryKey());
});
