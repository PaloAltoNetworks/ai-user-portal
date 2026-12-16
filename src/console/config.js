// The admin console's saved setup, and everything generated from it: the user portal's
// environment variables and its deployment files. Pure apart from loadConfig/saveConfig, so it is
// easy to test. The admin console (admin.js) is the only writer.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pkg from '../../package.json' with { type: 'json' };

// The image and binaries of the console's own version (release.yml tags each release v1.2.3 as well as
// latest), so a deploy file keeps running the version it was made with.
export const IMAGE = `ghcr.io/paloaltonetworks/ai-user-portal:v${pkg.version}`;
export const RELEASES = `https://github.com/PaloAltoNetworks/ai-user-portal/releases/download/v${pkg.version}`;
const NS = 'ai-user-portal';
export const DEFAULT_NAME = 'AI User Portal';
// The scope a token needs for AI Gateway's AI routes (chat completions, embeddings and the like).
export const JWT_SCOPE = 'completions.write';

export class ConfigError extends Error {}
// The user portal's sign-in lengths when SESSION_HOURS and SESSION_IDLE_MINUTES are not set.
export const SESSION_DEFAULTS = Object.freeze({ hours: 8, idleMinutes: 60, maxHours: 168, maxIdleMinutes: 1440 });
// How developers authenticate Claude Code against AI Gateway, configured in the admin console.
export const CLAUDE_CODE_AUTH_PATTERNS = Object.freeze(['api_key', 'jwt', 'oauth']);
export const CLAUDE_CODE_DEFAULTS = Object.freeze({
  enabled: false,
  authPattern: 'api_key',
  provider: '',
  model: '',
  apiKeyHelper: '',
  oauthIssuer: '',
  oauthClientId: '',
  oauthScopes: '',
});
const fail = msg => { throw new ConfigError(msg); };

export const defaultConfigPath = (env = process.env) => env.AIUP_CONFIG || path.join(os.homedir(), '.ai-user-portal', 'config.json');

// Releases before the rename kept the setup in ~/.ai-developer-portal. Moves it once, only when the new
// place has none. Returns { from, to } when it moved the file, else null.
export function moveOldConfig(home = os.homedir()) {
  const from = path.join(home, '.ai-developer-portal', 'config.json'), to = path.join(home, '.ai-user-portal', 'config.json');
  if (!fs.existsSync(from) || fs.existsSync(to)) return null;
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  try { fs.renameSync(from, to); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); fs.chmodSync(to, 0o600); fs.rmSync(from);
  }
  return { from, to };
}

