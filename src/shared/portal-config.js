// The user portal's settings as one file: what the admin console publishes into the Kubernetes Secret
// aiup-portal-config, and what the user portal reads with --config-file (or AIUP_CONFIG_FILE).
//
//   { "revision": 7, "settings": { "SCM_CLIENT_ID": "…", "PUBLIC_URL": "https://…", … } }
//
// The settings are the environment variables the console generates (config.js configToEnv), checked against an
// allowlist. They are handed to the portal as a plain object: nothing here ever reaches process.env, so a file
// cannot set NODE_OPTIONS, LD_PRELOAD or anything else outside the list. Every message names keys, never values.
import crypto from 'node:crypto';
import { checkDeliveryKey } from './seal.js';

export const CONFIG_FILE_MAX = 1024 * 1024;   // a USER_DIRECTORY of tens of thousands of people fits

// Every key the file may hold. secret: a minimum length. url: must be https (http://localhost only with the dev flag).
// big: may be long (JSON maps). required: the portal cannot run without it.
const KEYS = {
  SCM_CLIENT_ID: { required: true },
  SCM_CLIENT_SECRET: { required: true, secret: 16 },
  SCM_TSG_ID: { required: true },
  GATEWAY_URL: { required: true, url: true },
  PORTAL_NAME: {},
  PUBLIC_URL: { required: true, url: true },
  SESSION_SECRET: { required: true, secret: 32 },
  SESSION_HOURS: {},
  SESSION_IDLE_MINUTES: {},
  OIDC_ISSUER: { required: true, url: true },
  // An in-cluster address may be http (config.js backchannelUrl); createApp checks its form.
  OIDC_BACKCHANNEL_URL: {},
  OIDC_CLIENT_ID: { required: true },
  OIDC_CLIENT_SECRET: { required: true, secret: 16 },
  OIDC_EMAIL_CLAIM: {},
  KEY_DELIVERY_KEY: { secret: 43 },
  USER_DIRECTORY: { big: true },
  SERVICE_KEY_METADATA: {},
  SERVICE_KEY_OWNERS: { big: true },
  JWT_AUTH: {},
  JWT_SCOPES: {},
  DECISIONS_ENABLED: {},
  DECISIONS_MODEL: {},
  DECISIONS_API_KEY: { secret: 16 },
  CLAUDE_CODE_AUTH: {},
  CLAUDE_CODE_PROVIDER: {},
  CLAUDE_CODE_MODEL: {},
  CLAUDE_CODE_API_KEY_HELPER: {},
  CLAUDE_CODE_OAUTH_ISSUER: { url: true },
  CLAUDE_CODE_OAUTH_CLIENT_ID: {},
  CLAUDE_CODE_OAUTH_SCOPES: {},
  SCM_AUTH_URL: { url: true },
  AIGW_API_BASE_URL: { url: true },
  WORKSPACE_API_URL: { url: true },
};
export const CONFIG_KEYS = Object.freeze(Object.keys(KEYS));
export const SECRET_KEYS = Object.freeze(CONFIG_KEYS.filter(k => KEYS[k].secret));
// A new required key would make a newer portal refuse the settings an older console published, which a rolling upgrade
// meets: the console and the portal roll out on their own. Add keys as optional, and empty as the old behaviour.
export const REQUIRED_KEYS = Object.freeze(CONFIG_KEYS.filter(k => KEYS[k].required));

// What the portal still takes from its own environment in file mode: where it listens and where Show key keeps its
// record. These belong to the deployment (the install), not to the settings the console publishes.
export const DEPLOYMENT_ENV = Object.freeze(['PORT', 'REVEAL_STORE', 'STATE_DIR', 'STATE_DIRECTORY', 'REVEAL_NAMESPACE', 'REVEAL_CONFIGMAP',
  'KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT']);

// key: the setting the error is about, when it is about one.
export class ConfigFileError extends Error {}
const no = (msg, key) => { throw Object.assign(new ConfigFileError(msg), key && { key }); };
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// The settings object, sorted, so the same settings always hash the same.
const canonical = settings => JSON.stringify(Object.fromEntries(Object.keys(settings).sort().map(k => [k, settings[k]])));
// The revision people and health checks see: the counter and the first 8 hex characters of a SHA-256 over the
// settings. The settings hold a 32-byte random session secret, so 32 bits of hash say nothing about any value.
export const revisionOf = (revision, settings) => `${revision}-${crypto.createHash('sha256').update(canonical(settings)).digest('hex').slice(0, 8)}`;

// Checks a parsed or raw file. Returns { revision, settings, label }. allowHttp: the dev flag, http://localhost allowed.
export function parseConfigFile(raw, { allowHttp = false } = {}) {
  if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
    if (raw.length > CONFIG_FILE_MAX) no('The settings file is larger than 1 MB.');
    try { raw = JSON.parse(String(raw)); } catch { no('The settings file is not valid JSON.'); }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) no('The settings file must be a JSON object.');
  for (const k of Object.keys(raw)) if (k !== 'revision' && k !== 'settings') no(`The settings file has an unknown top-level key: ${k.slice(0, 40)}.`);
  const { revision, settings } = raw;
  if (!Number.isSafeInteger(revision) || revision < 1) no('revision must be a whole number from 1.');
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) no('settings must be a JSON object.');
  const unknown = Object.keys(settings).filter(k => !Object.hasOwn(KEYS, k));
  if (unknown.length) no(`Unknown settings: ${unknown.slice(0, 5).map(k => k.slice(0, 40)).join(', ')}${unknown.length > 5 ? ' and more' : ''}.`);
  for (const [k, v] of Object.entries(settings)) {
    const rule = KEYS[k];
    if (typeof v !== 'string') no(`${k} must be text.`, k);
    if (v.length > (rule.big ? CONFIG_FILE_MAX : 4096)) no(`${k} is too long.`, k);
    if (/[\x00-\x1f\x7f]/.test(v)) no(`${k} cannot contain a line break or other control character.`, k);
    if (rule.secret && v.length < rule.secret) no(`${k} must be at least ${rule.secret} characters.`, k);
    if (rule.url && v) {
      let u; try { u = new URL(v); } catch { no(`${k} is not a URL.`, k); }
      if (u.username || u.password) no(`${k} cannot contain a user name or password.`, k);
      if (!(u.protocol === 'https:' || (allowHttp && u.protocol === 'http:' && LOOPBACK.has(u.hostname)))) no(`${k} must start with https://.`, k);
    }
  }
  for (const k of CONFIG_KEYS) if (KEYS[k].required && !settings[k]) no(`${k} is required.`, k);
  if (settings.KEY_DELIVERY_KEY) { try { checkDeliveryKey(settings.KEY_DELIVERY_KEY); } catch { no('KEY_DELIVERY_KEY must be 32 bytes in base64url.'); } }
  const clean = Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== ''));
  return { revision, settings: clean, label: revisionOf(revision, clean) };
}

// The env object createApp() runs on in file mode: the deployment's own variables from the process environment,
// then the file's settings. The file cannot reach the deployment's variables (the allowlist holds none of them),
// and nothing from the process environment outside DEPLOYMENT_ENV gets in.
export function fileEnv(settings, processEnv = process.env) {
  const env = {};
  for (const k of DEPLOYMENT_ENV) if (processEnv[k] != null && processEnv[k] !== '') env[k] = processEnv[k];
  return { ...env, ...settings, NODE_ENV: 'production' };
}
