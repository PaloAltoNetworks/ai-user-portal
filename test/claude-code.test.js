// Claude Code authentication pattern configuration: schema, env/deploy generation, config-file allowlist,
// admin console Settings API, and user portal /api/me payload + validation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  emptyConfig, normalizeConfig, configToEnv, envObject, portalSettings, deployFiles, saveConfig, loadConfig,
  CLAUDE_CODE_AUTH_PATTERNS, CLAUDE_CODE_DEFAULTS,
} from '../src/console/config.js';
import { parseConfigFile, CONFIG_KEYS } from '../src/shared/portal-config.js';
import { createAdminConsole } from '../src/console/admin.js';
import { createApp } from '../src/portal/server.js';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';

const full = (over = {}) => {
  const c = emptyConfig();
  Object.assign(c.scm, { clientId: 'portal@1000000001.iam.panserviceaccount.com', clientSecret: 'test-scm-secret-123456', tsgId: '1000000001' });
  Object.assign(c.gateway, { url: 'https://gateway.example.com/v1', portalName: 'Acme AI Portal' });
  Object.assign(c.portal, { publicUrl: 'https://portal.example.com', sessionSecret: 's'.repeat(64) });
  Object.assign(c.sso, { issuer: 'https://login.example.com', clientId: 'portal-app', clientSecret: 'test-sso-secret-123456' });
  return Object.assign(c, over);
};
const envMap = cfg => Object.fromEntries(configToEnv(cfg).map(e => [e.name, e]));

/* ── 1. Schema, configToEnv & deployFiles ── */

test('emptyConfig and normalizeConfig provide Claude Code defaults and handle older/partial configs', () => {
  assert.deepEqual(CLAUDE_CODE_AUTH_PATTERNS, ['api_key', 'jwt', 'oauth']);
  const c = emptyConfig();
  assert.deepEqual(c.claudeCode, CLAUDE_CODE_DEFAULTS);
  assert.equal(c.claudeCode.enabled, false);
  assert.equal(c.claudeCode.authPattern, 'api_key');

  const older = normalizeConfig({ version: 1, scm: { clientId: 'a' } });
  assert.deepEqual(older.claudeCode, CLAUDE_CODE_DEFAULTS);

  const partial = normalizeConfig({ version: 1, claudeCode: { enabled: true, authPattern: 'jwt', model: 'claude-sonnet-4-20250514' } });
  assert.deepEqual(partial.claudeCode, {
    ...CLAUDE_CODE_DEFAULTS,
    enabled: true,
    authPattern: 'jwt',
    model: 'claude-sonnet-4-20250514',
  });
});

test('configToEnv omits all CLAUDE_CODE_* vars when disabled', () => {
  const c = full({
    claudeCode: {
      enabled: false,
      authPattern: 'oauth',
      provider: '@anthropic-prod',
      model: 'claude-sonnet-4-20250514',
      apiKeyHelper: '~/.local/bin/get-token.sh',
      oauthIssuer: 'https://idp.example.com',
      oauthClientId: 'claude-cli',
      oauthScopes: 'openid completions.write',
    },
  });
  const names = configToEnv(c).map(e => e.name);
  for (const n of names) assert.ok(!n.startsWith('CLAUDE_CODE_'), `unexpected ${n}`);
});