export const emptyConfig = () => ({
  version: 1,
  scm: { clientId: '', clientSecret: '', tsgId: '' },
  gateway: { url: '', portalName: DEFAULT_NAME },
  // deliveryKey: the private half the user portal opens sealed key values with (seal.js). Made with the key admin.
  portal: { publicUrl: '', sessionSecret: '', deliveryKey: '' },
  // How long a sign-in to the user portal lasts (hours, at most a week), and after how many idle minutes it ends
  // (0: never). The user portal's own defaults; other values go to the deploy files.
  sessions: { hours: SESSION_DEFAULTS.hours, idleMinutes: SESSION_DEFAULTS.idleMinutes },
  // backchannelUrl: where the user portal's server reaches the provider when that differs from the issuer, such as an
  // in-cluster address next to a public one behind a sign-in gate. Browsers and issuer checks keep the issuer.
  sso: { issuer: '', clientId: '', clientSecret: '', emailClaim: 'email', backchannelUrl: '' },
  directory: {},
  // An optional second service account, a Superuser, that only the admin console holds: it makes, rotates and
  // deletes people's user keys. It never reaches the user portal's settings.
  keyAdmin: { clientId: '', clientSecret: '', tsgId: '' },
  // Service accounts the console made for the user portal that it no longer uses ({ id, name, clientId, tsgId, at }),
  // kept until Delete account or down deletes them, so no account the console made is ever forgotten.
  retired: [],
  // Service keys handed to people: the default-metadata keys that name a service key's owners, and what each
  // identifier in those values stands for (identifier → emails). An email in a value needs no entry.
  serviceKeys: { metadataKeys: [], owners: {} },
  // JWT: the identity provider whose public signing keys the console copied to AI Gateway (jwksUri, at), the
  // key IDs it copied (so Update and Turn off touch only those), and the scope the user portal asks for.
  // trusted: { issuer, by, at } when AI Gateway already took the sign-in provider's tokens without the console
  // (by its JWKS URL, or keys someone added), as setup last found. lead: what the user portal puts first, 'tokens'
  // (keys behind a link) or 'both'; null picks tokens when the trust was there already, both otherwise.
  jwt: { enabled: false, issuer: '', scope: JWT_SCOPE, jwksUri: '', kids: [], at: null, trusted: null, lead: null },
  // Demo mode: a Keycloak the console runs in Docker on this computer as the sign-in provider (demo-idp.js). Its
  // port, admin password and client secret, the people in it with their passwords, the sign-in settings it
  // replaced (put back when the admin goes back to their provider), and when it was last set up.
  demo: { port: null, adminPassword: '', clientSecret: '', people: [], ssoBefore: null, at: null },
  // What setup changed in the tenant (onboard.js), by ID, so later steps and Remove touch only those: the
  // directory it connected AI Gateway to, and the workspaces and mappings it made.
  // demo: the demo tenant's list of people (roster), the console's directory, the groups it made there, when it
  // last wrote to it (a full sync after that brings the changes in), and when the demo was built.
  onboard: { connected: null, at: null, created: { workspaces: [], mappings: [] }, demo: { roster: null, directoryId: null, groups: [], wroteAt: 0, at: null } },
  // Optional /v1/decisions model slug and gateway key for guided model selection, readiness checks and routing.
  // When unset or disabled, both apps fall back cleanly to deterministic local heuristics.
  decisions: { enabled: false, model: '', apiKey: '' },
  // Optional Claude Code authentication pattern shown on Getting started in the user portal.
  claudeCode: { ...CLAUDE_CODE_DEFAULTS },
  endpoints: {},
  steps: {},
  setupDone: false,
  deploy: { lastCheck: null },
  // Managed modes (the console writes the portal's settings Secret itself): what the portal runs now (live: revision,
  // label, at, by), and the last revision whose checks all passed (lastGood, with its settings, for rollback). Only the
  // revision labels ever reach a browser.
  publish: { live: null, lastGood: null },
  // Deploy to Kubernetes from this computer: the context and namespace last deployed to, and the replicas and ingress
  // class chosen. Names only; the kubeconfig itself is never saved.
  cluster: null,
});

// Missing file: an empty setup. Known sections are merged over the defaults, so an older file still loads.
export function loadConfig(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return emptyConfig(); throw e; }
  let saved;
  try { saved = JSON.parse(text); } catch { fail(`The config file at ${file} is not valid JSON. Fix it or delete it, then start again.`); }
  return normalizeConfig(saved);
}

// A saved setup, from a file or the hosted console's Secret, merged over the defaults so an older one still loads.
export function normalizeConfig(saved) {
  const cfg = emptyConfig();
  for (const [k, v] of Object.entries(saved || {})) {
    cfg[k] = v && typeof v === 'object' && !Array.isArray(v) && cfg[k] && typeof cfg[k] === 'object' ? { ...cfg[k], ...v } : v;
  }
  // The default name before the rename follows the product's new name.
  if (cfg.gateway?.portalName === 'AI Developer Portal') cfg.gateway.portalName = DEFAULT_NAME;
  // Before 1.5.0, setup had a Workspace access step that matched IdP groups to workspaces. People now see
  // only the workspaces they are a member of, so those settings go.
  delete cfg.access;
  if (cfg.sso) delete cfg.sso.groupsClaim;
  if (cfg.steps) delete cfg.steps.access;
  return cfg;
}

// The file holds secrets: the directory is 0700, the file 0600, and it is replaced in one rename so a
// crash never leaves half a file. The folder must be one that only this user can change: another user
// who can write there could plant the temp file or swap the config. The temp file has a random name
// and is created with O_EXCL, so the write never lands in a file or symlink someone else put there.
export function saveConfig(file, cfg) {
  const dir = path.dirname(path.resolve(file));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkPrivateDir(dir);
  writeAtomic(file, JSON.stringify(cfg, null, 2) + '\n', 0o600);
}

