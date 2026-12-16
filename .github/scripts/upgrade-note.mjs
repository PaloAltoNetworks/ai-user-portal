// deploy/upgrade.json is the upgrade note for the version in package.json: what an operator's pipeline needs to know to
// upgrade a hosted install from the last published release without a person, or to stop and hand it to one. Each
// release publishes it as ai-user-portal-upgrade.json, attested and in SHA256SUMS, with "previous" filled in.
//
//   bun .github/scripts/upgrade-note.mjs check           check the note against package.json, CHANGELOG.md, and the
//                                                       install and permissions files of the last published release
//                                                       before this version (downloaded from GitHub, checked against
//                                                       its SHA256SUMS)
//   bun .github/scripts/upgrade-note.mjs build OUT       check, then write the note to publish
//   bun .github/scripts/upgrade-note.mjs previous        print the last published release before this version
//
// The note says what a person decided (is it safe unattended, what changed in the console's saved setup, what steps
// remain); the check recomputes what the files show and fails when the two disagree. The rules are those of
// docs/deploy.html#upgrade: unattended is true only when the permissions file is unchanged, every new install setting
// is optional and ships empty, no object, selector, Service port or Secret name changed, and the setup can be rolled
// back (state.migration none or forward).
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const REPO = 'PaloAltoNetworks/ai-user-portal';
export const NOTE_FILE = 'deploy/upgrade.json';
const INSTALL = 'deploy/hosted.yaml', RBAC = 'deploy/rbac.yaml';
const MIGRATIONS = ['none', 'forward', 'one-way'];
const WHERE = ['aiup-install', 'aiup-console-env'];
const VERSION = /^v\d+\.\d+\.\d+$/;

