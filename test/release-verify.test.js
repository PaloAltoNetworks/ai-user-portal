// Consumers verify a release with cosign and the release's own files (docs/install.html#verify). The release
// runs the same check (.github/scripts/verify-release.sh) before and after publishing, so the documented
// identity and the one the release checks cannot drift apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const flag = (text, name) => text.match(new RegExp(`--${name} ("?)([^\\s")]+)\\1`))?.[2];

test('the documented identity is the release tag, as the release verifies it', () => {
  const docs = read('docs/install.html'), script = read('.github/scripts/verify-release.sh'), wf = read('.github/workflows/release.yml');
  assert.equal(flag(docs, 'certificate-github-workflow-ref'), 'refs/tags/$V');
  assert.equal(flag(docs, 'certificate-github-workflow-trigger'), 'push');
  assert.equal(flag(docs, 'certificate-identity'), 'https://github.com/PaloAltoNetworks/ai-user-portal/.github/workflows/release.yml@refs/tags/$V');
  assert.match(docs, /(\n|<pre>)V=v\d+\.\d+\.\d+\n/);
  // The script takes the ref from the run (refs/tags/vX.Y.Z), and the same trigger and fixed flags as the docs.
  assert.match(script, /ref=\$\{CERT_REF:\?/);
  assert.equal(script.match(/trigger=\$\{CERT_TRIGGER:-([^}]+)\}/)?.[1], 'push');
  assert.match(script, /--certificate-identity "https:\/\/github\.com\/\$repo\/\.github\/workflows\/release\.yml@\$ref"/);
  assert.match(script, /--certificate-github-workflow-ref "\$ref"/);
  for (const name of ['type', 'certificate-oidc-issuer']) assert.equal(flag(script, name), flag(docs, name), name);
  assert.match(script, /repo=PaloAltoNetworks\/ai-user-portal\n/);
  assert.equal(flag(docs, 'certificate-github-workflow-repository'), 'PaloAltoNetworks/ai-user-portal');
  assert.match(docs, /cosign verify-blob-attestation "\$\{ID\[@\]\}" \\\n\s+--bundle ai-user-portal-hosted\.yaml\.sigstore\.json ai-user-portal-hosted\.yaml/);
  assert.match(docs, /cosign verify-attestation "\$\{ID\[@\]\}" ghcr\.io\/paloaltonetworks\/ai-user-portal@sha256:/);
  // Only the tag's push publishes, so the identity is always release.yml@refs/tags/vX.Y.Z with trigger push.
  for (const job of ['image', 'release']) assert.match(wf, new RegExp(`\\n  ${job}:\\n(.*\\n)*?\\s+if: needs\\.test\\.outputs\\.stage == 'build' && needs\\.test\\.outputs\\.publish == 'true'`), job);
  assert.match(wf, /push:refs\/tags\/v\*\)\n\s+stage=build/);
});

test('only the approved release job can tag, with a deploy key, over a pinned host key', () => {
  const wf = read('.github/workflows/release.yml');
  const job = wf.slice(wf.indexOf('\n  tag:\n'), wf.indexOf('\n  binaries:'));
  assert.match(job, /needs: \[test, scan, binaries, upgrade\]/);
  assert.match(job, /if: needs\.test\.outputs\.stage == 'propose'/);
  assert.match(job, /environment: release/);
  assert.match(job, /secrets\.RELEASE_TAG_KEY/);
  assert.match(job, /github\.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl/);
  assert.match(job, /StrictHostKeyChecking=yes/);
  assert.match(job, /"\$GITHUB_SHA:refs\/tags\/\$VERSION"/);
  // No other job holds the key, and the tag is the one release creates from.
  const outside = wf.replace(job, '').split('\n').filter(l => !l.trimStart().startsWith('#') && l.includes('RELEASE_TAG_KEY'));
  assert.deepEqual(outside, []);
  assert.match(wf, /gh release create "\$VERSION" .*--verify-tag/);
  assert.match(wf, /tags: \['v\*'\]/);
});

