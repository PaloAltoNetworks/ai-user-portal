// The hosted install holds the brief's security properties, so an edit cannot quietly widen them: the console may get,
// update and patch two Secrets by name and nothing else; the portal mounts its Secret read-only as a whole volume; the
// images are pinned by digest at release; nothing is cluster-wide. It is two files: deploy/hosted.yaml, which a deploy
// identity with only workload permissions can apply, and deploy/rbac.yaml, which whoever owns RBAC applies once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATE_SECRET } from '../src/console/console-state.js';
import { PORTAL_SECRET, PORTAL_KEY } from '../src/cluster/kube.js';

const root = path.resolve(import.meta.dir, '..');
const read = f => Bun.YAML.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const app = read('deploy/hosted.yaml'), rbac = read('deploy/rbac.yaml');
const docs = [...app, ...rbac];
const all = kind => docs.filter(d => d.kind === kind);
const one = (kind, name) => docs.find(d => d.kind === kind && d.metadata.name === name) || assert.fail(`${kind} ${name} is missing`);

test('nothing cluster-wide, and everything in one namespace', () => {
  const kinds = new Set(docs.map(d => d.kind));
  for (const k of ['ClusterRole', 'ClusterRoleBinding', 'CustomResourceDefinition', 'PersistentVolume', 'StorageClass']) assert.ok(!kinds.has(k), k);
  for (const d of docs) assert.equal(d.metadata.namespace, 'ai-user-portal', `${d.kind} ${d.metadata.name}`);
});

test('the console\'s Role: get, update and patch on its two Secrets by name, and nothing else', () => {
  const role = one('Role', 'aiup-console');
  assert.deepEqual(role.rules, [{ apiGroups: [''], resources: ['secrets'], resourceNames: [STATE_SECRET, PORTAL_SECRET], verbs: ['get', 'update', 'patch'] }]);
  const binding = one('RoleBinding', 'aiup-console');
  assert.deepEqual(binding.subjects, [{ kind: 'ServiceAccount', name: 'aiup-console' }]);
  assert.deepEqual(binding.roleRef, { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'aiup-console' });
  // No Role anywhere gives create, delete, list, watch, or a wildcard.
  for (const r of all('Role')) for (const rule of r.rules) {
    assert.ok(rule.resourceNames?.length, `${r.metadata.name} names its resources`);
    for (const v of rule.verbs) assert.ok(['get', 'update', 'patch'].includes(v), `${r.metadata.name}: ${v}`);
    assert.ok(!rule.resources.includes('*') && !rule.apiGroups.includes('*'));
  }
  // The portal's account gets only the Show key ConfigMap, as before.
  assert.deepEqual(one('Role', 'aiup-portal-reveals').rules, [{ apiGroups: [''], resources: ['configmaps'], resourceNames: ['aiup-portal-reveals'], verbs: ['get', 'update'] }]);
  assert.equal(one('RoleBinding', 'aiup-portal-reveals').subjects[0].name, 'aiup-portal');
});

test('the app file has no RBAC, so a deploy identity with only workload permissions can apply it', () => {
  // Kubernetes' edit role and GKE's container.developer cannot create Roles or RoleBindings, by design.
  const rbacKinds = new Set(['Role', 'RoleBinding', 'ClusterRole', 'ClusterRoleBinding']);
  assert.deepEqual(app.filter(d => rbacKinds.has(d.kind)).map(d => `${d.kind} ${d.metadata.name}`), []);
  // The permissions file holds Roles and RoleBindings only, and nothing that runs.
  for (const d of rbac) assert.ok(['Role', 'RoleBinding'].includes(d.kind), `${d.kind} ${d.metadata.name} belongs in the app file`);
});