// Writes the file through a temp file with a random name, created with O_EXCL and the final mode, then one rename:
// the write never lands in a file or symlink someone else put there, and a crash never leaves half a file.
export function writeAtomic(file, content, mode = 0o600) {
  const dir = path.dirname(path.resolve(file));
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try { fs.writeFileSync(fd, content); fs.fchmodSync(fd, mode); } catch (e) {
    fs.closeSync(fd); fs.rmSync(tmp, { force: true }); throw e;
  }
  fs.closeSync(fd);
  fs.renameSync(tmp, file);
}

// Owned by this user and not writable by others. The default folder is tightened to 0700 if it was
// looser; a folder the admin chose is left alone and refused, since it may be shared on purpose.
// what/flag name the folder in the message: the config folder and --config, or the output folder and --out.
export function checkPrivateDir(dir, { what = 'config folder', flag = '--config' } = {}) {
  if (typeof process.getuid !== 'function') return;
  const st = fs.statSync(dir);
  if (st.uid !== process.getuid()) fail(`The ${what} ${dir} belongs to another user. Choose a folder in your home directory with ${flag}.`);
  if (st.mode & 0o022) {
    if (dir === path.dirname(defaultConfigPath({}))) fs.chmodSync(dir, 0o700);
    else fail(`Other users can write to the ${what} ${dir}, so the console will not save secrets there. Run chmod 700 on it, or choose a folder only you can write to with ${flag}.`);
  }
}

/* ── Validation (used by admin.js on everything the admin types) ── */

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
export const isLocalHost = hostname => LOCAL.has(hostname);

// Values end up in an env file (docker), single-quoted in a systemd EnvironmentFile and in a YAML
// Secret. A single quote or a line break would break the systemd file, so neither is allowed anywhere.
// Other control characters (NUL and the rest) have no place in a setting either.
export const envSafe = v => typeof v === 'string' && !/['\x00-\x08\x0a-\x1f\x7f]/.test(v);
export function text(v, label, { required = true, max = 2000 } = {}) {
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : v == null ? '' : fail(`${label} must be text.`);
  if (!s && required) fail(`${label} is required.`);
  if (!envSafe(s)) fail(`${label} cannot contain a single quote or a line break.`);
  if (s.length > max) fail(`${label} is too long.`);
  return s;
}

// https, or http for this machine only. Returns the URL without a trailing slash.
export function httpsUrl(v, label, example) {
  const s = text(v, label);
  let u;
  try { u = new URL(s); } catch { fail(`${label} is not a URL. Enter it in full, for example ${example}.`); }
  if (u.username || u.password) fail(`${label} cannot contain a user name or password.`);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && isLocalHost(u.hostname)))) {
    fail(`${label} must start with https:// (http:// is allowed only for localhost), for example ${example}.`);
  }
  return s.replace(/\/+$/, '');
}