test('configToEnv emits exact vars for api_key, jwt, and oauth patterns and omits empty ones', () => {
  const apiKey = envMap(full({
    claudeCode: {
      ...CLAUDE_CODE_DEFAULTS,
      enabled: true,
      authPattern: 'api_key',
      provider: '@anthropic-prod',
      model: 'claude-sonnet-4-20250514',
      // Pattern-specific fields for other patterns must not be emitted
      apiKeyHelper: '~/.local/bin/ignored.sh',
      oauthIssuer: 'https://idp.example.com',
      oauthClientId: 'ignored-client',
      oauthScopes: 'openid',
    },
  }));
  assert.equal(apiKey.CLAUDE_CODE_AUTH.value, 'api_key');
  assert.equal(apiKey.CLAUDE_CODE_AUTH.secret, false);
  assert.equal(apiKey.CLAUDE_CODE_PROVIDER.value, '@anthropic-prod');
  assert.equal(apiKey.CLAUDE_CODE_MODEL.value, 'claude-sonnet-4-20250514');
  assert.equal(apiKey.CLAUDE_CODE_API_KEY_HELPER, undefined);
  assert.equal(apiKey.CLAUDE_CODE_OAUTH_ISSUER, undefined);
  assert.equal(apiKey.CLAUDE_CODE_OAUTH_CLIENT_ID, undefined);
  assert.equal(apiKey.CLAUDE_CODE_OAUTH_SCOPES, undefined);

  const jwt = envMap(full({
    claudeCode: {
      ...CLAUDE_CODE_DEFAULTS,
      enabled: true,
      authPattern: 'jwt',
      apiKeyHelper: '~/.local/bin/get-aigw-token.sh',
      oauthIssuer: 'https://idp.example.com',
    },
  }));
  assert.equal(jwt.CLAUDE_CODE_AUTH.value, 'jwt');
  assert.equal(jwt.CLAUDE_CODE_PROVIDER, undefined);
  assert.equal(jwt.CLAUDE_CODE_MODEL, undefined);
  assert.equal(jwt.CLAUDE_CODE_API_KEY_HELPER.value, '~/.local/bin/get-aigw-token.sh');
  assert.equal(jwt.CLAUDE_CODE_OAUTH_ISSUER, undefined);

  const oauth = envMap(full({
    claudeCode: {
      ...CLAUDE_CODE_DEFAULTS,
      enabled: true,
      authPattern: 'oauth',
      provider: 'anthropic',
      model: 'claude-opus-4-1',
      apiKeyHelper: '~/.local/bin/sso-exchange.sh',
      oauthIssuer: 'https://sso.example.com/realms/dev',
      oauthClientId: 'claude-code-cli',
      oauthScopes: 'openid completions.write',
    },
  }));
  assert.equal(oauth.CLAUDE_CODE_AUTH.value, 'oauth');
  assert.equal(oauth.CLAUDE_CODE_PROVIDER.value, 'anthropic');
  assert.equal(oauth.CLAUDE_CODE_MODEL.value, 'claude-opus-4-1');
  assert.equal(oauth.CLAUDE_CODE_API_KEY_HELPER.value, '~/.local/bin/sso-exchange.sh');
  assert.equal(oauth.CLAUDE_CODE_OAUTH_ISSUER.value, 'https://sso.example.com/realms/dev');
  assert.equal(oauth.CLAUDE_CODE_OAUTH_CLIENT_ID.value, 'claude-code-cli');
  assert.equal(oauth.CLAUDE_CODE_OAUTH_SCOPES.value, 'openid completions.write');

  // Empty optional fields in oauth are omitted
  const oauthMinimal = envMap(full({
    claudeCode: { ...CLAUDE_CODE_DEFAULTS, enabled: true, authPattern: 'oauth' },
  }));
  assert.equal(oauthMinimal.CLAUDE_CODE_AUTH.value, 'oauth');
  assert.equal(oauthMinimal.CLAUDE_CODE_OAUTH_ISSUER, undefined);
  assert.equal(oauthMinimal.CLAUDE_CODE_OAUTH_CLIENT_ID, undefined);
  assert.equal(oauthMinimal.CLAUDE_CODE_OAUTH_SCOPES, undefined);
  assert.equal(oauthMinimal.CLAUDE_CODE_API_KEY_HELPER, undefined);
});

test('deployFiles includes CLAUDE_CODE_* in docker, kubernetes, and linux outputs when enabled', () => {
  const c = full({
    claudeCode: {
      ...CLAUDE_CODE_DEFAULTS,
      enabled: true,
      authPattern: 'oauth',
      provider: '@anthropic-prod',
      model: 'claude-sonnet-4-20250514',
      oauthIssuer: 'https://sso.example.com',
      oauthClientId: 'claude-cli',
      oauthScopes: 'openid completions.write',
    },
  });
  const docker = deployFiles(c, 'docker').files[0].content;
  assert.match(docker, /^CLAUDE_CODE_AUTH=oauth$/m);
  assert.match(docker, /^CLAUDE_CODE_PROVIDER=@anthropic-prod$/m);
  assert.match(docker, /^CLAUDE_CODE_OAUTH_ISSUER=https:\/\/sso\.example\.com$/m);

  const k8s = deployFiles(c, 'kubernetes').files[0].content;
  assert.match(k8s, /CLAUDE_CODE_AUTH: "oauth"/);
  assert.match(k8s, /CLAUDE_CODE_OAUTH_CLIENT_ID: "claude-cli"/);

  const linux = deployFiles(c, 'linux').files[0].content;
  assert.match(linux, /^CLAUDE_CODE_AUTH='oauth'$/m);
  assert.match(linux, /^CLAUDE_CODE_OAUTH_SCOPES='openid completions\.write'$/m);
});

