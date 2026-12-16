// The Docker image, its ignore list, the release trigger and the version check each name the app's source files.
// A file the app imports that one of them leaves out breaks the image build, or a release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
// Every local file src/main.js loads, directly or through others, as a path from the repository root.
function imports(file = 'src/main.js', seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  if (!file.endsWith('.js')) return seen;
  for (const [, dep] of read(file).matchAll(/(?:from|import)\s*\(?\s*'(\.{1,2}\/[^']+)'/g)) imports(path.posix.join(path.posix.dirname(file), dep), seen);
  return seen;
}
const glob = p => new RegExp('^' + p.replace(/[.]/g, '\\.').replace(/\*\*\//g, '(?:.*/)?').replace(/\*/g, '[^/]*') + '$');

test('every file the app imports is in the image, the release trigger and the version check', async () => {
  const files = [...imports()];
  assert.ok(files.includes('src/console/admin.js') && files.includes('src/ui/vendor/react.production.min.js'), files.join(' '));
  const copied = [...read('Dockerfile').matchAll(/^COPY (?!--from)(.+) \.\/\S*$/gm)].flatMap(m => m[1].split(' '));
  const allowed = read('.dockerignore').split('\n').filter(l => l.startsWith('!')).map(l => l.slice(1));
  const release = read('.github/workflows/release.yml');
  const { APP_FILES } = await import('../.github/scripts/changelog.mjs');
  for (const f of files) {
    assert.ok(copied.some(c => f === c || f.startsWith(c + '/') || (c.endsWith('/') && f.startsWith(c))), `Dockerfile COPY leaves out ${f}`);
    assert.ok(allowed.some(a => f === a || f.startsWith(a + '/') || glob(a).test(f)), `.dockerignore leaves out ${f}`);
    if (f === 'package.json') continue;
    assert.ok(release.includes(`- '${f.split('/')[0]}/**'`), `release.yml paths leave out ${f}`);
    assert.ok(APP_FILES.some(a => f.startsWith(a)), `changelog.mjs APP_FILES leaves out ${f}`);
  }
});

test('deploy files pull the image of the console version, and release.yml publishes that tag', async () => {
  const { IMAGE, RELEASES } = await import('../src/console/config.js');
  const { version } = JSON.parse(read('package.json'));
  assert.equal(IMAGE, `ghcr.io/paloaltonetworks/ai-user-portal:v${version}`);
  assert.ok(RELEASES.startsWith('https://github.com/PaloAltoNetworks/ai-user-portal/'), RELEASES);
  const release = read('.github/workflows/release.yml');
  // VERSION is the release tag: v and the package.json version.
  assert.ok(release.includes('version="v$(bun -e'), 'release.yml VERSION is v<version>');
  assert.ok(release.includes('${{ env.IMAGE }}:${{ env.VERSION }}') && release.includes('${{ env.IMAGE }}:latest'));
});

test('workflow actions are pinned by commit SHA and base images by digest', () => {
  for (const wf of fs.readdirSync(path.join(root, '.github/workflows'))) {
    for (const [line, ref] of read(`.github/workflows/${wf}`).matchAll(/uses:\s*(\S+)/g)) {
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${wf}: ${line}`);
    }
  }
  const froms = [...read('Dockerfile').matchAll(/^FROM\s+(\S+)/gm)].map(m => m[1]);
  assert.ok(froms.length >= 2, froms.join(' '));
  for (const f of froms) assert.match(f, /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/, f);
});

test('Dependabot pull requests can reach main on their own', () => {
  const bot = read('.github/dependabot.yml'), deps = read('.github/workflows/dependencies.yml'), ci = read('.github/workflows/ci.yml');
  for (const e of ['github-actions', 'docker']) assert.ok(bot.includes(`package-ecosystem: ${e}`), e);
  assert.equal(bot.match(/default-days: 7/g)?.length, 2, 'both ecosystems wait 7 days');
  // The files the prepare job accepts: what Dependabot changes, and what changelog.mjs deps writes.
  const allowed = new RegExp(`^(?:${deps.match(/grep -vxE '([^']+)'/)[1]})$`);
  for (const f of ['Dockerfile', '.github/workflows/ci.yml', 'package.json', 'CHANGELOG.md', 'docs/changelog.html', 'deploy/upgrade.json']) assert.ok(allowed.test(f), f);
  for (const f of ['src/portal/server.js', 'src/ui/index.html', '.github/scripts/changelog.mjs', '.github/dependabot.yml', 'Dockerfile.bak', 'deploy/hosted.yaml']) assert.ok(!allowed.test(f), f);
  // CI checks the version on the run dependencies.yml starts on the branch, against main.
  assert.ok(deps.includes('gh workflow run ci.yml --repo "$REPO" --ref "$BRANCH"'));
  assert.ok(ci.includes("github.event_name == 'workflow_dispatch' && github.ref != 'refs/heads/main'") && ci.includes("github.base_ref || 'main'"));
  // That run checks the branch merged with main as prepare saw it, and the merge waits for main not to move.
  assert.ok(deps.includes('-f merge="$BASE_SHA"') && ci.includes('merge --no-ff --no-edit "$MERGE"'));
  assert.equal(ci.match(/if: inputs\.merge != ''/g)?.length, 2, 'both the test and the image job merge');
  assert.ok(deps.includes('if [ "$now" != "$BASE" ]'));
  // It waits for a CI run that runs, not one GitHub holds for approval.
  assert.ok(deps.includes('select(.conclusion != "action_required"'));
  // Merges made with GITHUB_TOKEN start nothing, so an image change starts its release.
  assert.ok(deps.includes('gh workflow run release.yml --repo "$REPO" --ref main'));
  assert.ok(read('.github/workflows/release.yml').includes('workflow_dispatch:'));
});

test('every workflow and the Dependabot config are valid YAML', () => {
  for (const f of [...fs.readdirSync(path.join(root, '.github/workflows')).map(w => `.github/workflows/${w}`), '.github/dependabot.yml']) {
    assert.doesNotThrow(() => Bun.YAML.parse(read(f)), f);
  }
});

test('Dependabot\'s version commit is made through the API, so GitHub signs it', async () => {
  const deps = read('.github/workflows/dependencies.yml');
  assert.ok(!/git push/.test(deps), 'dependencies.yml pushes an unsigned commit; main requires signed ones');
  assert.ok(deps.includes('node .github/scripts/signed-commit.mjs'));
  const { request } = await import('../.github/scripts/signed-commit.mjs');
  const r = request({ repo: 'o/r', branch: 'b', head: 'a'.repeat(40), message: 'm', additions: [{ path: 'x', contents: '' }], deletions: [] });
  assert.match(r.query, /createCommitOnBranch/);
  assert.equal(r.variables.i.expectedHeadOid, 'a'.repeat(40));
});

test('every attestation is tried three times, because the transparency log sometimes answers 500', () => {
  const jobs = Bun.YAML.parse(read('.github/workflows/release.yml')).jobs;
  let attestations = 0;
  for (const [job, { steps = [] }] of Object.entries(jobs)) {
    const attest = steps.filter(s => /^actions\/attest(-build-provenance)?@/.test(s.uses || ''));
    if (!attest.length) continue;
    assert.equal(attest.length % 3, 0, `${job}: attest steps come in threes`);
    for (let i = 0; i < attest.length; i += 3) {
      const [first, second, last] = attest.slice(i, i + 3);
      attestations++;
      assert.ok(first.id && first['continue-on-error'] === true && !first.if, `${job}: ${first.name} may fail once`);
      assert.equal(second.id, `${first.id}-retry`, `${job}: ${first.name}`);
      assert.equal(second.if, `steps.${first.id}.outcome == 'failure'`);
      assert.equal(second['continue-on-error'], true);
      assert.equal(last.id, `${first.id}-last`, `${job}: ${first.name}`);
      assert.equal(last.if, `steps.${second.id}.outcome == 'failure'`);
      assert.ok(!last['continue-on-error'], `${job}: ${first.name}: the last try fails the job`);
      for (const s of [second, last]) assert.deepEqual([s.uses, s.with], [first.uses, first.with], `${job}: ${s.name} repeats the first try`);
      // A wait before each retry, and every later use of the bundle takes whichever try made it.
      for (const s of [second, last]) assert.ok(steps[steps.indexOf(s) - 1].run?.startsWith('sleep '), `${job}: no wait before ${s.name}`);
      for (const s of steps) for (const v of Object.values(s.env || {})) {
        if (String(v).includes(`steps.${first.id}.outputs.bundle-path`)) assert.ok(String(v).includes(`steps.${last.id}.outputs.bundle-path`), `${job}: ${s.name} reads only the first try's bundle`);
      }
    }
  }
  assert.equal(attestations, 4, 'the binaries, their SBOM, the image and its SBOM');
});