const parse = v => v.slice(1).split('.').map(Number);
export const newer = (a, b) => { const x = parse(a), y = parse(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

// The install file with every reference to the app's image made the same, so the repository's copy (IMAGE_DIGEST) and
// a release's (a tag and digest) compare on everything else.
export const withoutImages = text => text.replace(/(image:\s*)ghcr\.io\/paloaltonetworks\/ai-user-portal[^\s"']*/g, '$1IMAGE');

const docs = text => [Bun.YAML.parse(text)].flat().filter(Boolean);
const id = o => `${o.kind} ${o.metadata?.name}`;
// What a running install depends on, by object: selectors, Service ports, and the Secrets and ConfigMaps it names.
function contract(o) {
  const pod = o.spec?.template?.spec;
  const refs = pod ? [
    ...(pod.containers || []).flatMap(c => (c.envFrom || []).map(e => e.secretRef?.name ? `secret ${e.secretRef.name}` : `configmap ${e.configMapRef?.name}`)),
    ...(pod.containers || []).flatMap(c => (c.env || []).flatMap(e => e.valueFrom?.secretKeyRef ? [`secret ${e.valueFrom.secretKeyRef.name}`] : [])),
    ...(pod.volumes || []).flatMap(v => v.secret ? [`secret ${v.secret.secretName}`] : v.configMap ? [`configmap ${v.configMap.name}`] : []),
    `serviceAccount ${pod.serviceAccountName || 'default'}`,
  ].sort() : [];
  return JSON.stringify({ selector: o.spec?.selector ?? null, ports: o.kind === 'Service' ? o.spec?.ports ?? null : null, refs });
}

// What changed from the previous release's files to these: { installChanged, rbacChanged, addedSettings: { key: value },
// removedSettings, removed (objects), broken (objects whose selector, ports or references changed) }.
export function facts(prev, cur) {
  const before = docs(prev.install), after = docs(cur.install);
  const settings = list => list.find(o => o.kind === 'ConfigMap' && o.metadata?.name === 'aiup-install')?.data || {};
  const was = settings(before), now = settings(after);
  const ids = new Set(after.map(id));
  const old = new Map(before.map(o => [id(o), o]));
  return {
    installChanged: withoutImages(prev.install) !== withoutImages(cur.install),
    rbacChanged: prev.rbac !== cur.rbac,
    addedSettings: Object.fromEntries(Object.entries(now).filter(([k]) => !(k in was))),
    removedSettings: Object.keys(was).filter(k => !(k in now)),
    removed: [...old.keys()].filter(k => !ids.has(k)),
    broken: after.filter(o => old.has(id(o)) && contract(old.get(id(o))) !== contract(o)).map(id),
  };
}

// Every way the note is malformed, or disagrees with the facts. version: the package.json version as a tag. changelog:
// this version's CHANGELOG.md section. f: facts() against the previous release, or null when there is none.
export function problems(note, { version, previous, changelog = '', f = null }) {
  const out = [];
  const say = s => out.push(s);
  if (!note || typeof note !== 'object' || Array.isArray(note)) return ['the note must be a JSON object'];
  const keys = ['version', 'unattended', 'install', 'rbac', 'state', 'manualSteps'];
  for (const k of Object.keys(note)) if (!keys.includes(k)) say(k === 'previous' ? 'previous is filled in by the release; leave it out' : `unknown key ${k}`);
  for (const k of keys) if (!(k in note)) say(`${k} is missing`);
  if (out.length) return out;
  const { install, rbac, state, manualSteps } = note;
  if (note.version !== version) say(`version is ${note.version}, but package.json is ${version}: write the note for this release`);
  if (typeof note.unattended !== 'boolean') say('unattended must be true or false');
  if (typeof install?.changed !== 'boolean' || !Array.isArray(install?.newSettings)) say('install must be { changed: true|false, newSettings: [...] }');
  if (typeof rbac?.changed !== 'boolean') say('rbac must be { changed: true|false }');
  if (!MIGRATIONS.includes(state?.migration)) say(`state.migration must be one of ${MIGRATIONS.join(', ')}`);
  if (!VERSION.test(state?.minFrom || '')) say('state.minFrom must be a release such as v1.30.0');
  if (!Array.isArray(manualSteps) || manualSteps.some(s => typeof s !== 'string' || !s.trim())) say('manualSteps must be a list of steps, each a sentence');
  if (out.length) return out;
  const settings = install.newSettings;
  for (const s of settings) {
    const name = s?.key || '(no key)';
    if (!/^[A-Z][A-Z0-9_]*$/.test(s?.key || '')) say(`newSettings: ${name} is not a setting name`);
    if (!WHERE.includes(s?.where)) say(`newSettings: ${name}: where must be ${WHERE.join(' or ')}`);
    if (typeof s?.required !== 'boolean') say(`newSettings: ${name}: required must be true or false`);
    if (typeof s?.default !== 'string') say(`newSettings: ${name}: default must be text ("" for empty)`);
    if (typeof s?.doc !== 'string' || !s.doc.trim()) say(`newSettings: ${name}: doc must say what it does`);
    if (!s?.required && s?.default !== '') say(`newSettings: ${name}: an optional setting ships empty, and empty keeps the old behaviour`);
  }

  if (note.unattended) {
    if (rbac.changed) say('unattended is true, but the permissions file changed: whoever owns RBAC must apply it');
    if (state.migration === 'one-way') say('unattended is true, but the setup moves one way: a rollback would need a person');
    for (const s of settings.filter(s => s.required)) say(`unattended is true, but ${s.key} is a required new setting`);
    if (manualSteps.length) say('unattended is true, but there are manual steps');
  } else {
    if (!manualSteps.length) say('unattended is false: list the steps a person must take in manualSteps');
    if (!/^- \*\*Manual steps/m.test(changelog)) say('unattended is false: add a "- **Manual steps**" bullet to this version\'s CHANGELOG.md section, where the console\'s notice links');
  }
  if (previous && newer(state.minFrom, previous)) say(`state.minFrom ${state.minFrom} is newer than the previous release ${previous}`);

  if (f) {
    if (install.changed !== f.installChanged) say(`install.changed is ${install.changed}, but ${INSTALL} ${f.installChanged ? 'differs from' : 'is the same as'} ${previous}'s apart from the image`);
    if (rbac.changed !== f.rbacChanged) say(`rbac.changed is ${rbac.changed}, but ${RBAC} ${f.rbacChanged ? 'differs from' : 'is the same as'} ${previous}'s`);
    const declared = new Map(settings.filter(s => s.where === 'aiup-install').map(s => [s.key, s]));
    for (const [k, v] of Object.entries(f.addedSettings)) {
      if (!declared.has(k)) say(`aiup-install has a new setting ${k} that newSettings does not list`);
      else if (declared.get(k).default !== v) say(`newSettings: ${k} ships as "${v}" in ${INSTALL}, not its default "${declared.get(k).default}"`);
    }
    for (const k of declared.keys()) if (!(k in f.addedSettings)) say(`newSettings lists ${k}, which is not a new setting in aiup-install`);
    if (note.unattended) {
      for (const k of f.removedSettings) say(`unattended is true, but aiup-install no longer has ${k}`);
      for (const o of f.removed) say(`unattended is true, but ${o} was removed or renamed`);
      for (const o of f.broken) say(`unattended is true, but ${o} changed its selector, ports or the Secrets and ConfigMaps it uses`);
    }
  }
  return out;
}

// The note as a release publishes it: previous filled in, keys in a fixed order.
export const published = (note, previous) => JSON.stringify({ version: note.version, previous, unattended: note.unattended, install: note.install, rbac: note.rbac, state: note.state, manualSteps: note.manualSteps }, null, 2) + '\n';

// A note for a release that changes only the container image, as Dependabot's base image updates do. minFrom stays.
export const imageOnlyNote = (version, minFrom) => JSON.stringify({ version, unattended: true, install: { changed: false, newSettings: [] }, rbac: { changed: false }, state: { migration: 'none', minFrom }, manualSteps: [] }, null, 2) + '\n';

/* ── GitHub ── */
const api = async path => {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'ai-user-portal-release' };
  if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;
  const r = await fetch(`https://api.github.com/repos/${REPO}${path}`, { headers });
  if (!r.ok) throw new Error(`GitHub answered ${r.status} for ${path}`);
  return r.json();
};
// The newest published release older than version, or null.
export async function previousRelease(version) {
  let best = null;
  for (let page = 1; page <= 10; page++) {
    const list = await api(`/releases?per_page=100&page=${page}`);
    for (const r of list) if (!r.draft && !r.prerelease && VERSION.test(r.tag_name) && newer(version, r.tag_name) && (!best || newer(r.tag_name, best))) best = r.tag_name;
    if (list.length < 100) break;
  }
  return best;
}
async function download(tag, files) {
  const get = async f => {
    const r = await fetch(`https://github.com/${REPO}/releases/download/${tag}/${f}`);
    if (!r.ok) throw new Error(`could not download ${f} of ${tag}: ${r.status}`);
    return r.text();
  };
  const sums = await get('SHA256SUMS');
  const out = {};
  for (const f of files) {
    const text = await get(f);
    const want = sums.split('\n').map(l => l.trim().split(/\s+/)).find(([, n]) => n === f)?.[0];
    if (want !== createHash('sha256').update(text).digest('hex')) throw new Error(`${f} of ${tag} does not match its SHA256SUMS`);
    out[f] = text;
  }
  return out;
}

const read = f => readFileSync(join(root, f), 'utf8');
const pkgVersion = () => `v${JSON.parse(read('package.json')).version}`;
function changelogSection(version) {
  const sec = read('CHANGELOG.md').split(/^## /m).find(s => s.startsWith(`${version.slice(1)} `));
  return sec || '';
}

async function check() {
  const version = pkgVersion();
  let note;
  try { note = JSON.parse(read(NOTE_FILE)); } catch (err) { throw new Error(`${NOTE_FILE} is not valid JSON: ${err.message}`); }
  const previous = await previousRelease(version);
  let f = null;
  if (previous) {
    const files = await download(previous, ['ai-user-portal-hosted.yaml', 'ai-user-portal-rbac.yaml']);
    f = facts({ install: files['ai-user-portal-hosted.yaml'], rbac: files['ai-user-portal-rbac.yaml'] }, { install: read(INSTALL), rbac: read(RBAC) });
  }
  const found = problems(note, { version, previous, changelog: changelogSection(version), f });
  if (found.length) throw new Error(`${NOTE_FILE} does not hold for an upgrade from ${previous || 'nothing'} to ${version}:\n${found.map(p => `  - ${p}`).join('\n')}`);
  return { note, previous, f };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, out] = process.argv.slice(2);
  try {
    if (cmd === 'check' || cmd === 'build') {
      const { note, previous } = await check();
      console.log(`Upgrade note: ${note.version} from ${previous || 'no earlier release'}, ${note.unattended ? 'unattended' : 'needs a person'}.`);
      if (cmd === 'build') {
        if (!out) throw new Error('usage: upgrade-note.mjs build OUT');
        writeFileSync(out, published(note, previous));
        console.log(readFileSync(out, 'utf8'));
      }
    } else if (cmd === 'previous') {
      const p = await previousRelease(pkgVersion());
      if (!p) throw new Error(`no published release before ${pkgVersion()}`);
      console.log(p);
    } else {
      throw new Error('usage: upgrade-note.mjs check | build OUT | previous');
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