/* ── 2. portal-config.js allowlist & URL validation ── */

test('parseConfigFile allows CLAUDE_CODE_* keys and validates CLAUDE_CODE_OAUTH_ISSUER URL', () => {
  for (const k of [
    'CLAUDE_CODE_AUTH', 'CLAUDE_CODE_PROVIDER', 'CLAUDE_CODE_MODEL',
    'CLAUDE_CODE_API_KEY_HELPER', 'CLAUDE_CODE_OAUTH_ISSUER',
    'CLAUDE_CODE_OAUTH_CLIENT_ID', 'CLAUDE_CODE_OAUTH_SCOPES',
  ]) {
    assert.ok(CONFIG_KEYS.includes(k), `${k} missing from CONFIG_KEYS`);
  }

  const baseSettings = portalSettings(full({
    claudeCode: {
      ...CLAUDE_CODE_DEFAULTS,
      enabled: true,
      authPattern: 'oauth',
      provider: '@anthropic-prod',
      model: 'claude-sonnet-4-20250514',
      apiKeyHelper: '~/.local/bin/get-token.sh',
      oauthIssuer: 'https://sso.example.com/realms/dev',
      oauthClientId: 'claude-cli',
      oauthScopes: 'openid completions.write',
    },
  }));
  const parsed = parseConfigFile(JSON.stringify({ revision: 1, settings: baseSettings }));
  assert.equal(parsed.settings.CLAUDE_CODE_AUTH, 'oauth');
  assert.equal(parsed.settings.CLAUDE_CODE_OAUTH_ISSUER, 'https://sso.example.com/realms/dev');

  // Non-HTTPS issuer rejected
  assert.throws(
    () => parseConfigFile(JSON.stringify({ revision: 1, settings: { ...baseSettings, CLAUDE_CODE_OAUTH_ISSUER: 'http://sso.example.com' } })),
    /CLAUDE_CODE_OAUTH_ISSUER must start with https:\/\//,
  );
  // Loopback http rejected without allowHttp, accepted with allowHttp
  assert.throws(
    () => parseConfigFile(JSON.stringify({ revision: 1, settings: { ...baseSettings, CLAUDE_CODE_OAUTH_ISSUER: 'http://localhost:8180/realms/demo' } })),
    /CLAUDE_CODE_OAUTH_ISSUER must start with https:\/\//,
  );
  assert.ok(parseConfigFile(
    JSON.stringify({ revision: 1, settings: { ...baseSettings, CLAUDE_CODE_OAUTH_ISSUER: 'http://localhost:8180/realms/demo' } }),
    { allowHttp: true },
  ));
  // Userinfo rejected
  assert.throws(
    () => parseConfigFile(JSON.stringify({ revision: 1, settings: { ...baseSettings, CLAUDE_CODE_OAUTH_ISSUER: 'https://u:p@sso.example.com' } })),
    /CLAUDE_CODE_OAUTH_ISSUER cannot contain a user name/,
  );
});

/* ── 3. Admin console POST /api/settings/claude-code & GET /api/setup ── */

let mock, idp, dir, configPath, consoleBase, consoleAuth;
const servers = [];
const TOKEN = 'test-claude-code-admin-token-0123456789abcdef012345';
const SECRET = 'test-secret-test-secret-test-secret';

const listen = async (server, host = '127.0.0.1') => {
  await new Promise(r => server.listen(0, host, r));
  servers.push(server);
  return server.address().port;
};

const adminApi = async (method, p, body) => {
  const r = await fetch(consoleBase + p, {
    method,
    headers: { authorization: consoleAuth, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-cc-'));
  configPath = path.join(dir, 'config.json');
  const seed = full({
    setupDone: true,
    steps: { scm: '2026-01-01T00:00:00Z', gateway: '2026-01-01T00:00:00Z', sso: '2026-01-01T00:00:00Z' },
    endpoints: { authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL },
  });
  saveConfig(configPath, seed);
  const srv = createAdminConsole({ configPath, token: TOKEN });
  const port = await listen(srv, '127.0.0.1');
  consoleBase = `http://127.0.0.1:${port}`;
  const sess = await fetch(`${consoleBase}/api/session`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: TOKEN }),
  });
  consoleAuth = `Bearer ${(await sess.json()).session}`;
});