test('each binding names a service account in the app file and a Role in the permissions file, so either can go first', () => {
  const accounts = new Set(app.filter(d => d.kind === 'ServiceAccount').map(d => d.metadata.name));
  const roles = new Set(rbac.filter(d => d.kind === 'Role').map(d => d.metadata.name));
  const bindings = rbac.filter(d => d.kind === 'RoleBinding');
  assert.equal(bindings.length, 2);
  for (const b of bindings) {
    assert.equal(b.roleRef.kind, 'Role');
    assert.ok(roles.has(b.roleRef.name), `${b.metadata.name} binds a Role the file has`);
    for (const s of b.subjects) {
      assert.equal(s.kind, 'ServiceAccount');
      assert.ok(accounts.has(s.name), `${b.metadata.name} binds ${s.name}, which the app file creates`);
      // Kubernetes takes the binding's namespace for a subject without one. kustomize's namespace: does not rewrite
      // subjects, so a fixed namespace here would bind a service account that does not exist after an overlay.
      assert.equal(s.namespace, undefined, `${b.metadata.name}: no namespace on the subject`);
    }
  }
});

// kustomize renames a Namespace object to the overlay's namespace, and kubectl apply then patches that existing
// namespace (with the restricted Pod Security label, which rejects other workloads' pods). So neither file may have one.
test('neither file creates or changes a namespace', () => {
  assert.deepEqual(docs.filter(d => d.kind === 'Namespace'), []);
});

test('the optional namespace file makes only a new namespace, and says why it must not go through an overlay', () => {
  const text = fs.readFileSync(path.join(root, 'deploy/namespace.yaml'), 'utf8');
  assert.deepEqual(Bun.YAML.parse(text), { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'ai-user-portal', labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } } });
  assert.match(text, /never apply this\s+# file through a kustomization that sets namespace/);
});