test('each release file gets its Sigstore bundle, and the release verifies before and after it publishes', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /cp "\$BUNDLE" "\$f\.sigstore\.json"/);
  assert.match(wf, /dist\/\*\.sigstore\.json/);
  const verify = wf.indexOf('.github/scripts/verify-release.sh dist'), publish = wf.indexOf('gh release create');
  assert.ok(verify > 0 && verify < publish, 'the release verifies its files before gh release create');
  assert.match(wf, /published:\n(.*\n)*?\s+needs: \[test, image, release\]/);
  assert.match(wf, /\.github\/scripts\/verify-release\.sh rel "\$IMAGE@\$DIGEST"/);
  // The published check downloads without a token: no GH_TOKEN in that job.
  const job = wf.slice(wf.indexOf('\n  published:'));
  assert.ok(!/GH_TOKEN|github\.token/.test(job), 'the published check uses no token');
  // cosign is pinned by SHA-256, like Trivy and gitleaks.
  assert.match(wf, /COSIGN_SHA256: [0-9a-f]{64}/);
});

test('the SBOMs name the app and the Bun runtime compiled into it; the image keeps Trivy\'s packages', async () => {
  const { binaries, image } = await import('../.github/scripts/sbom.mjs');
  const pkg = JSON.parse(read('package.json'));
  const opts = { version: 'v9.9.9', bun: '1.4.5', pkg, sha: 'abc' };
  const bin = binaries(opts);
  assert.equal(bin.bomFormat, 'CycloneDX');
  assert.equal(bin.metadata.component.purl, 'pkg:github/PaloAltoNetworks/ai-user-portal@v9.9.9');
  assert.ok(bin.components.some(c => c.purl === 'pkg:github/oven-sh/bun@bun-v1.4.5'));
  const trivy = { bomFormat: 'CycloneDX', components: [{ name: 'musl', version: '1.2.6-r3' }], dependencies: [], vulnerabilities: [{ id: 'CVE-1' }] };
  const img = image(trivy, opts);
  assert.deepEqual(img.components.map(c => c.name), ['musl', 'ai-user-portal', 'bun']);
  assert.equal(img.vulnerabilities, undefined, 'a scan result goes stale; the SBOM leaves it out');
  assert.throws(() => image({}, opts), /CycloneDX/);
  // The release's Bun is the one the SBOM names.
  assert.match(read('.github/workflows/release.yml'), /sbom\.mjs binaries "\$VERSION" "\$BUN_VERSION"/);
});

test('both SBOMs are attested, the image\'s pushed to the registry, and published with their bundles', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /uses: actions\/attest@[0-9a-f]{40} # v\d/);
  assert.match(wf, /sbom-path: sbom\/ai-user-portal-image\.cdx\.json\n\s+push-to-registry: true/);
  assert.match(wf, /sbom-path: dist\/ai-user-portal-binaries\.cdx\.json/);
  for (const f of ['ai-user-portal-binaries.cdx.json', 'ai-user-portal-image.cdx.json']) assert.ok(wf.includes(`dist/${f}`), f);
  const script = read('.github/scripts/verify-release.sh');
  assert.match(script, /--bundle ai-user-portal-binaries\.sbom\.sigstore\.json/);
  assert.match(script, /--bundle ai-user-portal-image\.sbom\.sigstore\.json --digest/);
  assert.match(read('docs/install.html'), /--bundle ai-user-portal-binaries\.sbom\.sigstore\.json ai-user-portal-linux-x64/);
});

test('mirroring is documented: verify, copy by digest, point kustomize at the copy with the digest unchanged', () => {
  const html = read('docs/deploy.html');
  const sec = html.slice(html.indexOf('<h3 id="mirror">'), html.indexOf('<h2 id="files">'));
  assert.ok(sec.length > 100, 'deploy.html has a #mirror section before Files');
  const verify = sec.indexOf('cosign verify-attestation'), copy = sec.indexOf('crane copy');
  assert.ok(verify > 0 && verify < copy, 'verify before the copy');
  assert.match(sec, /crane copy ghcr\.io\/paloaltonetworks\/ai-user-portal@\$DIGEST/);
  assert.match(sec, /images:\n  - name: ghcr\.io\/paloaltonetworks\/ai-user-portal\n    newName: [^\n]+\n    digest: sha256:/);
  assert.ok(!/newTag/.test(sec), 'pin the digest, not a tag');
  assert.match(html, /href="#mirror"/);
});