after(async () => {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
  await idp.close();
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('GET /api/setup exposes claudeCode defaults and POST /api/settings/claude-code persists all 3 patterns', async () => {
  const initial = await adminApi('GET', '/api/setup');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body.values.claudeCode, CLAUDE_CODE_DEFAULTS);

  // Save api_key pattern
  const r1 = await adminApi('POST', '/api/settings/claude-code', {
    enabled: true,
    authPattern: 'api_key',
    provider: '@anthropic-prod',
    model: 'claude-sonnet-4-20250514',
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.ok, true);
  assert.equal(r1.body.claudeCode.authPattern, 'api_key');
  assert.equal(r1.body.claudeCode.provider, '@anthropic-prod');
  assert.equal(r1.body.claudeCode.model, 'claude-sonnet-4-20250514');

  // Save jwt pattern with apiKeyHelper
  const r2 = await adminApi('POST', '/api/settings/claude-code', {
    enabled: true,
    authPattern: 'jwt',
    apiKeyHelper: '~/.local/bin/get-aigw-token.sh',
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.claudeCode.authPattern, 'jwt');
  assert.equal(r2.body.claudeCode.apiKeyHelper, '~/.local/bin/get-aigw-token.sh');

  // Save oauth pattern and verify round-trip into configToEnv and /api/setup
  const r3 = await adminApi('POST', '/api/settings/claude-code', {
    enabled: true,
    authPattern: 'oauth',
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    oauthIssuer: 'https://sso.example.com/realms/dev/',
    oauthClientId: 'claude-code-cli',
    oauthScopes: 'openid completions.write',
    apiKeyHelper: '~/.local/bin/sso-token.sh',
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.claudeCode.oauthIssuer, 'https://sso.example.com/realms/dev');

  const afterSave = await adminApi('GET', '/api/setup');
  assert.deepEqual(afterSave.body.values.claudeCode, r3.body.claudeCode);

  const onDisk = loadConfig(configPath);
  const env = envObject(onDisk);
  assert.equal(env.CLAUDE_CODE_AUTH, 'oauth');
  assert.equal(env.CLAUDE_CODE_PROVIDER, 'anthropic');
  assert.equal(env.CLAUDE_CODE_MODEL, 'claude-sonnet-4-20250514');
  assert.equal(env.CLAUDE_CODE_OAUTH_ISSUER, 'https://sso.example.com/realms/dev');
  assert.equal(env.CLAUDE_CODE_OAUTH_CLIENT_ID, 'claude-code-cli');
  assert.equal(env.CLAUDE_CODE_OAUTH_SCOPES, 'openid completions.write');
  assert.equal(env.CLAUDE_CODE_API_KEY_HELPER, '~/.local/bin/sso-token.sh');

  // Switching from oauth to api_key ignores and clears stale/invalid hidden fields
  const rSwitchApiKey = await adminApi('POST', '/api/settings/claude-code', {
    enabled: true,
    authPattern: 'api_key',
    provider: '@anthropic-prod',
    model: 'claude-sonnet-4-20250514',
    apiKeyHelper: "echo 'stale-invalid'",
    oauthIssuer: 'http://stale-invalid',
    oauthClientId: 'stale-client',
    oauthScopes: 'bad  scopes',
  });
  assert.equal(rSwitchApiKey.status, 200);
  assert.equal(rSwitchApiKey.body.claudeCode.authPattern, 'api_key');
  assert.equal(rSwitchApiKey.body.claudeCode.apiKeyHelper, '');
  assert.equal(rSwitchApiKey.body.claudeCode.oauthIssuer, '');
  assert.equal(rSwitchApiKey.body.claudeCode.oauthClientId, '');
  assert.equal(rSwitchApiKey.body.claudeCode.oauthScopes, '');

  // Disable resets to defaults and omits env vars
  const rOff = await adminApi('POST', '/api/settings/claude-code', { enabled: false });
  assert.equal(rOff.status, 200);
  assert.deepEqual(rOff.body.claudeCode, CLAUDE_CODE_DEFAULTS);
  assert.equal(envObject(loadConfig(configPath)).CLAUDE_CODE_AUTH, undefined);
});

test('POST /api/settings/claude-code rejects invalid inputs without modifying saved config', async () => {
  const beforeFile = fs.readFileSync(configPath, 'utf8');
  const badCases = [
    [{ enabled: true, authPattern: 'basic' }, /api_key, jwt or oauth/],
    [{ enabled: true, authPattern: 'api_key', provider: 'bad provider' }, /Provider slug cannot contain spaces or quotes/],
    [{ enabled: true, authPattern: 'api_key', provider: 'bad"quote' }, /Provider slug cannot contain spaces or quotes/],
    [{ enabled: true, authPattern: 'api_key', model: 'bad model' }, /Default model cannot contain spaces or quotes/],
    [{ enabled: true, authPattern: 'jwt', apiKeyHelper: "echo 'nope'" }, /cannot contain a single quote/],
    [{ enabled: true, authPattern: 'oauth', oauthIssuer: 'http://sso.example.com' }, /must start with https:\/\//],
    [{ enabled: true, authPattern: 'oauth', oauthIssuer: 'not-a-url' }, /is not a URL/],
    [{ enabled: true, authPattern: 'oauth', oauthScopes: 'openid  extra-space' }, /OAuth scopes/],
    [{ enabled: true, authPattern: 'oauth', oauthScopes: 'openid "bad"' }, /OAuth scopes/],
  ];
  for (const [payload, re] of badCases) {
    const r = await adminApi('POST', '/api/settings/claude-code', payload);
    assert.equal(r.status, 400, JSON.stringify(payload));
    assert.match(r.body.error, re);
  }
  assert.equal(fs.readFileSync(configPath, 'utf8'), beforeFile);
});

/* ── 4. Portal createApp validation & GET /api/me config.claudeCode ── */

async function startPortalAndMe(extraEnv = {}) {
  const server = createApp({
    ...mock.env,
    GATEWAY_URL: 'https://gateway.example.com/v1',
    SESSION_SECRET: SECRET,
    DEV_LOGIN_EMAIL: 'diane.kowalski@example.com',
    ...extraEnv,
  });
  const port = await listen(server, '127.0.0.1');
  const base = `http://localhost:${port}`;
  const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const r = await fetch(`${base}/api/me`, { headers: { cookie } });
  return { status: r.status, body: await r.json() };
}

test('createApp rejects invalid CLAUDE_CODE_AUTH and invalid CLAUDE_CODE_OAUTH_ISSUER', () => {
  const baseEnv = {
    ...mock.env,
    GATEWAY_URL: 'https://gateway.example.com/v1',
    SESSION_SECRET: SECRET,
    DEV_LOGIN_EMAIL: 'diane.kowalski@example.com',
  };
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'invalid' }), /CLAUDE_CODE_AUTH must be api_key, jwt, oauth or off/);
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'oauth', CLAUDE_CODE_OAUTH_ISSUER: 'http://sso.example.com' }), /CLAUDE_CODE_OAUTH_ISSUER must be an https:\/\//);
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'oauth', CLAUDE_CODE_OAUTH_ISSUER: 'not-a-url' }), /CLAUDE_CODE_OAUTH_ISSUER must be an https:\/\//);
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'oauth', CLAUDE_CODE_OAUTH_ISSUER: 'https://u:p@sso.example.com' }), /CLAUDE_CODE_OAUTH_ISSUER must be an https:\/\//);
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'oauth', CLAUDE_CODE_OAUTH_SCOPES: 'openid  extra-space' }), /CLAUDE_CODE_OAUTH_SCOPES must be scope names split by single spaces/);
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'oauth', CLAUDE_CODE_OAUTH_SCOPES: 'openid\nwrite' }), /CLAUDE_CODE_OAUTH_SCOPES must be scope names split by single spaces/);
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'api_key', CLAUDE_CODE_PROVIDER: 'bad provider' }), /CLAUDE_CODE_PROVIDER cannot contain whitespace/);
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'api_key', CLAUDE_CODE_PROVIDER: 'bad\nprovider' }), /CLAUDE_CODE_PROVIDER cannot contain whitespace/);
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'api_key', CLAUDE_CODE_MODEL: 'bad model' }), /CLAUDE_CODE_MODEL cannot contain whitespace/);
  assert.throws(() => createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'api_key', CLAUDE_CODE_MODEL: 'bad\nmodel' }), /CLAUDE_CODE_MODEL cannot contain whitespace/);
  // Loopback http issuer is allowed for local dev
  assert.ok(createApp({ ...baseEnv, CLAUDE_CODE_AUTH: 'oauth', CLAUDE_CODE_OAUTH_ISSUER: 'http://localhost:8180/realms/demo' }));
});