test('with a kustomization that sets namespace, every object and binding moves to it', { skip: !Bun.which('kubectl') && 'kubectl is not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-kust-'));
  try {
    fs.copyFileSync(path.join(root, 'deploy/hosted.yaml'), path.join(dir, 'hosted.yaml'));
    fs.copyFileSync(path.join(root, 'deploy/rbac.yaml'), path.join(dir, 'rbac.yaml'));
    fs.writeFileSync(path.join(dir, 'kustomization.yaml'), 'namespace: team-ai\nresources: [hosted.yaml, rbac.yaml]\n');
    const p = Bun.spawn(['kubectl', 'kustomize', dir], { stdout: 'pipe', stderr: 'pipe' });
    const out = await new Response(p.stdout).text();
    assert.equal(await p.exited, 0, await new Response(p.stderr).text());
    const objs = Bun.YAML.parse(out);
    assert.ok(!objs.some(o => o.kind === 'Namespace'), 'the overlay must not patch the namespace it installs into');
    for (const o of objs.filter(o => o.kind !== 'Namespace')) assert.equal(o.metadata.namespace, 'team-ai', `${o.kind} ${o.metadata.name}`);
    for (const b of objs.filter(o => o.kind === 'RoleBinding')) for (const s of b.subjects) assert.ok(!s.namespace || s.namespace === 'team-ai');
    assert.doesNotMatch(out, /namespace: ai-user-portal$/m, 'nothing is left in ai-user-portal');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The kustomize base (release.yml builds it from the rendered file): an overlay is namespace: and a two-literal
// generator, with no patches, and the image stays pinned by digest.
test('the kustomize base takes a namespace and the console\'s address without patches', { skip: !Bun.which('kubectl') && 'kubectl is not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-base-'));
  const sh = async (cmd, args) => {
    const p = Bun.spawn([cmd, ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    const out = await new Response(p.stdout).text();
    assert.equal(await p.exited, 0, await new Response(p.stderr).text());
    return out;
  };
  try {
    const digest = `sha256:${'ef'.repeat(32)}`;
    fs.writeFileSync(path.join(dir, 'rendered.yaml'), fs.readFileSync(path.join(root, 'deploy/hosted.yaml'), 'utf8').replaceAll('@IMAGE_DIGEST', `:v9.9.9@${digest}`));
    await sh('node', ['.github/scripts/kustomize-base.mjs', path.join(dir, 'rendered.yaml'), path.join(dir, 'base')]);
    // The base alone builds, with the install's defaults.
    const alone = Bun.YAML.parse(await sh('kubectl', ['kustomize', path.join(dir, 'base')]));
    assert.equal(alone.length, app.length);
    assert.ok(alone.every(o => o.metadata.namespace === 'ai-user-portal'));
    fs.mkdirSync(path.join(dir, 'overlay'));
    fs.writeFileSync(path.join(dir, 'overlay/kustomization.yaml'), `namespace: team-ai
resources: [../base]
configMapGenerator:
  - name: aiup-install
    behavior: merge
    literals:
      - AIUP_PUBLIC_ORIGIN=https://tools.example.com
      - AIUP_BASE_PATH=/portal/admin
`);
    const objs = Bun.YAML.parse(await sh('kubectl', ['kustomize', path.join(dir, 'overlay')]));
    assert.ok(!objs.some(o => o.kind === 'Namespace' || o.kind === 'Role' || o.kind === 'RoleBinding'));
    assert.ok(objs.every(o => o.metadata.namespace === 'team-ai'), 'every object moves');
    const cms = objs.filter(o => o.kind === 'ConfigMap' && o.metadata.name.startsWith('aiup-install'));
    assert.equal(cms.length, 1);
    assert.deepEqual(cms[0].data, { AIUP_PUBLIC_ORIGIN: 'https://tools.example.com', AIUP_BASE_PATH: '/portal/admin', AIUP_PORTAL_PUBLIC_URL: '', AIUP_UPDATE_CHECK: '' }, 'the portal address stays empty unless the overlay sets it');
    const con = objs.find(o => o.kind === 'Deployment' && o.metadata.name === 'aiup-console').spec.template.spec.containers[0];
    assert.ok(con.envFrom.some(e => e.configMapRef?.name === cms[0].metadata.name), 'the console reads the generated ConfigMap');
    const images = objs.filter(o => o.kind === 'Deployment').map(d => d.spec.template.spec.containers[0].image);
    assert.deepEqual(images, Array(2).fill(`ghcr.io/paloaltonetworks/ai-user-portal:v9.9.9@${digest}`));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the release attaches the install, permissions and namespace files, and the kustomize base', () => {
  const release = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  assert.ok(release.includes('cp deploy/rbac.yaml dist/ai-user-portal-rbac.yaml'));
  assert.ok(release.includes('cp deploy/namespace.yaml dist/ai-user-portal-namespace.yaml'));
  assert.match(release, /gh release create[\s\S]*dist\/ai-user-portal-namespace\.yaml/);
  assert.match(release, /gh release create[\s\S]*dist\/ai-user-portal-hosted\.yaml dist\/ai-user-portal-rbac\.yaml/);
  assert.match(release, /subject-path:[\s\S]*dist\/ai-user-portal-rbac\.yaml/);
  assert.ok(release.includes("- 'deploy/**'"));
  assert.ok(release.includes('node .github/scripts/kustomize-base.mjs dist/ai-user-portal-hosted.yaml dist/kustomize'));
  assert.ok(release.includes('kubectl kustomize dist/kustomize'));
  assert.match(release, /gh release create[\s\S]*dist\/ai-user-portal-kustomize\.tar\.gz/);
  assert.match(release, /subject-path:[\s\S]*dist\/ai-user-portal-kustomize\.tar\.gz/);
});

test('both Secrets are created empty, so the console never needs create', () => {
  for (const name of [STATE_SECRET, PORTAL_SECRET]) {
    const s = one('Secret', name);
    assert.equal(s.data, undefined);
    assert.equal(s.stringData, undefined);
  }
  assert.ok(!docs.some(d => d.kind === 'Secret' && d.metadata.name === 'aiup-console-env'), 'the console\'s keys are made in the terminal, never shipped');
});

test('two Deployments, two service accounts, images pinned by digest at release', () => {
  const con = one('Deployment', 'aiup-console').spec.template.spec, por = one('Deployment', 'aiup-portal').spec.template.spec;
  assert.equal(con.serviceAccountName, 'aiup-console');
  assert.equal(por.serviceAccountName, 'aiup-portal');
  for (const s of [con, por]) {
    assert.equal(s.containers.length, 1);
    assert.equal(s.containers[0].image, 'ghcr.io/paloaltonetworks/ai-user-portal@IMAGE_DIGEST');
    assert.equal(s.securityContext.runAsNonRoot, true);
    assert.equal(s.containers[0].securityContext.readOnlyRootFilesystem, true);
    assert.equal(s.containers[0].securityContext.allowPrivilegeEscalation, false);
  }
  const release = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  assert.ok(release.includes('sed "s|@IMAGE_DIGEST|:$VERSION@$DIGEST|g" deploy/hosted.yaml > dist/ai-user-portal-hosted.yaml'));
  assert.ok(release.includes('digest: ${{ steps.build.outputs.digest }}'));
});

test('the console runs hosted behind the proxy, with its keys from a Secret and the portal\'s in-cluster address', () => {
  const c = one('Deployment', 'aiup-console');
  const ctr = c.spec.template.spec.containers[0];
  assert.equal(c.spec.replicas, 1);
  assert.equal(c.spec.strategy.type, 'Recreate');
  assert.deepEqual(ctr.args.slice(0, 2), ['admin', '--hosted']);
  assert.ok(ctr.args.includes('--public-origin'));
  assert.ok(ctr.envFrom.some(e => e.secretRef?.name === 'aiup-console-env'));
  const svc = ctr.env.find(e => e.name === 'AIUP_PORTAL_SERVICE_URL').value;
  assert.equal(svc, `http://${one('Service', 'aiup-portal').metadata.name}`);
  const np = one('NetworkPolicy', 'aiup-console');
  assert.deepEqual(np.spec.podSelector.matchLabels, { app: 'aiup-console' });
  // The labelled proxy in this namespace only: with namespaceSelector: {}, anyone who may label a pod in any namespace
  // would get through.
  assert.deepEqual(np.spec.ingress, [{ from: [{ podSelector: { matchLabels: { 'ai-user-portal/proxy': 'true' } } }], ports: [{ port: 4100 }] }]);
});

test('the portal mounts its settings Secret read-only as a whole volume, and reads it with --config-file', () => {
  const s = one('Deployment', 'aiup-portal').spec.template.spec, ctr = s.containers[0];
  const vol = s.volumes.find(v => v.secret?.secretName === PORTAL_SECRET);
  const mount = ctr.volumeMounts.find(m => m.name === vol.name);
  assert.equal(mount.readOnly, true);
  assert.equal(mount.subPath, undefined, 'a subPath mount never updates');
  assert.equal(ctr.env.find(e => e.name === 'AIUP_CONFIG_FILE').value, `${mount.mountPath}/${PORTAL_KEY}`);
  assert.equal(ctr.env.find(e => e.name === 'REVEAL_STORE').value, 'kubernetes');
  assert.equal(s.securityContext.fsGroup, s.securityContext.runAsGroup, 'the settings files are readable by the portal\'s group');
  assert.deepEqual(ctr.command, ['ai-user-portal', 'serve']);
  // Ready only once it has settings; alive meanwhile.
  assert.equal(ctr.readinessProbe.httpGet.path, '/healthz');
  assert.ok(ctr.livenessProbe.tcpSocket);
  // The portal's service account is never the console's, and the portal never sees the console's state.
  assert.ok(!JSON.stringify(s).includes(STATE_SECRET) && !JSON.stringify(s).includes('aiup-console-env'));
});

test('the release render pins every image and leaves no placeholder, as release.yml checks it', async () => {
  const digest = `sha256:${'cd'.repeat(32)}`;
  const p = Bun.spawn(['sh', '-c', `sed "s|@IMAGE_DIGEST|:v9.9.9@${digest}|g" deploy/hosted.yaml`], { cwd: root, stdout: 'pipe' });
  const out = await new Response(p.stdout).text();
  assert.equal(await p.exited, 0);
  // The same check release.yml runs on the rendered file.
  const check = Bun.spawn(['sh', '-c', "grep -q '@IMAGE_DIGEST'"], { stdin: new Blob([out]) });
  assert.notEqual(await check.exited, 0, 'release.yml would refuse this file');
  const images = Bun.YAML.parse(out).filter(d => d.kind === 'Deployment').flatMap(d => d.spec.template.spec.containers.map(c => c.image));
  assert.deepEqual(images, Array(2).fill(`ghcr.io/paloaltonetworks/ai-user-portal:v9.9.9@${digest}`));
  const release = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  assert.ok(release.includes("grep -q '@IMAGE_DIGEST' dist/ai-user-portal-hosted.yaml"));
});