// The address a server reaches the sign-in provider at instead of its issuer, such as
// http://keycloak.example.svc:8080/realms/example: https or http (an in-cluster address), with no user name,
// password, ? or #. Returns it without a trailing slash.
export function backchannelUrl(v, label, example) {
  const s = text(v, label);
  let u;
  try { u = new URL(s); } catch { fail(`${label} is not a URL. Enter it in full, for example ${example}.`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') fail(`${label} must start with https:// or http://, for example ${example}.`);
  if (u.username || u.password || u.search || u.hash || /[?#]/.test(s)) fail(`${label} cannot contain a user name, a password, a ? or a #.`);
  return s.replace(/\/+$/, '');
}

// An origin: scheme, host and optional port. No path, query or fragment; a trailing slash is dropped.
export function origin(v, label, example) {
  const s = httpsUrl(v, label, example);
  const u = new URL(s);
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash || s.endsWith('?') || s.endsWith('#')) {
    fail(`${label} must be the address alone, without a path, for example ${example}.`);
  }
  return u.origin;
}

// The path a portal is served under, from its address: '' at the root of its host, or segments such as /portal or
// /tools/ai, without a trailing slash. Null for a path a browser or a proxy could read two ways: empty, '.' or '..'
// segments, or anything outside letters, digits and - . _ ~.
export function basePathOf(url) {
  let p;
  try { p = new URL(url).pathname.replace(/\/+$/, ''); } catch { return null; }
  if (!p) return '';
  const parts = p.split('/').slice(1);
  return parts.every(s => /^[A-Za-z0-9._~-]{1,64}$/.test(s) && s !== '.' && s !== '..') && parts.length <= 8 ? p : null;
}

// The user portal's address: an origin, or an origin and the path a proxy serves it under, such as
// https://tools.example.com/portal. No query or fragment; a trailing slash is dropped.
export function portalAddress(v, label, example) {
  const s = httpsUrl(v, label, example);
  const u = new URL(s);
  if (u.search || u.hash || s.endsWith('?') || s.endsWith('#')) fail(`${label} cannot have a ? or # part, for example ${example}.`);
  const base = basePathOf(s);
  if (base === null) fail(`${label} can have a path made of letters, digits and - . _ ~ only, for example ${example}/portal.`);
  return u.origin + base;
}

// The user portal's address as the install declares it (AIUP_PORTAL_PUBLIC_URL), or '' when it is empty. Behind a
// proxy no user portal runs next to the console, so a loopback address is refused there.
export function installPortalAddress(v, { proxy = false } = {}) {
  if (!String(v ?? '').trim()) return '';
  const a = portalAddress(v, 'AIUP_PORTAL_PUBLIC_URL', 'https://tools.example.com');
  if (proxy && isLocalHost(new URL(a).hostname)) fail(`AIUP_PORTAL_PUBLIC_URL is ${a}, but no user portal runs next to a console behind a proxy. Set it to the address people open, such as https://tools.example.com/portal.`);
  return a;
}

export const isEmail = v => typeof v === 'string' && /^[^\s@'"<>,;]+@[^\s@'"<>,;]+\.[^\s@'"<>,;]+$/.test(v) && v.length <= 254;
export const isUserId = v => typeof v === 'string' && /^[^\s'"]{1,200}$/.test(v);

/* ── The user portal's environment ── */

const compact = o => JSON.stringify(o);
// Ordered, as they appear in every generated file. secret: masked in previews, kept out of logs.
export function configToEnv(cfg) {
  const e = [], add = (name, value, secret = false) => e.push({ name, value: value == null ? '' : String(value), secret });
  add('SCM_CLIENT_ID', cfg.scm.clientId);
  add('SCM_CLIENT_SECRET', cfg.scm.clientSecret, true);
  add('SCM_TSG_ID', cfg.scm.tsgId);
  add('GATEWAY_URL', cfg.gateway.url);
  add('PORTAL_NAME', cfg.gateway.portalName || DEFAULT_NAME);
  add('PUBLIC_URL', cfg.portal.publicUrl);
  add('SESSION_SECRET', cfg.portal.sessionSecret, true);
  const ses = cfg.sessions || {};
  if (ses.hours != null && ses.hours !== SESSION_DEFAULTS.hours) add('SESSION_HOURS', ses.hours);
  if (ses.idleMinutes != null && ses.idleMinutes !== SESSION_DEFAULTS.idleMinutes) add('SESSION_IDLE_MINUTES', ses.idleMinutes);
  add('OIDC_ISSUER', cfg.sso.issuer);
  if (cfg.sso.backchannelUrl) add('OIDC_BACKCHANNEL_URL', cfg.sso.backchannelUrl);
  add('OIDC_CLIENT_ID', cfg.sso.clientId);
  add('OIDC_CLIENT_SECRET', cfg.sso.clientSecret, true);
  if (cfg.sso.emailClaim && cfg.sso.emailClaim !== 'email') add('OIDC_EMAIL_CLAIM', cfg.sso.emailClaim);
  if (cfg.portal.deliveryKey) add('KEY_DELIVERY_KEY', cfg.portal.deliveryKey, true);
  if (Object.keys(cfg.directory || {}).length) add('USER_DIRECTORY', compact(cfg.directory));
  if (cfg.serviceKeys?.metadataKeys?.length) {
    add('SERVICE_KEY_METADATA', cfg.serviceKeys.metadataKeys.join(','));
    if (Object.keys(cfg.serviceKeys.owners || {}).length) add('SERVICE_KEY_OWNERS', compact(cfg.serviceKeys.owners));
  }
  // People get tokens in the user portal from the provider they sign in with, so only when AI Gateway takes that
  // provider's tokens. first: the portal leads with a token and keeps keys behind a link.
  if (jwtForPeople(cfg)) {
    add('JWT_AUTH', jwtLead(cfg) === 'tokens' ? 'first' : 'on');
    if (cfg.jwt.scope && cfg.jwt.scope !== JWT_SCOPE) add('JWT_SCOPES', cfg.jwt.scope);
  }
  if (cfg.decisions?.enabled && cfg.decisions.model && cfg.decisions.apiKey) {
    add('DECISIONS_ENABLED', 'on');
    add('DECISIONS_MODEL', cfg.decisions.model);
    add('DECISIONS_API_KEY', cfg.decisions.apiKey, true);
  }
  if (cfg.claudeCode?.enabled) {
    const cc = cfg.claudeCode;
    const pattern = CLAUDE_CODE_AUTH_PATTERNS.includes(cc.authPattern) ? cc.authPattern : 'api_key';
    add('CLAUDE_CODE_AUTH', pattern);
    if (cc.provider) add('CLAUDE_CODE_PROVIDER', cc.provider);
    if (cc.model) add('CLAUDE_CODE_MODEL', cc.model);
    if (pattern === 'jwt' && cc.apiKeyHelper) add('CLAUDE_CODE_API_KEY_HELPER', cc.apiKeyHelper);
    if (pattern === 'oauth') {
      if (cc.oauthIssuer) add('CLAUDE_CODE_OAUTH_ISSUER', cc.oauthIssuer);
      if (cc.oauthClientId) add('CLAUDE_CODE_OAUTH_CLIENT_ID', cc.oauthClientId);
      if (cc.oauthScopes) add('CLAUDE_CODE_OAUTH_SCOPES', cc.oauthScopes);
      if (cc.apiKeyHelper) add('CLAUDE_CODE_API_KEY_HELPER', cc.apiKeyHelper);
    }
  }
  const ep = cfg.endpoints || {};
  if (ep.authUrl) add('SCM_AUTH_URL', ep.authUrl);
  if (ep.controlUrl) add('AIGW_API_BASE_URL', ep.controlUrl);
  if (ep.workspaceUrl) add('WORKSPACE_API_URL', ep.workspaceUrl);
  add('NODE_ENV', 'production');
  return e;
}

// Whether AI Gateway takes tokens from the sign-in provider: the console copied its keys, or it trusted them already.
const consoleJwt = cfg => !!(cfg.jwt?.enabled && cfg.sso?.issuer && cfg.jwt.issuer === cfg.sso.issuer);
export const outsideJwt = cfg => !!(cfg.sso?.issuer && cfg.jwt?.trusted?.issuer === cfg.sso.issuer);
export const jwtForPeople = cfg => consoleJwt(cfg) || outsideJwt(cfg);
export const JWT_LEADS = ['tokens', 'both'];
export const jwtLead = cfg => (!jwtForPeople(cfg) ? null : JWT_LEADS.includes(cfg.jwt.lead) ? cfg.jwt.lead : outsideJwt(cfg) ? 'tokens' : 'both');

// The settings a managed portal reads from its file (portal-config.js): the same variables, without NODE_ENV,
// which the portal sets itself in file mode, and without empty ones.
export const portalSettings = cfg => Object.fromEntries(configToEnv(cfg).filter(v => v.name !== 'NODE_ENV' && v.value !== '').map(v => [v.name, v.value]));

// The same, as an env object for createApp(). Unset values are left out, as they would be in a real environment.
export const envObject = cfg => Object.fromEntries(configToEnv(cfg).filter(v => v.value !== '').map(v => [v.name, v.value]));

/* ── Deployment files ── */

const yamlStr = v => JSON.stringify(String(v));   // JSON strings are valid YAML double-quoted scalars
const hostOf = cfg => { try { return new URL(cfg.portal.publicUrl).hostname; } catch { return 'portal.example.com'; } };
// An Ingress host must be a DNS name: Kubernetes rejects an IP address, and localhost means nothing in a cluster.
const ingressHost = host => !(net.isIP(host.replace(/^\[|\]$/g, '')) || host === 'localhost');
const int = (v, def, lo, hi, label) => {
  const n = v == null || v === '' ? def : Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) fail(`${label} must be a whole number from ${lo} to ${hi}.`);
  return n;
};

function assertEnvSafe(env) {
  for (const { name, value } of env) if (!envSafe(value)) fail(`${name} contains a single quote or a line break, which the generated files cannot hold. Change it in setup.`);
}

const header = lines => lines.map(l => `# ${l}`).join('\n') + '\n';

function dockerEnv(env) {
  // docker --env-file takes each value literally, quotes included, so nothing is quoted.
  return header(['AI User Portal settings, generated by the admin console.', 'Keep this file private: it holds secrets.'])
    + env.map(v => `${v.name}=${v.value}`).join('\n') + '\n';
}

function systemdEnv(env) {
  // systemd's EnvironmentFile keeps single-quoted values as they are (no escapes, no expansion).
  return header(['AI User Portal settings, generated by the admin console.', 'Keep this file private: it holds secrets. Install it with mode 600.'])
    + env.map(v => `${v.name}='${v.value}'`).join('\n') + '\n';
}

function kubernetes(cfg, env, replicas) {
  const host = hostOf(cfg), named = ingressHost(host);
  return `${header(['AI User Portal on Kubernetes, generated by the admin console.', 'The Secret holds credentials: keep this file private and out of version control.'])}apiVersion: v1
kind: Namespace
metadata:
  name: ${NS}
---
apiVersion: v1
kind: Secret
metadata:
  name: ${NS}
  namespace: ${NS}
type: Opaque
stringData:
${env.map(v => `  ${v.name}: ${yamlStr(v.value)}`).join('\n')}
---
# Show key opens each key's value once. The portal records what it has shown in this ConfigMap, so every
# replica knows. Do not delete it: keys shown before would show again. The portal adds its data itself.
apiVersion: v1
kind: ConfigMap
metadata:
  name: ${NS}-reveals
  namespace: ${NS}
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${NS}
  namespace: ${NS}
---
# The portal may read and update that one ConfigMap, and nothing else in the cluster.
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: ${NS}-reveals
  namespace: ${NS}
rules:
  - apiGroups: [""]
    resources: ["configmaps"]
    resourceNames: ["${NS}-reveals"]
    verbs: ["get", "update"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ${NS}-reveals
  namespace: ${NS}
subjects:
  - kind: ServiceAccount
    name: ${NS}
    namespace: ${NS}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ${NS}-reveals
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${NS}
  namespace: ${NS}
  labels:
    app: ${NS}
spec:
  replicas: ${replicas}
  selector:
    matchLabels:
      app: ${NS}
  template:
    metadata:
      labels:
        app: ${NS}
    spec:
      serviceAccountName: ${NS}
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: portal
          image: ${IMAGE}
          ports:
            - name: http
              containerPort: 3000
          envFrom:
            - secretRef:
                name: ${NS}
          env:
            - name: REVEAL_STORE
              value: kubernetes
          # Kubernetes stops routing to the pod while it sleeps; then the portal finishes open requests (up to 10 s).
          lifecycle:
            preStop:
              exec:
                command: ["sleep", "5"]
          readinessProbe:
            httpGet:
              path: /healthz
              port: 3000
            periodSeconds: 10
          livenessProbe:
            httpGet:
              path: /healthz
              port: 3000
            initialDelaySeconds: 10
            periodSeconds: 20
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              cpu: 500m
              memory: 256Mi
---
apiVersion: v1
kind: Service
metadata:
  name: ${NS}
  namespace: ${NS}
spec:
  type: ClusterIP
  selector:
    app: ${NS}
  ports:
    - name: http
      port: 80
      targetPort: 3000
---
# An ingress controller handles this Ingress only if it names the controller's class, or if the cluster
# has a default IngressClass. Run kubectl get ingressclass -o yaml. If no class has the annotation
# ingressclass.kubernetes.io/is-default-class: "true", uncomment ingressClassName below and set it to
# your controller's class (NAME in kubectl get ingressclass).${named ? `
# The TLS certificate goes in the Secret ${NS}-tls (cert-manager can create it).` : `
# The user portal address (${host}) is not a DNS name, and an Ingress host must be one, so this
# Ingress has no host and no TLS section. Change the address in setup to a DNS name to get both.`}
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: ${NS}
  namespace: ${NS}
spec:
  # ingressClassName: nginx${named ? `
  tls:
    - hosts:
        - "${host}"
      secretName: ${NS}-tls` : ''}
  rules:
    - ${named ? `host: "${host}"
      http` : 'http'}:
        paths:
          - path: ${basePathOf(cfg.portal.publicUrl) || '/'}
            pathType: Prefix
            backend:
              service:
                name: ${NS}
                port:
                  number: 80
`;
}

const SERVICE = `[Unit]
Description=AI User Portal
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/${NS}/portal.env
Environment=PORT=3000
ExecStart=/usr/local/bin/${NS}
DynamicUser=yes
# Where the portal records which key values it has shown (Show key opens each once). Kept across restarts.
StateDirectory=${NS}
StateDirectoryMode=0700
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
`;

function scale(min, max, cpu) {
  const hpa = `${header(['Autoscaling for the AI User Portal, generated by the admin console.'])}apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: ${NS}
  namespace: ${NS}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: ${NS}
  minReplicas: ${min}
  maxReplicas: ${max}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: ${cpu}
`;
  const pdb = `${header(['Keeps at least one portal replica running during node drains and upgrades.'])}apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: ${NS}
  namespace: ${NS}
spec:
  minAvailable: 1
  selector:
    matchLabels:
      app: ${NS}
`;
  return { hpa, pdb };
}

// target: 'docker' | 'kubernetes' | 'linux' | 'scale'. Returns { files:[{name, content, secret}], commands:[{label, command}] }.
export function deployFiles(cfg, target, opts = {}) {
  const env = configToEnv(cfg);
  if (target === 'docker') {
    assertEnvSafe(env);
    return {
      files: [{ name: 'portal.env', content: dockerEnv(env), secret: true }],
      // The volume keeps the record of which key values were shown (Show key opens each once) across upgrades.
      commands: [{ label: 'Start the user portal', command: `docker run -d --name ${NS} --restart unless-stopped -p 3000:3000 --env-file portal.env -v ${NS}:/var/lib/${NS} -e STATE_DIR=/var/lib/${NS} ${IMAGE}` }],
    };
  }
  if (target === 'kubernetes') {
    const replicas = int(opts.replicas, 2, 1, 50, 'Replicas');
    return {
      files: [{ name: 'portal.yaml', content: kubernetes(cfg, env, replicas), secret: true }],
      commands: [
        { label: 'Create the namespace, Secret, Deployment, Service and Ingress', command: 'kubectl apply -f portal.yaml' },
        { label: 'Wait for the portal to start', command: `kubectl -n ${NS} rollout status deploy/${NS}` },
      ],
    };
  }
  if (target === 'linux') {
    assertEnvSafe(env);
    // Download next to the files, check it against SHA256SUMS, then install. install replaces the file
    // (new inode), which also works while the old binary runs; writing over it in place fails with ETXTBSY.
    const get = arch => `curl -fsSL -O ${RELEASES}/${NS}-linux-${arch} -O ${RELEASES}/SHA256SUMS && grep ' ${NS}-linux-${arch}$' SHA256SUMS | sha256sum -c - && sudo install -m 755 ${NS}-linux-${arch} /usr/local/bin/${NS}`;
    return {
      files: [
        { name: 'portal.env', content: systemdEnv(env), secret: true },
        { name: `${NS}.service`, content: SERVICE, secret: false },
      ],
      commands: [
        { label: 'Download, verify and install the binary (x86-64 server)', command: get('x64') },
        { label: 'Download, verify and install the binary (ARM64 server)', command: get('arm64') },
        // install creates the file with mode 600, so the secrets are never readable by others, even briefly.
        { label: 'Install the settings file, readable only by root', command: `sudo install -d -m 700 /etc/${NS} && sudo install -m 600 portal.env /etc/${NS}/portal.env` },
        { label: 'Install and start the service', command: `sudo install -m 644 ${NS}.service /etc/systemd/system/${NS}.service && sudo systemctl daemon-reload && sudo systemctl enable --now ${NS}` },
        { label: 'Check that it is running', command: `systemctl status ${NS}` },
      ],
    };
  }
  if (target === 'scale') {
    const min = int(opts.min, 2, 1, 50, 'Minimum replicas');
    const max = int(opts.max, 6, 1, 100, 'Maximum replicas');
    const cpu = int(opts.cpu, 70, 10, 95, 'CPU target');
    if (max < min) fail('Maximum replicas must be at least the minimum.');
    const { hpa, pdb } = scale(min, max, cpu);
    return {
      files: [{ name: 'hpa.yaml', content: hpa, secret: false }, { name: 'pdb.yaml', content: pdb, secret: false }],
      commands: [{ label: 'Apply the autoscaler and disruption budget', command: 'kubectl apply -f hpa.yaml -f pdb.yaml' }],
    };
  }
  fail('Choose docker, kubernetes, linux or scale.');
}