test('GET /api/me omits config.claudeCode when unset or off', async () => {
  const rUnset = await startPortalAndMe();
  assert.equal(rUnset.status, 200);
  assert.equal(rUnset.body.config.claudeCode, undefined);

  const rOff = await startPortalAndMe({ CLAUDE_CODE_AUTH: 'off' });
  assert.equal(rOff.status, 200);
  assert.equal(rOff.body.config.claudeCode, undefined);
});

test('GET /api/me serves config.claudeCode for api_key, jwt, and oauth (with baseUrl /v1 strip & OIDC_ISSUER fallback)', async () => {
  const rApiKey = await startPortalAndMe({
    GATEWAY_URL: 'https://gateway.example.com/v1/',
    CLAUDE_CODE_AUTH: 'api_key',
    CLAUDE_CODE_PROVIDER: '@anthropic-prod',
    CLAUDE_CODE_MODEL: 'claude-sonnet-4-20250514',
    CLAUDE_CODE_API_KEY_HELPER: '~/.local/bin/ignored-for-api-key.sh',
  });
  assert.equal(rApiKey.status, 200);
  assert.deepEqual(rApiKey.body.config.claudeCode, {
    authPattern: 'api_key',
    baseUrl: 'https://gateway.example.com',
    provider: '@anthropic-prod',
    model: 'claude-sonnet-4-20250514',
    apiKeyHelper: null,
    oauth: null,
  });

  const rJwt = await startPortalAndMe({
    GATEWAY_URL: 'https://gateway.example.com/custom',
    CLAUDE_CODE_AUTH: 'jwt',
    CLAUDE_CODE_API_KEY_HELPER: '~/.local/bin/get-aigw-token.sh',
  });
  assert.equal(rJwt.status, 200);
  assert.deepEqual(rJwt.body.config.claudeCode, {
    authPattern: 'jwt',
    baseUrl: 'https://gateway.example.com/custom',
    provider: null,
    model: null,
    apiKeyHelper: '~/.local/bin/get-aigw-token.sh',
    oauth: null,
  });

  // OAuth with explicit issuer
  const rOauthExplicit = await startPortalAndMe({
    CLAUDE_CODE_AUTH: 'oauth',
    CLAUDE_CODE_OAUTH_ISSUER: 'https://sso.example.com/realms/dev/',
    CLAUDE_CODE_OAUTH_CLIENT_ID: 'claude-cli',
    CLAUDE_CODE_OAUTH_SCOPES: 'openid completions.write',
    CLAUDE_CODE_API_KEY_HELPER: '~/.local/bin/sso-helper.sh',
  });
  assert.equal(rOauthExplicit.status, 200);
  assert.deepEqual(rOauthExplicit.body.config.claudeCode, {
    authPattern: 'oauth',
    baseUrl: 'https://gateway.example.com',
    provider: null,
    model: null,
    apiKeyHelper: '~/.local/bin/sso-helper.sh',
    oauth: {
      issuer: 'https://sso.example.com/realms/dev',
      clientId: 'claude-cli',
      scopes: 'openid completions.write',
    },
  });

  // OAuth falling back to OIDC_ISSUER when CLAUDE_CODE_OAUTH_ISSUER is unset
  const rOauthFallback = await startPortalAndMe({
    OIDC_ISSUER: 'https://portal-idp.example.com/realms/acme/',
    CLAUDE_CODE_AUTH: 'oauth',
    CLAUDE_CODE_OAUTH_CLIENT_ID: 'claude-cli',
  });
  assert.equal(rOauthFallback.status, 200);
  assert.deepEqual(rOauthFallback.body.config.claudeCode.oauth, {
    issuer: 'https://portal-idp.example.com/realms/acme',
    clientId: 'claude-cli',
    scopes: null,
  });
});
