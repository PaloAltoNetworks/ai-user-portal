// The admin console: runs on the admin's own machine (127.0.0.1 only) from `ai-user-portal admin`.
// It walks them through setup with live checks, saves the answers to a local config file, and
// generates the user portal's deployment files. Strata Cloud Manager stays the place to manage
// workspaces, keys and members. The user portal itself runs elsewhere, configured by those files.
//
// It holds secrets and listens on a laptop. The link printed in the terminal carries a one-time code;
// the page trades it for a session token (POST /api/session) and sends that token in an Authorization
// header on every API call. No cookie: browsers send cookies for 127.0.0.1 to every port on it, so any
// other local program the admin's browser visits would receive one. Every request also needs a Host of
// 127.0.0.1/localhost (against DNS rebinding), and writes need JSON from this origin.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createApp, compilePage, newNonce, serveVendor, SIGN_IN_NOTICES, claimsOf, headOf, tokenGaps, tokenVerdict } from '../portal/server.js';
import * as demoIdp from './demo-idp.js';
import { createGateway, gatewayConfigFromEnv, HttpError, CONSOLE_ROUTES, KEY_ADMIN_ROUTES, ONBOARD_ROUTES, METADATA_KEY, serviceKeyLabels, isOwnerEmail } from '../shared/gateway.js';
import { newDeliveryKey, deliveryFingerprint, sealForDescription, serviceSeal } from '../shared/seal.js';
import { scanTenant } from './scan.js';
import { createPublisher } from './publish.js';
import { KubeError } from '../cluster/kube.js';
import { ClusterError, clusterClient, contextsOf, isName, kubeconfigPaths, loadKubeconfig } from '../cluster/kubeconfig.js';
import { clusterSink, planObjects, portalObjects, resolveImage } from '../cluster/cluster-deploy.js';
import { parseConfigFile } from '../shared/portal-config.js';
import { plan, suggestMappings } from './plan.js';
import { decisionsConfigFromEnv, evaluateReadiness, routeAssistantQuestion } from '../shared/decisions.js';
import { OnboardError, ATTRIBUTES, connectDirectory, ensureWorkspace, mapGroup, syncAndWait, DEMO_DIRECTORY, DEFAULT_ROSTER, groupName, checkRoster, ensureDirectory, syncRoster, directoryCache } from './onboard.js';
import {
  loadConfig, saveConfig, portalSettings, configToEnv, envObject, deployFiles, IMAGE, ConfigError, DEFAULT_NAME, emptyConfig, checkPrivateDir, writeAtomic, SESSION_DEFAULTS,
  CLAUDE_CODE_AUTH_PATTERNS, CLAUDE_CODE_DEFAULTS,
  text, httpsUrl, backchannelUrl, portalAddress, installPortalAddress, basePathOf, isEmail, isUserId, JWT_SCOPE, jwtForPeople, jwtLead, outsideJwt, JWT_LEADS, isLocalHost,
} from './config.js';
import setupHtml from '../ui/setup.html' with { type: 'text' };
import adminHtml from '../ui/admin.html' with { type: 'text' };
import appCss from '../ui/app.css' with { type: 'text' };
import sharedJsx from '../ui/shared.jsx' with { type: 'text' };
import consoleJsx from '../ui/console.jsx' with { type: 'text' };
import pkg from '../../package.json' with { type: 'json' };

export const DOCS_BASE = 'https://paloaltonetworks.github.io/ai-user-portal/';
const withShared = html => html.replace('/* @app-css */', () => appCss).replace('/* @shared */', () => sharedJsx).replace('/* @console */', () => consoleJsx)
  .replace("'@app-version'", () => JSON.stringify(pkg.version));
const SETUP_PAGE = compilePage(withShared(setupHtml), 'src/ui/setup.html'), ADMIN_PAGE = compilePage(withShared(adminHtml), 'src/ui/admin.html');
const page = (title, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title></head><body style="font-family:system-ui,-apple-system,Segoe UI,Arial,sans-serif;max-width:560px;margin:15vh auto;padding:0 16px;color:#0B0B0D;background:#FAFAFA">${body}</body></html>`;
// The pages hold no data (they fetch it with the session token), but they run with the console's
// authority, so scripts come only from this origin, the pinned CDN files (with SRI in the pages) and the
// page's own inline script (this response's nonce), and fetch can reach only this origin.
const csp = nonce => ["default-src 'self'", `script-src 'self' 'nonce-${nonce}'`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com data:',
  "img-src 'self' data: blob:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'"].join('; ');
// Only the newest printed link works, and only once.
// The browser opener's command line is visible to other users on this computer, so it never carries the launch
// code. It gets this page instead, in the setup folder only this user can read (as Jupyter does), and the page
// sends the browser on to the link. Deleted after a minute, or by remove() when the console stops. null when the
// folder is not private, so the admin uses the link printed in the terminal.
export function writeLaunchPage(dir, link, { keepMs = 60_000 } = {}) {
  let file;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    checkPrivateDir(dir);
    file = path.join(dir, `launch-${crypto.randomBytes(6).toString('hex')}.html`);
    const href = link.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    writeAtomic(file, `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${href}"><title>AI User Portal</title><p><a href="${href}">Open the admin console</a></p>\n`, 0o600);
  } catch { return null; }
  const remove = () => { try { fs.rmSync(file, { force: true }); } catch {} };
  setTimeout(remove, keepMs).unref?.();
  return { file, remove };
}

const VIEW_ONLY = 'You can look around this admin console, but only its editors can change anything.';
const HIDDEN = '[hidden]';
const LINK_USED = 'This link was already used, a newer link was printed, or it is from an earlier start of the console. Each link works once, and only the newest one. Use the newest link in the terminal, or press Enter there to print a new one.';

const STEP_NAMES = { scm: 'Service account', gateway: 'Gateway', sso: 'Sign-in', people: 'People', keyadmin: 'Key admin', servicekeys: 'Service keys' };
// Sign-in can wait: the portal needs it before it goes live, not to finish setup.
const REQUIRED_STEPS = ['scm', 'gateway'];
const PORTAL_EXAMPLE = 'https://tools.example.com/portal';
// Where a deployed portal can record which key values it has shown, so each is shown once across restarts and replicas.
const LASTING = ['file', 'kubernetes'];
const BODY_LIMIT = 64 * 1024;
const newSecret = () => crypto.randomBytes(32).toString('base64url');

// A refusal with a sentence for the browser. Setup checks answer {ok:false, error, ...extra}.
class Fail extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}
const fail = (message, extra) => { throw new Fail(400, message, extra); };
const FAIL_CODES = { 400: 'BAD_REQUEST', 403: 'CROSS_SITE', 404: 'NOT_FOUND', 409: 'CONFLICT', 413: 'TOO_LARGE', 415: 'NOT_JSON', 503: 'NOT_SAVED' };

// Plain words for why a request never got an answer.
function netReason(err, seconds) {
  const code = String(err?.code || err?.cause?.code || '');
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return `no answer within ${seconds} seconds`;
  if (/ConnectionRefused|ECONNREFUSED/i.test(code)) return 'the connection was refused';
  if (/ENOTFOUND|EAI_AGAIN|DNS/i.test(code)) return 'the host name could not be found';
  if (/CERT|SSL|TLS/i.test(code)) return `its TLS certificate was not accepted (${code})`;
  if (/ECONNRESET|ConnectionClosed/i.test(code)) return 'the connection was closed';
  return String(err?.message || 'unknown error').replace(/\.$/, '');
}
// A gateway call that timed out or never connected arrives as an HttpError with code TIMEOUT or NETWORK
// and the original error as its cause; anything that is not an HttpError never got an answer either.
const unreachable = err => !(err instanceof HttpError) || err.code === 'TIMEOUT' || err.code === 'NETWORK';
const unreachableText = (err, seconds = 20) => `Could not reach Strata Cloud Manager: ${netReason(err.cause ?? err, err.seconds ?? seconds)}.`;
const timed = (url, opts, seconds) => fetch(url, { ...opts, signal: AbortSignal.timeout(seconds * 1000) });
// The gateway client has no timeout of its own (the user portal relies on the platform's); setup should not hang.
const within = (promise, seconds) => Promise.race([promise, new Promise((_, reject) =>
  setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), seconds * 1000).unref?.())]);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const hostOf = u => { try { return new URL(u).host; } catch { return u; } };
const digest = s => crypto.createHash('sha256').update(String(s)).digest();
// Compare digests, so neither the length nor the content of the code leaks through timing.
const sameToken = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(digest(a), digest(b));

// token: the one-time code for the first launch link. server.newLaunchCode() makes the next one.
// reuseLaunchCode: the link keeps working. Only dev/admin-dev.js sets it, so screenshots can open the console
// again and again; the installed console never does.
// demo: for tests, { docker, baseUrl } in place of the docker CLI and the demo Keycloak's address, and
// { keycloak: { url, publicUrl, adminUser, adminPassword } } in place of the AIUP_DEMO_KEYCLOAK_* variables, which
// make the demo provider a Keycloak that runs on its own at a URL instead of in Docker. readySeconds: how long to
// wait for that Keycloak to answer (120).
// basePath: the path the console is served under behind a proxy, such as /portal/admin ('' at the root).
// proxy: { secret, origin } to run behind a proxy that signs people in itself, such as a website that hosts the console.
// Every request must carry the secret in X-AIUP-Proxy-Secret, and the proxy says who is asking: X-AIUP-Role editor or
// viewer (viewer when absent), and X-AIUP-User for the audit log. Viewers see every page with secrets hidden and change
// nothing. origin: the address people open, which writes must come from. No launch code in this mode.
// store: where the setup lives instead of configPath, in hosted mode the sealed Kubernetes Secret (console-state.js):
// { label, load(), save(cfg), flush(), onRevert }. Every request waits for its saves before it answers, and the audit
// log goes to standard output, since the pod has no disk to keep it on.
// portal: managed mode, kube.js portalSink: the console publishes the user portal's settings into that Secret and
// checks the portal at its in-cluster address (publish.js). No secret then reaches any browser, editors' included:
// every answer has each value the console holds replaced, and the deploy page lists setting names, not values.
// portalUrl: the user portal's address as the install declares it (AIUP_PORTAL_PUBLIC_URL), '' when it does not. Then it
// is the address: setup and Demo show it and never ask for it, and an address saved before gives way to it.
// updates: update-check.js, in hosted mode: notice() says when a newer release is out, for every page's sidebar. It only
// informs; nothing in the console upgrades the install.
// publishOpts: for tests, createPublisher's allowHttp, pollMs, waitMs and agree.
// cluster: Deploy to Kubernetes from this computer, for tests: { paths (kubeconfig files), exec (an exec plugin
// stand-in), resolveImage }.
export function createAdminConsole({ configPath, store = null, portal = null, updates = null, publishOpts = {}, cluster: clusterOpts = {}, port, token, basePath = '', proxy = null, portalUrl = '', docsBase = DOCS_BASE, startCommand = '~/.ai-user-portal/bin/ai-user-portal admin', reuseLaunchCode = false, demo = {}, syncWait = {}, cacheWait = {}, accountWait = {}, decisionsFetch } = {}) {
  if (!configPath && !store) throw new Error('configPath is required');
  const base = String(basePath).replace(/\/+$/, '');
  if (base && (!base.startsWith('/') || basePathOf(`http://127.0.0.1${base}`) !== base)) throw new Error('The base path must start with / and have letters, digits and - . _ ~ only, for example /portal/admin.');
  if (proxy) {
    if (typeof proxy.secret !== 'string' || proxy.secret.length < 32) throw new Error('The proxy secret must be at least 32 characters.');
    let o; try { o = new URL(proxy.origin); } catch { o = null; }
    if (!o || !['https:', 'http:'].includes(o.protocol) || o.origin !== String(proxy.origin).replace(/\/+$/, '')) throw new Error('The public origin must be a scheme and host, such as https://tools.example.com.');
    proxy = { secret: proxy.secret, origin: o.origin };
  }
  const fixedPortal = installPortalAddress(portalUrl, { proxy: !!proxy });
  // Who is asking, for the request being handled: { role, user } behind a proxy, else the admin on this computer.
  const asker = new AsyncLocalStorage();
  let launchCode = token || newSecret();
  // Session tokens handed out for used codes, kept as digests with when each began and was last used. They end
  // like the user portal's sign-ins (cfg.sessions): after its hours, or its idle minutes without a request.
  const sessions = new Map();
  const sessionLive = d => {
    const s = sessions.get(d), now = Date.now();
    if (!s) return false;
    const { hours = SESSION_DEFAULTS.hours, idleMinutes = SESSION_DEFAULTS.idleMinutes } = cfg.sessions || {};
    if (now - s.at > hours * 3_600_000 || (idleMinutes > 0 && now - s.seen > idleMinutes * 60_000)) { sessions.delete(d); return false; }
    s.seen = now;
    return true;
  };
  // The install's address for the user portal, in place of any other.
  const pinned = c => (fixedPortal && c.portal.publicUrl !== fixedPortal ? { ...c, portal: { ...c.portal, publicUrl: fixedPortal } } : c);
  let cfg = store ? store.load() : loadConfig(configPath);
  // A save the Secret refused (a conflict, a lost permission): the console goes back to what the Secret holds.
  if (store) store.onRevert = saved => { cfg = pinned(saved); };
  const demoAt = demo.keycloak !== undefined ? demoIdp.keycloakAt(demo.keycloak || {}) : demoIdp.keycloakFromEnv(process.env);
  // Before 1.17 the demo provider's address was localhost, which reaches a program on ::1 before Docker's
  // 127.0.0.1. Its saved issuer moves to 127.0.0.1; demoRun makes an old container again.
  if (!demo.baseUrl && !demoAt && cfg.demo?.port) {
    const was = `http://localhost:${cfg.demo.port}/`, is = `http://127.0.0.1:${cfg.demo.port}/`;
    const move = v => (typeof v === 'string' && v.startsWith(was) ? is + v.slice(was.length) : v);
    const next = structuredClone(cfg);
    next.sso.issuer = move(next.sso.issuer);
    next.jwt.issuer = move(next.jwt.issuer);
    next.jwt.jwksUri = move(next.jwt.jwksUri);
    if (next.jwt.trusted) next.jwt.trusted.issuer = move(next.jwt.trusted.issuer);
    if (JSON.stringify(next) !== JSON.stringify(cfg)) { if (store) store.save(next); else saveConfig(configPath, next); cfg = next; }
  }
  // An address saved before the install declared one gives way to it. demoHeal then lets the demo client allow it.
  if (pinned(cfg) !== cfg) { if (store) store.save(pinned(cfg)); else saveConfig(configPath, pinned(cfg)); cfg = pinned(cfg); }
  let server;
  const portOf = () => port || server.address()?.port;

  // One gateway client for the saved service account, rebuilt only when what it depends on changes,
  // so its token and caches survive unrelated saves.
  let gw = null, gwKey = '';
  const gatewayKey = c => JSON.stringify([c.scm, c.endpoints, c.directory]);
  // The user portal's settings, plus the Cloud Identity Engine and IAM endpoints only the console calls (set in
  // tests and dev; never in the portal's settings).
  const consoleEnv = c => ({ ...envObject(c), ...(c.endpoints?.cieUrl && { CIE_API_URL: c.endpoints.cieUrl }), ...(c.endpoints?.iamUrl && { IAM_API_URL: c.endpoints.iamUrl }) });
  const gateway = () => {
    if (!gw || gwKey !== gatewayKey(cfg)) { gw = createGateway(gatewayConfigFromEnv(consoleEnv(cfg)), { routes: CONSOLE_ROUTES }); gwKey = gatewayKey(cfg); }
    return gw;
  };
  const draft = () => structuredClone(cfg);
  const save = next => { if (store) store.save(next); else saveConfig(configPath, next); cfg = next; };
  // Waits for this request's saves to reach the store; a refused one fails the request (409 for a conflict).
  const persisted = async () => {
    if (!store) return;
    try { await store.flush(); } catch (err) { throw new Fail(err.status === 409 ? 409 : 503, err.message); }
  };
  const answer = async fn => {
    let out;
    try { out = await fn(); } catch (err) { await persisted().catch(e => console.error(e.message)); throw err; }
    await persisted();
    return out;
  };
  const now = () => new Date().toISOString();
  const redirectUri = () => (cfg.portal.publicUrl ? `${cfg.portal.publicUrl}/auth/callback` : null);

  /* ── Service account ── */
  const scmError = (err, role = 'View Only Administrator') => {
    // Strata Cloud Manager shows a new account's ID and secret before its role is saved, so each refusal
    // below also points at the role.
    if (err.authStatus === 401 || err.authStatus === 403) return `Strata Cloud Manager did not accept this client ID and secret. Check them, and check that the service account has the ${role} role on All Apps & Services.`;
    if (err.authStatus === 400) return 'Strata Cloud Manager refused the TSG ID. Check that it is the tenant the service account belongs to.';
    if (err.authStatus) return `Strata Cloud Manager could not sign the service account in (HTTP ${err.authStatus}). Try again in a few minutes.`;
    if (unreachable(err)) return unreachableText(err);
    return `The service account signed in, but Strata Cloud Manager would not list its workspaces. Check that it has the ${role} role on All Apps & Services, then check again.`;
  };
  const listWorkspaces = async (g = gateway(), role) => {
    try { return (await within(g.freshWorkspaces(), 20)).map(w => ({ id: w.id, name: w.name })); } catch (err) { fail(scmError(err, role)); }
  };
  // The optional key admin account: its own client, on the only route list that writes, and only here.
  let ka = null, kaKey = '';
  const keyAdminEnv = c => ({ ...consoleEnv(c), SCM_CLIENT_ID: c.keyAdmin.clientId, SCM_CLIENT_SECRET: c.keyAdmin.clientSecret, SCM_TSG_ID: c.keyAdmin.tsgId });
  const keyAdmin = () => {
    if (!cfg.keyAdmin.clientId || !cfg.keyAdmin.clientSecret) fail('Add a key admin account in Settings first.');
    if (!ka || kaKey !== JSON.stringify([cfg.keyAdmin, cfg.endpoints])) {
      ka = createGateway(gatewayConfigFromEnv(keyAdminEnv(cfg)), { routes: KEY_ADMIN_ROUTES });
      kaKey = JSON.stringify([cfg.keyAdmin, cfg.endpoints]);
    }
    return ka;
  };
  const needScm = () => { if (!cfg.steps.scm) fail('Set up the service account first.'); };

  // The account the admin gives decides what the console does with it. A View Only account is the user portal's
  // own. A Superuser stays on this computer as the key admin, and the console makes the user portal a View Only
  // account of its own with it (cfg.scm.made), so the portal never holds a Superuser.
  const SUPERUSER_ROLES = ['superuser', 'msp_superuser'];
  // The account's roles, or null when IAM did not say (refused, down, slow, or an answer of another shape).
  const accountRoles = async (g, clientId) => {
    try { return (await within(g.tenant.accessPolicies(), 20)).filter(p => p.principal === clientId).map(p => p.role); } catch { return null; }
  };
  // Whether the account may write keys. The user portal's account must not, whatever IAM said about its role.
  const writesKeys = async (given, wsId) => {
    const g = createGateway(gatewayConfigFromEnv({ ...consoleEnv(cfg), SCM_CLIENT_ID: given.clientId, SCM_CLIENT_SECRET: given.clientSecret, SCM_TSG_ID: given.tsgId }), { routes: KEY_ADMIN_ROUTES });
    try { return await within(g.userKeys.canWrite(wsId), 20); } catch (err) {
      fail(unreachable(err) ? unreachableText(err) : 'Strata Cloud Manager did not answer the key check. Try again in a few minutes.');
    }
  };
  // An account the console made stays recorded until the console deletes it. When the user portal stops using one,
  // it moves to cfg.retired, and Delete account and down delete it with the rest.
  const retire = (next, keep = '') => {
    const m = cfg.scm.made;
    if (m && cfg.scm.clientId !== keep && !(cfg.retired || []).some(r => r.id === m.id)) {
      next.retired = [...(cfg.retired || []), { id: m.id, name: m.name, clientId: cfg.scm.clientId, tsgId: cfg.scm.tsgId, at: m.at }];
    }
  };
  const signsIn = async scm => {
    try { return (await within(createGateway(gatewayConfigFromEnv(consoleEnv({ ...cfg, scm })), { routes: CONSOLE_ROUTES }).freshWorkspaces(), 20)).length > 0; } catch { return false; }
  };
  async function setupScm(b) {
    const clientId = text(b.clientId, 'Client ID');
    // The client ID is <name>@<tsg>.iam.panserviceaccount.com, so the TSG ID can come from it.
    const tsgId = text(b.tsgId, 'TSG ID', { required: false }) || clientId.match(/@(\d+)\./)?.[1] || '';
    if (!tsgId) fail('TSG ID is required.');
    if (!/^\d{1,20}$/.test(tsgId)) fail('The TSG ID is a number, for example 1234567890.');
    const clientSecret = text(b.clientSecret, 'Client secret', { required: false })
      || (clientId === cfg.keyAdmin.clientId && cfg.scm.made ? cfg.keyAdmin.clientSecret : clientId === cfg.scm.clientId ? cfg.scm.clientSecret : '');
    if (!clientSecret) fail('Client secret is required.');
    const given = { clientId, clientSecret, tsgId };
    const next = draft();
    next.scm = given;
    const g = createGateway(gatewayConfigFromEnv(consoleEnv(next)), { routes: CONSOLE_ROUTES });
    const workspaces = await listWorkspaces(g);
    if (!workspaces.length) {
      fail('The service account signed in, but it cannot see any AI Gateway workspace. Give it the View Only Administrator role on All Apps & Services, then check again.');
    }
    const roles = await accountRoles(g, clientId);
    if (!roles?.some(r => SUPERUSER_ROLES.includes(r))) {
      // Not a Superuser as far as IAM said, or IAM did not say: the user portal's own account only if it cannot
      // write keys. A Superuser whose role IAM did not return never lands in the deploy files.
      if (clientId === cfg.keyAdmin.clientId || await writesKeys(given, workspaces[0].id)) {
        fail(roles ? 'This account can change keys, so the user portal cannot use it. Enter a View Only account, or a Superuser for the console to make one with.'
          : 'This account can change keys, and Strata Cloud Manager did not say whether it is a Superuser. Check again in a few minutes, or enter a View Only account.');
      }
      // The account the console made, entered again by hand, stays the console's to delete.
      const old = (cfg.retired || []).find(r => r.clientId === clientId);
      if (cfg.scm.made && clientId === cfg.scm.clientId) next.scm = { ...given, made: cfg.scm.made };
      else {
        retire(next);
        if (old) {
          next.scm = { ...given, made: { id: old.id, name: old.name, at: old.at } };
          next.retired = (next.retired || []).filter(r => r.id !== old.id);
        }
      }
      next.steps.scm = now();
      save(next);
      return { ok: true, workspaces, account: 'view-only' };
    }
    // A Superuser: the key admin from now on, and the maker of the user portal's account, kept while it signs in.
    next.keyAdmin = given;
    next.steps.keyadmin = now();
    const redeploy = !next.portal.deliveryKey;
    if (redeploy) next.portal.deliveryKey = newDeliveryKey();
    const kept = cfg.scm.made && cfg.scm.tsgId === tsgId && await signsIn(cfg.scm) ? cfg.scm : null;
    if (!kept) retire(next);   // before makePortalAccount saves the new account over it
    next.scm = kept || await makePortalAccount(next);
    next.steps.scm = now();
    save(next);
    return { ok: true, workspaces, account: 'superuser', portalAccount: { name: next.scm.made.name, made: !kept }, redeploy };
  }
  // Makes the user portal's account with the Superuser in next.keyAdmin: a new IAM service account with View Only
  // Administrator on the tenant, and nothing else. It is saved as soon as it exists, so a run that stops later
  // never leaves an account the console has forgotten.
  async function makePortalAccount(next) {
    const g = createGateway(gatewayConfigFromEnv(keyAdminEnv(next)), { routes: ONBOARD_ROUTES });
    const name = `ai-user-portal-${crypto.randomBytes(3).toString('hex')}`;
    let a;
    try { a = await g.onboard.iam.makeAccount(name, 'The AI User Portal\'s own account, View Only. Made by its admin console.'); } catch (err) {
      audit('account.make', { outcome: 'error', name, reason: err.detail || err.message });
      fail(`${onboardText(err, 'make a service account')} Or enter a View Only account you made for the user portal.`);
    }
    if (!a?.id || !a.client_id || !a.client_secret) fail('Strata Cloud Manager did not return the new account\'s secret. Try again.');
    const portal = { clientId: a.client_id, clientSecret: a.client_secret, tsgId: next.keyAdmin.tsgId, made: { id: a.id, name, at: now() } };
    try { await g.onboard.iam.grantViewOnly(a.client_id, portal.tsgId); } catch (err) {
      await g.onboard.iam.removeAccount(a.id).catch(() => {});
      audit('account.make', { outcome: 'error', name, id: a.id, reason: err.detail || err.message });
      fail(onboardText(err, 'give the new account the View Only Administrator role'));
    }
    save({ ...next, scm: portal, steps: { ...next.steps, scm: undefined } });
    audit('account.make', { outcome: 'ok', name, id: a.id, role: 'view_only_admin' });
    // A new account signs in after a few seconds (7 s live).
    const { timeoutMs = 60_000, pollMs = 2000 } = accountWait;
    for (const t0 = Date.now(); !(await signsIn(portal)); await sleep(pollMs)) {
      if (Date.now() - t0 > timeoutMs) fail(`The console made ${name}, but it does not sign in yet. Check again in a minute.`);
    }
    return portal;
  }
  // Deletes the account makePortalAccount made, with the key admin. The user portal stops signing in to Strata Cloud
  // Manager, so setup starts again at its first step. An account the admin gave is never deleted.
  // Accounts the console made that the user portal no longer uses (cfg.retired) go too, and the portal's own
  // account then stays unless the console made it.
  async function removePortalAccount() {
    const m = cfg.scm.made;
    const retired = cfg.retired || [];
    if (!m && !retired.length) fail('The console made no account for the user portal, so there is none to delete.');
    if (job?.running) fail('Setup is already making changes. Wait for it to finish.');
    const removeOne = async a => {
      try { await within(onboarder().onboard.iam.removeAccount(a.id), 20); } catch (err) {
        if (err.status !== 404) {
          audit('account.remove', { outcome: 'error', name: a.name, id: a.id, reason: err.detail || err.message });
          fail(onboardText(err, `delete the service account ${a.name}`));
        }
      }
      audit('account.remove', { outcome: 'ok', name: a.name, id: a.id });
    };
    const names = [];
    for (const r of retired) {
      await removeOne(r);
      names.push(r.name);
      const next = draft();
      next.retired = (next.retired || []).filter(x => x.id !== r.id);
      save(next);
    }
    if (m) {
      await removeOne(m);
      names.push(m.name);
      const next = draft();
      next.scm = { clientId: '', clientSecret: '', tsgId: next.scm.tsgId };
      delete next.steps.scm;
      next.setupDone = false;
      save(next);
    }
    return { ok: true, name: names.join(', '), names };
  }

  /* ── Gateway ── */
  async function setupGateway(b) {
    const url = httpsUrl(b.url, 'Gateway URL', 'https://gateway.example.com/v1');
    const portalName = text(b.portalName, 'Portal name', { required: false, max: 80 }) || DEFAULT_NAME;
    let status = null, checked = false;
    if (!b.skipCheck) {
      // Any HTTP answer means the address is reachable; the gateway needs a key to say more.
      try { const r = await timed(url, { redirect: 'manual' }, 5); status = r.status; checked = true; await r.body?.cancel(); } catch (err) {
        fail(`Could not reach ${hostOf(url)} from this machine: ${netReason(err, 5)}.`, { canSkip: true });
      }
    }
    const next = draft();
    next.gateway = { url, portalName };
    next.steps.gateway = now();
    save(next);
    return { ok: true, status, checked };
  }

  /* ── Sign-in (OIDC) ── */
  // via: the address to reach the provider at instead of its issuer (its backchannel address), or ''.
  async function discover(issuer, via = '') {
    const at = `${(via || issuer).replace(/\/+$/, '')}/.well-known/openid-configuration`;
    let r;
    try { r = await timed(at, {}, 10); } catch (err) { fail(`Could not reach your SSO provider at ${at}: ${netReason(err, 10)}.`); }
    if (!r.ok) fail(`Your SSO provider answered HTTP ${r.status} at ${at}. Check the issuer URL.`);
    const d = await r.json().catch(() => null);
    if (!d || typeof d !== 'object') fail(`${at} did not return an OpenID configuration. Check the issuer URL.`);
    if (!d.authorization_endpoint || !d.token_endpoint) fail(`The OpenID configuration at ${at} has no authorization_endpoint or token_endpoint.`);
    return d;
  }

  // Where the console and the user portal's server reach a provider when its issuer's address does not work from
  // there: the sign-in step's backchannel address, or the demo Keycloak's own address when browsers use another.
  // Browsers, and every check of the issuer, keep the issuer.
  const underBase = (u, b) => typeof u === 'string' && !!b && (u === b || u.startsWith(`${b}/`) || u.startsWith(`${b}?`));
  const viaBackchannel = (u, issuer, via) => (via && underBase(u, issuer) ? via + u.slice(issuer.length) : u);
  function backchannelOf(issuer) {
    const i = String(issuer || '').replace(/\/+$/, '');
    if (i && cfg.sso.backchannelUrl && i === cfg.sso.issuer) return cfg.sso.backchannelUrl;
    if (i && i === demoIssuer()) return demoBackchannel();
    return '';
  }

  async function setupSso(b) {
    const publicUrl = fixedPortal || portalAddress(b.publicUrl, 'User portal address', 'https://portal.example.com');
    const issuer = httpsUrl(b.issuer, 'Issuer', 'https://login.example.com');
    const clientId = text(b.clientId, 'Client ID');
    const backchannel = String(b.backchannelUrl ?? '').trim()
      ? backchannelUrl(b.backchannelUrl, 'Address the portal uses to reach your provider', 'http://keycloak.example.svc:8080/realms/example') : '';
    // The saved secret is reused only for the same provider, client and address: never sent anywhere else.
    const clientSecret = text(b.clientSecret, 'Client secret', { required: false })
      || (issuer === cfg.sso.issuer && clientId === cfg.sso.clientId && backchannel === (cfg.sso.backchannelUrl || '') ? cfg.sso.clientSecret : '');
    if (!clientSecret) fail('Client secret is required.');
    const emailClaim = text(b.emailClaim, 'Email claim', { required: false, max: 200 }) || 'email';
    if (/\s|"/.test(emailClaim)) fail('Email claim cannot contain spaces or quotes.');

    const d = await discover(issuer, backchannel);
    if (String(d.issuer || '').replace(/\/+$/, '') !== issuer) {
      fail(`Your SSO provider calls itself ${d.issuer || '(no issuer)'}, but you entered ${issuer}. Enter the issuer exactly as your SSO provider shows it.`);
    }
    // Probe the credentials with a client_credentials request: most IdPs refuse the grant for a web app,
    // but they check the client first, so invalid_client means the ID or secret is wrong.
    let credentials = 'unconfirmed';
    const te = (() => { try { return new URL(d.token_endpoint); } catch { return null; } })();
    // A provider that names its backchannel address for server calls already (Keycloak with a dynamic backchannel
    // hostname) is fine: that address is the admin's own.
    const teOnBackchannel = !!te && !!backchannel && underBase(d.token_endpoint, backchannel) && d.token_endpoint !== backchannel;
    // The user portal sends the secret only to a token endpoint on the issuer's own address, and so does setup.
    if (te && !teOnBackchannel && te.origin !== new URL(issuer).origin) {
      fail(`Your SSO provider's token endpoint, ${te.origin}, is not on the issuer's address, ${new URL(issuer).origin}. The user portal signs in only with a provider whose endpoints are on its issuer's address.`);
    }
    // Called where the user portal's server calls it: at the backchannel address when there is one.
    const probe = te && new URL(viaBackchannel(d.token_endpoint, issuer, backchannel));
    const viaBack = teOnBackchannel || (!!probe && probe.href !== te.href);
    if (probe && (viaBack || probe.protocol === 'https:' || (probe.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(probe.hostname)))) {
      let r, j = {};
      try {
        r = await timed(probe, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64'),
          },
          body: new URLSearchParams({ grant_type: 'client_credentials' }),
        }, 10);
        j = await r.json().catch(() => ({}));
      } catch { r = null; }
      // RFC 6749 says invalid_client. Keycloak answers a wrong secret with unauthorized_client and the
      // description "Invalid client or Invalid client credentials" (seen live with Keycloak 26), and a right
      // one with unauthorized_client "Client not enabled to retrieve service account"; so read both fields.
      const wrong = j.error === 'invalid_client'
        || /invalid client|client credentials|client authentication failed|invalid_client|client secret/i.test(String(j.error_description || ''));
      if (wrong) fail('Your SSO provider did not accept this client ID and secret.');
      if (r && (r.ok || ['unauthorized_client', 'invalid_scope'].includes(j.error))) credentials = 'accepted';
    }
    const next = draft();
    next.portal = { ...next.portal, publicUrl, sessionSecret: next.portal.sessionSecret || crypto.randomBytes(48).toString('base64url') };
    next.sso = { ...next.sso, issuer, clientId, clientSecret, emailClaim, backchannelUrl: backchannel };
    next.steps.sso = now();
    save(next);
    // Signing in with the demo provider at a new address: its client must allow that address.
    if (demoSignsIn() && cfg.demo.at) await demoAllow();
    // Whether AI Gateway already takes this provider's tokens: then people get one in the user portal at once.
    const outside = await checkOutsideTrust(issuer);
    return { ok: true, redirectUri: `${publicUrl}/auth/callback`, credentials, jwt: jwtState(outside) };
  }

  /* ── People: who the user portal recognises ── */
  // Developers synced from the customer's directory are found by email on their own (dp-members). The People
  // step lists them per workspace, says which workspaces have none, and keeps a hand-made email -> user ID
  // map for anyone else: key holders nobody can name, and people added here.
  async function people() {
    needScm();
    const workspaces = await listWorkspaces();
    const g = gateway();
    // One workspace the service account cannot read must not hide the others.
    const [keys, synced] = await Promise.all([
      Promise.allSettled(workspaces.map(w => within(g.listKeys(w, 'users'), 20))),
      Promise.allSettled(workspaces.map(w => within(g.members(w.id), 20))),
    ]);
    const byUser = new Map(), skipped = new Set();
    const entry = id => byUser.get(id) || byUser.set(id, { userId: id, email: null, name: null, keys: 0, workspaces: new Set(), synced: false }).get(id);
    workspaces.forEach((w, i) => {
      if (synced[i].status === 'rejected') skipped.add(w.name);
      else for (const m of synced[i].value) {
        if (typeof m.id !== 'string' || !m.id) continue;
        const e = entry(m.id);
        e.synced = true; e.workspaces.add(w.name);
        e.email = typeof m.email === 'string' ? m.email.trim().toLowerCase() || e.email : e.email;
        e.name = [m.first_name, m.last_name].filter(Boolean).join(' ') || e.name;
      }
      if (keys[i].status === 'rejected') skipped.add(w.name);
      else for (const k of keys[i].value) {
        if (k.type !== 'user' || !k.user_id) continue;
        const e = entry(k.user_id);
        e.keys++; e.workspaces.add(w.name);
      }
    });
    // A hand-made entry the directory agrees with is redundant, so it is not shown twice. One that gives another
    // email to someone the directory names is a conflict: shown, so the admin can remove it (the user portal
    // ignores it).
    const conflicts = [];
    for (const [email, id] of Object.entries(cfg.directory)) {
      const e = entry(id);
      if (!e.synced) e.email = email;
      else if (e.email && e.email !== email) conflicts.push({ userId: id, email, name: null, keys: e.keys, workspaces: [...e.workspaces], source: 'conflict', directoryEmail: e.email });
    }
    const out = [...byUser.values()].map(e => ({
      userId: e.userId, email: e.email, name: e.name, keys: e.keys, workspaces: [...e.workspaces],
      source: e.synced ? 'directory' : cfg.directory[e.email] === e.userId ? 'added' : 'unknown',
    })).concat(conflicts);
    const order = { conflict: 0, unknown: 1, added: 2, directory: 3 };
    out.sort((a, b) => order[a.source] - order[b.source] || String(a.email || '~').localeCompare(String(b.email || '~')));
    return {
      people: out,
      workspaces: workspaces.map((w, i) => ({ id: w.id, name: w.name, members: synced[i].status === 'fulfilled' ? synced[i].value.length : null })),
      skipped: workspaces.map(w => w.name).filter(n => skipped.has(n)),
    };
  }

  function setupPeople(b) {
    const src = b.directory ?? {};
    if (typeof src !== 'object' || Array.isArray(src)) fail('The list of people must map email addresses to SCM user IDs.');
    if (Object.keys(src).length > 2000) fail('The list can hold up to 2000 people. Remove people who no longer need the portal, then save again.');
    const out = {};
    for (const [rawEmail, rawId] of Object.entries(src)) {
      const email = String(rawEmail).trim().toLowerCase();
      if (!isEmail(email)) fail(`${email.slice(0, 100) || 'An empty entry'} is not an email address.`);
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!isUserId(id)) fail(`The SCM user ID for ${email} is empty or contains spaces or quotes.`);
      out[email] = id;
    }
    const next = draft();
    next.directory = out;
    next.steps.people = now();
    save(next);
    return { ok: true, directory: out };
  }

  /* ── Key admin (optional): a Superuser account the console uses to make, rotate and revoke people's keys ── */
  async function setupKeyAdmin(b) {
    if (b.remove === true) {
      const next = draft();
      next.keyAdmin = emptyConfig().keyAdmin;
      delete next.steps.keyadmin;
      save(next);   // the delivery key stays, so values already sealed for people still open
      return { ok: true, removed: true };
    }
    const clientId = text(b.clientId, 'Client ID');
    const tsgId = text(b.tsgId, 'TSG ID', { required: false }) || clientId.match(/@(\d+)\./)?.[1] || '';
    if (!/^\d{1,20}$/.test(tsgId)) fail('The TSG ID is a number, for example 1234567890.');
    if (cfg.scm.tsgId && tsgId !== cfg.scm.tsgId) fail(`The key admin account must be in the same tenant as the service account (TSG ID ${cfg.scm.tsgId}).`);
    if (clientId === cfg.scm.clientId) fail('Use a second service account. The user portal\'s account stays View Only.');
    const clientSecret = text(b.clientSecret, 'Client secret', { required: false }) || (clientId === cfg.keyAdmin.clientId ? cfg.keyAdmin.clientSecret : '');
    if (!clientSecret) fail('Client secret is required.');
    const next = draft();
    next.keyAdmin = { clientId, clientSecret, tsgId };
    const g = createGateway(gatewayConfigFromEnv(keyAdminEnv(next)), { routes: KEY_ADMIN_ROUTES });
    const workspaces = await listWorkspaces(g, 'Superuser');
    if (!workspaces.length) fail('The key admin account signed in, but it cannot see any AI Gateway workspace. Give it the Superuser role on All Apps & Services, then check again.');
    let writes;
    try { writes = await g.userKeys.canWrite(workspaces[0].id); } catch (err) {
      fail(unreachable(err) ? unreachableText(err) : 'Strata Cloud Manager did not answer the key check. Try again in a few minutes.');
    }
    if (!writes) fail('The key admin account can read but not change keys. Give it the Superuser role on All Apps & Services, then check again.');
    const fresh = !next.portal.deliveryKey;
    if (fresh) next.portal.deliveryKey = newDeliveryKey();
    next.steps.keyadmin = now();
    save(next);
    return { ok: true, workspaces, redeploy: fresh };
  }

  /* ── Service keys (optional): which service keys each person sees, by a label in the key's default metadata ── */
  // metadataKeys: the labels to read (service_owner, say). owners: identifier → emails, for values that are
  // not email addresses (a team name, an employee number). An email in a value needs no entry.
  const IDENTIFIER = /^[^\s'",;]{1,200}$/;
  function serviceKeySettings(b) {
    const keys = Array.isArray(b.metadataKeys) ? b.metadataKeys.map(k => String(k).trim()).filter(Boolean) : [];
    if (!keys.length) fail('Add at least one metadata key, for example service_owner.');
    if (keys.length > 10) fail('Use up to 10 metadata keys.');
    const bad = keys.find(k => !METADATA_KEY.test(k));
    if (bad) fail(`${bad.slice(0, 64)} is not a metadata key. Use letters, numbers, dots, dashes and underscores.`);
    const src = b.owners ?? {};
    if (typeof src !== 'object' || Array.isArray(src)) fail('The list must map identifiers to email addresses.');
    if (Object.keys(src).length > 5000) fail('The list can hold up to 5000 identifiers.');
    const owners = Object.create(null);   // no prototype: an identifier such as __proto__ is just a name
    for (const [rawId, rawEmails] of Object.entries(src)) {
      const id = String(rawId).trim().toLowerCase();
      if (!IDENTIFIER.test(id)) fail(`${id.slice(0, 100) || 'An empty identifier'} cannot be used. Identifiers cannot contain spaces, commas, semicolons or quotes.`);
      const emails = [].concat(rawEmails).map(e => String(e).trim().toLowerCase()).filter(Boolean);
      if (!emails.length) fail(`${id} has no email address.`);
      const notEmail = emails.find(e => !isEmail(e));
      if (notEmail) fail(`${notEmail.slice(0, 100)}, for ${id}, is not an email address.`);
      owners[id] = [...new Set([...(owners[id] || []), ...emails])];
    }
    return { metadataKeys: [...new Set(keys)], owners };
  }
  // Every service key the settings hand to someone, in every workspace the service account can read, with the
  // people each one reaches. Run on settings not yet saved, so the admin sees what Save would do.
  async function previewServiceKeys(b) {
    needScm();
    const settings = serviceKeySettings(b);
    const workspaces = await listWorkspaces();
    const g = gateway();
    const found = await Promise.allSettled(workspaces.map(w => within(g.labelledServiceKeys(w, settings), 20)));
    const keys = [], skipped = [];
    workspaces.forEach((w, i) => {
      if (found[i].status === 'rejected') return skipped.push(w.name);
      for (const k of found[i].value) keys.push({ id: k.id, name: k.name, workspace: w.name, labels: k.labels,
        people: [...new Set(k.labels.flatMap(l => l.emails))].sort(), unknown: [...new Set(k.labels.flatMap(l => l.unknown))] });
    });
    keys.sort((a, b) => a.workspace.localeCompare(b.workspace) || a.name.localeCompare(b.name));
    return { keys, skipped, workspaces: workspaces.length };
  }
  function setupServiceKeys(b) {
    const next = draft();
    if (b.remove === true) {
      next.serviceKeys = emptyConfig().serviceKeys;
      delete next.steps.servicekeys;
      save(next);
      return { ok: true, removed: true };
    }
    next.serviceKeys = serviceKeySettings(b);
    next.steps.servicekeys = now();
    save(next);
    return { ok: true, serviceKeys: next.serviceKeys };
  }

  /* ── Keys: people's user keys, with the key admin account. The console never shows a key's value: a new
     value is sealed to the user portal's delivery key, and only the person it belongs to sees it there. ── */
  const auditFile = () => path.join(path.dirname(configPath), 'audit.log');
  const audit = (event, fields) => {
    const by = asker.getStore()?.user;
    if (store) return console.log(JSON.stringify({ audit: event, t: now(), ...(by && { by }), ...fields }));
    try { fs.appendFileSync(auditFile(), JSON.stringify({ audit: event, t: now(), ...(by && { by }), ...fields }) + '\n', { mode: 0o600 }); } catch (err) { console.error(`Could not write ${auditFile()}: ${err.message}`); }
  };
  const KEY_NAME = /^[A-Za-z0-9 ._-]{1,60}$/;
  const listed = xs => (xs.length <= 3 ? xs.join(', ') : `${xs.slice(0, 3).join(', ')} and ${xs.length - 3} more`);
  const keyError = (err, doing) => {
    if (err instanceof Fail) return err.message;
    if (err.upstream === 401 || err.upstream === 403) return 'The key admin account cannot change keys in this workspace. Give it the Superuser role on All Apps & Services.';
    const d = String(err.detail || '');
    if (/previous key version is still active/i.test(d)) return 'This key was rotated less than 30 minutes ago. Rotate it again once its old value stops working.';
    if (/expiry date must be in the future/i.test(d)) return 'Choose an end date in the future.';
    if (/invalid user_id/i.test(d)) return 'AI Gateway does not know this person in the workspace.';
    if (err.status === 404) return 'This key no longer exists. It may have been revoked.';
    if (unreachable(err)) return unreachableText(err);
    return `Strata Cloud Manager would not ${doing}${d ? `: ${d.replace(/\.$/, '')}` : ''}.`;
  };
  // The workspace, or a refusal. Writes check it against a fresh list, so a stale page cannot pick another.
  const keysWorkspace = async id => {
    const w = (await listWorkspaces(keyAdmin(), 'Superuser')).find(x => x.id === id);
    if (!w) fail('The key admin account cannot reach this workspace. Reload the page and choose again.');
    return w;
  };
  // Everyone in the workspace who can hold a personal key, with their keys: people synced from the directory,
  // people added in setup's People step, and anyone who already holds a user key there.
  async function keyPeople(w) {
    const g = keyAdmin();
    const [synced, keys] = await Promise.all([within(g.members(w.id), 20), within(g.listKeys(w, 'users'), 20)]);
    const byId = new Map();
    const person = id => byId.get(id) || byId.set(id, { userId: id, email: null, name: null, source: 'unknown', keys: [] }).get(id);
    for (const m of synced) {
      if (typeof m.id !== 'string' || !m.id) continue;
      Object.assign(person(m.id), { email: String(m.email || '').trim().toLowerCase() || null, name: [m.first_name, m.last_name].filter(Boolean).join(' ') || null, source: 'directory' });
    }
    for (const [email, id] of Object.entries(cfg.directory)) { const p = person(id); if (p.source !== 'directory') Object.assign(p, { email, source: 'added' }); }
    for (const k of keys) if (k.type === 'user' && k.user_id) person(k.user_id).keys.push(
      { id: k.id, name: k.name, key: k.key, status: k.status, created_at: k.created_at, expires_at: k.expires_at, last_rotated_at: k.last_rotated_at, sealed: k.sealed });
    // Key holders nobody can name are listed too, so their keys can be rotated or revoked; only named people get new keys.
    return [...byId.values()].sort((a, b) => (!a.email - !b.email) || String(a.email || a.userId).localeCompare(String(b.email || b.userId)));
  }
  // deployed: the last deploy check found a portal that holds the delivery key and somewhere to record which
  // keys it has shown (each is shown once), so people can see the keys made here.
  const deliveryState = () => {
    if (!cfg.portal.deliveryKey) return 'off';
    const last = cfg.deploy.lastCheck;
    return last?.delivery === deliveryFingerprint(cfg.portal.deliveryKey) && LASTING.includes(last?.reveals) ? 'deployed' : 'not_deployed';
  };
  // The workspace's service keys with an owner label, and who each reaches. Empty until Service keys is set up.
  async function keyServices(w) {
    if (!cfg.serviceKeys.metadataKeys.length) return [];
    return (await within(keyAdmin().labelledServiceKeys(w, cfg.serviceKeys), 20)).map(k => ({
      id: k.id, name: k.name, key: k.key, status: k.status, created_at: k.created_at, expires_at: k.expires_at,
      last_rotated_at: k.last_rotated_at, sealed: k.sealed, labels: k.labels.map(({ key, value }) => ({ key, value })),
      people: [...new Set(k.labels.flatMap(l => l.emails))].sort(), unknown: [...new Set(k.labels.flatMap(l => l.unknown))],
    })).sort((a, b) => a.name.localeCompare(b.name));
  }
  async function keysInfo(q) {
    const workspaces = await listWorkspaces(keyAdmin(), 'Superuser');
    const w = workspaces.find(x => x.id === q.get('workspace')) || workspaces[0] || null;
    // A service key list SCM refuses does not hide people's keys; the section says what went wrong instead.
    let servicesError = null;
    const [people, services] = w ? await Promise.all([keyPeople(w),
      keyServices(w).catch(err => { servicesError = keyError(err, 'list the service keys'); return []; })]) : [[], []];
    return { workspaces, workspace: w, people, services, servicesError, serviceKeys: cfg.serviceKeys.metadataKeys.length > 0,
      labelKeys: cfg.serviceKeys.metadataKeys, identifiers: Object.keys(cfg.serviceKeys.owners).sort(), delivery: deliveryState() };
  }

  // A person may get a new key only when the console can name them in that workspace.
  async function createKey(w, userId, name, expiresAt) {
    const g = keyAdmin();
    const who = (await keyPeople(w)).find(p => p.userId === userId && p.source !== 'unknown');
    if (!who) fail('Choose someone synced into this workspace or added in setup\'s People step.');
    const body = { name, user_id: userId, scopes: ['completions.write'], description: 'Made in AI User Portal',
      defaults: { metadata: { aiup: '1', ...(who.email && { _user: who.email }) } }, ...(expiresAt && { expires_at: expiresAt }) };
    const made = await g.userKeys.create(w.id, body);
    try {
      await g.userKeys.update(w.id, made.id, { description: sealForDescription(made.key, cfg.portal.deliveryKey, { workspaceId: w.id, userId, keyId: made.id }) });
    } catch (err) {
      // A key nobody can ever see is no use; take it back rather than leave it.
      await g.userKeys.remove(w.id, made.id).catch(() => {});
      throw err;
    }
    audit('key.create', { outcome: 'ok', ws: w.id, key_id: made.id, user_id: userId, email: who.email, name });
    return { id: made.id, email: who.email };
  }
  const futureDate = (v, label) => {
    if (v == null || v === '') return null;
    const t = new Date(String(v));
    if (Number.isNaN(t.getTime())) fail(`${label} is not a date.`);
    if (t.getTime() < Date.now() + 3_600_000) fail('Choose an end date at least an hour from now.');
    if (t.getTime() > Date.now() + 366 * 86_400_000) fail('Choose an end date within a year.');
    return t.toISOString();
  };
  const keyAction = (event, doing, fn) => async b => {
    if (!cfg.portal.deliveryKey) fail('Add a key admin account in Settings first.');
    const w = await keysWorkspace(b.workspaceId);
    try { return { ok: true, ...(await fn(w, b)) }; } catch (err) {
      audit(event, { outcome: 'error', ws: w.id, key_id: b.keyId ?? null, user_id: b.userId ?? null, reason: err.detail || err.message });
      fail(keyError(err, doing));
    }
  };
  // The key, checked to be a user key in this workspace before anything changes.
  const ownedKey = async (w, keyId) => {
    if (typeof keyId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(keyId)) fail('Choose a key.');
    const k = await keyAdmin().userKeys.get(w.id, keyId);
    if (!k?.user_id || k.workspace_id && k.workspace_id !== w.id) fail('This is not a personal key in this workspace.');
    return k;
  };
  // The key, checked to be a service key in this workspace that names its owners, before anything changes.
  const handedKey = async (w, keyId) => {
    if (typeof keyId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(keyId)) fail('Choose a key.');
    const k = await keyAdmin().serviceKeys.get(w.id, keyId);
    if (!k || k.user_id || k.workspace_id && k.workspace_id !== w.id) fail('This is not a service key in this workspace.');
    const people = serviceKeyLabels(k.defaults?.metadata, cfg.serviceKeys).flatMap(l => l.emails);
    if (!people.length) fail(`No one could see this key in the user portal. Give it a ${cfg.serviceKeys.metadataKeys.join(' or ')} label in Strata Cloud Manager that names its owners.`);
    return { ...k, people: [...new Set(people)] };
  };
  const keysApi = {
    // A new value for a service key, sealed into its description for the user portal, where each of its
    // owners can show it whenever they need it. The old value works 30 more minutes.
    handOff: keyAction('servicekey.rotate', 'rotate the key', async (w, b) => {
      if (!cfg.serviceKeys.metadataKeys.length) fail('Set up Service keys in Settings first.');
      const k = await handedKey(w, b.keyId);
      const g = keyAdmin();
      const r = await g.serviceKeys.rotate(w.id, k.id);
      try {
        await g.serviceKeys.update(w.id, k.id, { description: sealForDescription(r.key, cfg.portal.deliveryKey, serviceSeal(w.id, k.id)) });
      } catch (err) {
        audit('servicekey.rotate', { outcome: 'partial', ws: w.id, key_id: k.id, reason: 'not_delivered' });
        const until = r.key_transition_expires_at ? new Date(r.key_transition_expires_at).toISOString().slice(11, 16) + ' UTC' : 'in 30 minutes';
        fail(`The key was rotated, but its new value could not be handed off. The old value works until ${until}. Rotate again after that.`);
      }
      audit('servicekey.rotate', { outcome: 'ok', ws: w.id, key_id: k.id, people: k.people });
      return { oldWorksUntil: r.key_transition_expires_at || null, people: k.people };
    }),
    // A new service key for the people the admin names, by the label setup chose. Its value is sealed into its
    // description, as a hand-off would, so its owners can show it in the user portal; the console never sees it.
    createService: keyAction('servicekey.create', 'make the key', async (w, b) => {
      const { metadataKeys, owners } = cfg.serviceKeys;
      if (!metadataKeys.length) fail('Set up Service keys in Settings first.');
      const name = text(b.name, 'Key name', { max: 60 });
      if (!KEY_NAME.test(name)) fail('Name the key with up to 60 letters, numbers, spaces, dots, dashes or underscores.');
      const label = b.label == null || b.label === '' ? metadataKeys[0] : String(b.label);
      if (!metadataKeys.includes(label)) fail(`Choose one of your labels: ${metadataKeys.join(', ')}.`);
      const named = [...new Set((Array.isArray(b.owners) ? b.owners : String(b.owners ?? '').split(/[\s,;]+/))
        .map(x => String(x).trim().toLowerCase()).filter(Boolean))];
      if (!named.length) fail('Name at least one owner: an email address, or an identifier from your list.');
      if (named.length > 20) fail('Name up to 20 owners.');
      const odd = named.filter(t => !isOwnerEmail(t) && !Object.hasOwn(owners, t));
      if (odd.length) fail(`${listed(odd)} ${odd.length === 1 ? 'is not an email address or an identifier' : 'are not email addresses or identifiers'} from your list.`);
      const value = named.join(', ');
      const people = [...new Set(serviceKeyLabels({ [label]: value }, cfg.serviceKeys).flatMap(l => l.emails))];
      const expiresAt = futureDate(b.expiresAt, 'End date');
      const g = keyAdmin();
      const made = await g.serviceKeys.create(w.id, { name, scopes: ['completions.write'], description: 'Made in AI User Portal',
        defaults: { metadata: { aiup: '1', [label]: value } }, ...(expiresAt && { expires_at: expiresAt }) });
      try {
        await g.serviceKeys.update(w.id, made.id, { description: sealForDescription(made.key, cfg.portal.deliveryKey, serviceSeal(w.id, made.id)) });
      } catch (err) {
        // The key stays: it carries its label, and a hand-off gives it a value its owners can show.
        audit('servicekey.create', { outcome: 'partial', ws: w.id, key_id: made.id, name, reason: 'not_delivered' });
        fail(`${name} was made, but its value could not be handed off. Hand it off from the list to give its owners a value.`);
      }
      audit('servicekey.create', { outcome: 'ok', ws: w.id, key_id: made.id, name, label, people });
      return { id: made.id, name, people };
    }),
    create: keyAction('key.create', 'make the key', async (w, b) => {
      const name = text(b.name, 'Key name', { max: 60 });
      if (!KEY_NAME.test(name)) fail('Name the key with up to 60 letters, numbers, spaces, dots, dashes or underscores.');
      return createKey(w, String(b.userId || ''), name, futureDate(b.expiresAt, 'End date'));
    }),
    // A key for everyone the console can name in the workspace who has none yet, one at a time so a failure stops nothing else.
    createMissing: keyAction('key.create', 'make the keys', async w => {
      const missing = (await keyPeople(w)).filter(p => p.source !== 'unknown' && !p.keys.length);
      if (missing.length > 500) fail('More than 500 people have no key. Make keys for them in smaller groups.');
      const failed = [];
      let made = 0;
      for (const p of missing) {
        try { await createKey(w, p.userId, 'Personal key'); made++; } catch (err) { failed.push({ email: p.email, error: keyError(err, 'make the key') }); }
      }
      return { made, failed };
    }),
    rotate: keyAction('key.rotate', 'rotate the key', async (w, b) => {
      const k = await ownedKey(w, b.keyId);
      const g = keyAdmin();
      const r = await g.userKeys.rotate(w.id, k.id);
      try {
        await g.userKeys.update(w.id, k.id, { description: sealForDescription(r.key, cfg.portal.deliveryKey, { workspaceId: w.id, userId: k.user_id, keyId: k.id }) });
      } catch (err) {
        audit('key.rotate', { outcome: 'partial', ws: w.id, key_id: k.id, user_id: k.user_id, reason: 'not_delivered' });
        const until = r.key_transition_expires_at ? new Date(r.key_transition_expires_at).toISOString().slice(11, 16) + ' UTC' : 'in 30 minutes';
        fail(`The key was rotated, but its new value could not be delivered. The old value works until ${until}. Rotate again after that, or revoke the key.`);
      }
      audit('key.rotate', { outcome: 'ok', ws: w.id, key_id: k.id, user_id: k.user_id });
      return { oldWorksUntil: r.key_transition_expires_at || null };
    }),
    expire: keyAction('key.expire', 'set the end date', async (w, b) => {
      const k = await ownedKey(w, b.keyId);
      const at = futureDate(b.expiresAt, 'End date');
      if (!at) fail('Choose an end date.');
      await keyAdmin().userKeys.update(w.id, k.id, { expires_at: at });
      audit('key.expire', { outcome: 'ok', ws: w.id, key_id: k.id, user_id: k.user_id, expires_at: at });
      return { expiresAt: at };
    }),
    revoke: keyAction('key.revoke', 'revoke the key', async (w, b) => {
      const k = await ownedKey(w, b.keyId);
      await keyAdmin().userKeys.remove(w.id, k.id);
      audit('key.revoke', { outcome: 'ok', ws: w.id, key_id: k.id, user_id: k.user_id });
      return {};
    }),
  };

  /* ── JWT: people and apps call AI Gateway with tokens from the customer's identity provider ── */
  // AI Gateway checks a token's signature against the organisation's keys. The console copies the provider's
  // public signing keys there, next to any keys someone else put there, and remembers the key IDs it copied
  // (cfg.jwt.kids), so Update and Turn off change only those. It never changes the organisation's JWKS URL.
  // AI Gateway takes RS256 tokens signed with RSA keys of 2048 bits or more, so only those are copied.
  const KID = /^[\x21-\x7e]{1,200}$/;
  const signingKeys = jwks => (Array.isArray(jwks?.keys) ? jwks.keys : [])
    .filter(k => k && k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256') && typeof k.kid === 'string' && KID.test(k.kid)
      && typeof k.n === 'string' && typeof k.e === 'string' && Buffer.from(k.n, 'base64url').length >= 256)
    .map(({ kid, n, e }) => ({ kty: 'RSA', kid, use: 'sig', alg: 'RS256', n, e }));
  // The keys are read where the console reaches the provider (backchannelOf); jwksUri is the address as published.
  async function providerKeys(issuer) {
    const via = backchannelOf(issuer);
    const d = await discover(issuer, via);
    if (String(d.issuer || '').replace(/\/+$/, '') !== issuer) fail(`Your identity provider calls itself ${d.issuer || '(no issuer)'}, but the issuer is ${issuer}. Enter it exactly as your provider shows it.`);
    let published, at;
    try { published = new URL(d.jwks_uri); at = new URL(viaBackchannel(d.jwks_uri, issuer, via)); } catch { fail(`The OpenID configuration of ${issuer} names no jwks_uri, so its signing keys cannot be read.`); }
    const viaBack = !!via && (at.href !== published.href || underBase(d.jwks_uri, via));
    if (!(viaBack || published.protocol === 'https:' || (published.protocol === 'http:' && isLocalHost(published.hostname)))) fail(`Your identity provider publishes its signing keys at ${published.href}, which is not https://.`);
    let r;
    try { r = await timed(at, { redirect: 'error' }, 10); } catch (err) { fail(`Could not read your identity provider's signing keys at ${at.href}: ${netReason(err, 10)}.`); }
    if (!r.ok) fail(`Your identity provider answered HTTP ${r.status} at ${at.href}.`);
    const keys = signingKeys(await r.json().catch(() => null));
    if (!keys.length) fail(`Your identity provider publishes no RSA signing key of 2048 bits or more at ${at.href}. AI Gateway accepts only RS256 tokens signed with one.`);
    if (keys.length > 20) fail(`Your identity provider publishes ${keys.length} signing keys. AI Gateway can hold up to 20 from one provider.`);
    return { jwksUri: published.href, keys };
  }
  // The organisations of the workspaces the key admin can reach: on a tenant, one.
  // strict: every workspace must say, or none is used. Changing the organisations' signing keys must reach all
  // of them, or turning JWT off would miss the one it could not read.
  async function orgIds(g, who = 'The key admin account', role = 'Superuser', { strict = false } = {}) {
    const ws = await listWorkspaces(g, role);
    const details = await Promise.all(ws.map(w => within(g.wsDetail(w.id), 20).catch(() => null)));
    if (strict && details.some(d => !d)) fail(`${who} could not read every workspace's organisation. Try again in a few minutes.`);
    const ids = [...new Set(details.map(d => d?.organisation_id).filter(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)))];
    if (!ids.length) fail(`${who} cannot read which organisation its workspaces belong to.`);
    return ids;
  }
  // Whether AI Gateway already takes this provider's tokens without the console: the organisation's JWKS URL is
  // the provider's, or it holds every signing key the provider publishes now and someone else added them. Read
  // with the console's own View Only account, so it needs no key admin. by: 'jwks_url' | 'keys' | null; held: how
  // many of the provider's current keys someone else added, when not all.
  const sameUrl = (a, b) => { try { return new URL(a).href.replace(/\/+$/, '') === new URL(b).href.replace(/\/+$/, ''); } catch { return false; } };
  async function outsideTrust(issuer) {
    const { jwksUri, keys } = await providerKeys(issuer);
    const g = gateway();
    const orgs = await orgIds(g, 'The service account', 'View Only Administrator');
    let held;
    try { held = await Promise.all(orgs.map(o => within(g.tenant.jwtTrust(o), 20))); } catch (err) {
      fail(err.upstream === 401 || err.upstream === 403 ? 'The service account may not read which tokens AI Gateway takes. Give it the View Only Administrator role on All Apps & Services.'
        : unreachable(err) ? unreachableText(err) : 'Strata Cloud Manager did not say which tokens AI Gateway takes.');
    }
    const ours = new Set(cfg.jwt.kids), kids = keys.map(k => k.kid);
    const added = h => kids.filter(k => h.kids.includes(k) && !ours.has(k)).length;
    const each = held.map(h => (sameUrl(h.jwksUrl, jwksUri) ? 'jwks_url' : added(h) === kids.length ? 'keys' : null));
    const by = each.every(Boolean) ? each[0] : null;
    return { trusted: !!by, by, keys: kids.length, held: by ? kids.length : Math.min(...held.map(added)) };
  }
  // The sign-in provider's trust, checked now and recorded (cfg.jwt.trusted), so the user portal's settings follow
  // it. A check that could not finish leaves the record as it was, and says why.
  async function checkOutsideTrust(issuer = cfg.sso.issuer) {
    if (!issuer || !cfg.scm.clientId) return null;
    let t;
    try { t = await outsideTrust(issuer); } catch (err) { return { trusted: outsideJwt(cfg), error: err instanceof Fail ? err.message : 'Could not check which tokens AI Gateway takes.' }; }
    const was = cfg.jwt.trusted;
    if (t.trusted !== !!was || (t.trusted && (was.issuer !== issuer || was.by !== t.by))) {
      save({ ...draft(), jwt: { ...cfg.jwt, trusted: t.trusted ? { issuer, by: t.by, at: now() } : null } });
    }
    return t;
  }
  const jwtError = (err, doing) => {
    if (err instanceof Fail) return err.message;
    if (err.upstream === 401 || err.upstream === 403) return `The key admin account may not ${doing}. Give it the Superuser role on All Apps & Services.`;
    if (unreachable(err)) return unreachableText(err);
    return `Strata Cloud Manager would not ${doing}${err.detail ? `: ${String(err.detail).replace(/\.$/, '')}` : ''}.`;
  };
  async function jwtInfo() {
    const g = keyAdmin(), j = cfg.jwt;
    // outside: whether AI Gateway took the sign-in provider's tokens already, without the console.
    const outside = await checkOutsideTrust();
    const out = { enabled: !!j.enabled, issuer: j.issuer || cfg.sso.issuer, signInIssuer: cfg.sso.issuer || null, scope: j.scope || JWT_SCOPE,
      at: j.at, kids: j.kids, outside, forPeople: jwtForPeople(cfg), lead: jwtLead(cfg), deployed: jwtDeployed() };
    try { out.orgs = await orgIds(g); } catch (err) { return { ...out, error: jwtError(err, 'read the organisation') }; }
    if (!j.enabled) return out;
    // What AI Gateway holds now, and what the provider publishes now: a provider that rotated its keys needs Update.
    const [held, published] = await Promise.allSettled([Promise.all(out.orgs.map(o => within(g.orgKeys.get(o), 20))), providerKeys(j.issuer)]);
    if (held.status === 'fulfilled') out.missing = j.kids.filter(kid => held.value.some(h => !h.keys.some(k => k.kid === kid)));
    else out.gatewayError = jwtError(held.reason, 'read the organisation\'s signing keys');
    if (published.status === 'fulfilled') {
      const now = published.value.keys.map(k => k.kid);
      out.changed = now.length !== j.kids.length || now.some(kid => !j.kids.includes(kid));
      out.providerKeys = now.length;
    } else out.providerError = published.reason?.message || 'Could not read your identity provider\'s signing keys.';
    return out;
  }
  // Whether the last deploy check found the user portal handing out tokens the way the settings say.
  const jwtDeployed = () => { const c = cfg.deploy.lastCheck; return c?.jwt === true && !!c.jwtFirst === (jwtLead(cfg) === 'tokens'); };
  // What the user portal puts first while people get tokens: 'tokens' (API keys behind a link) or 'both'.
  function setJwtLead(b) {
    if (!jwtForPeople(cfg)) fail('People get no tokens yet: AI Gateway does not take tokens from your sign-in provider.');
    if (!JWT_LEADS.includes(b.lead)) fail('Choose tokens, or tokens and keys.');
    save({ ...draft(), jwt: { ...cfg.jwt, lead: b.lead } });
    return { ok: true, lead: jwtLead(cfg) };
  }
  // Turn on, or Update: copy the provider's keys now, replacing the ones copied before.
  // One JWT change at a time: Turn on, Update and Turn off each read the keys, then write them.
  let jwtQueue = Promise.resolve();
  const oneJwtChange = fn => { const run = jwtQueue.catch(() => {}).then(fn); jwtQueue = run; return run; };
  const jwtOn = b => oneJwtChange(() => jwtOnNow(b));
  const jwtOff = () => oneJwtChange(() => jwtOffNow());
  async function jwtOnNow(b) {
    const g = keyAdmin();
    const issuer = httpsUrl(b.issuer ?? (cfg.jwt.issuer || cfg.sso.issuer), 'Issuer', 'https://login.example.com');
    const scope = text(b.scope ?? cfg.jwt.scope, 'Scope', { required: false, max: 200 }) || JWT_SCOPE;
    if (!/^[\x21-\x7e]+( [\x21-\x7e]+)*$/.test(scope) || /["\\]/.test(scope)) fail('Scope is one or more names split by spaces, without quotes.');
    const event = cfg.jwt.enabled ? 'jwt.update' : 'jwt.on';
    const { jwksUri, keys } = await providerKeys(issuer);
    const orgs = await orgIds(g, undefined, undefined, { strict: true });
    const before = cfg.jwt.kids, kids = keys.map(k => k.kid);
    // Every organisation is read before any is written, so a clash stops the change before it starts.
    let held;
    try { held = await Promise.all(orgs.map(async o => [o, (await g.orgKeys.get(o)).keys])); } catch (err) {
      audit(event, { outcome: 'error', orgs, issuer, reason: err.detail || err.message });
      fail(jwtError(err, 'read the organisation\'s signing keys'));
    }
    // A key someone else added with the same ID but another value: refuse, rather than replace it.
    const clash = keys.find(k => held.some(([, h]) => h.some(x => x.kid === k.kid && x.n !== k.n && !before.includes(x.kid))));
    if (clash) fail(`AI Gateway already holds another key with the ID ${clash.kid}. Remove it in Strata Cloud Manager, then try again.`);
    // The same key someone else added already: it stays theirs, so turning JWT off leaves it.
    const theirs = new Set(keys.filter(k => held.some(([, h]) => h.some(x => x.kid === k.kid && !before.includes(x.kid)))).map(k => k.kid));
    const ours = kids.filter(kid => !theirs.has(kid));
    // Recorded before anything is written, so keys copied by a run that fails half way are still removed later.
    save({ ...draft(), jwt: { ...cfg.jwt, kids: [...new Set([...before, ...ours])] } });
    const written = [];
    try {
      for (const [o, h] of held) {
        const others = h.filter(x => !before.includes(x.kid) && !kids.includes(x.kid));
        const mine = h.filter(x => theirs.has(x.kid));   // kept as they are
        written.push([o, h]);
        await g.orgKeys.set(o, [...others, ...mine, ...keys.filter(k => !theirs.has(k.kid))]);
        const back = (await g.orgKeys.get(o)).keys;
        if (!kids.every(kid => back.some(k => k.kid === kid))) fail('AI Gateway did not keep the signing keys. Try again. If it happens again, add them in Strata Cloud Manager.');
      }
    } catch (err) {
      // Put back what each organisation held, so a change that stops half way leaves nothing behind.
      let restored = true;
      for (const [o, h] of written.reverse()) { try { await g.orgKeys.set(o, h); } catch { restored = false; } }
      if (restored) save({ ...draft(), jwt: { ...cfg.jwt, kids: before } });
      audit(event, { outcome: 'error', orgs, issuer, restored, reason: err.detail || err.message });
      fail(jwtError(err, 'change the organisation\'s signing keys'));
    }
    save({ ...draft(), jwt: { ...cfg.jwt, enabled: true, issuer, scope, jwksUri, kids: ours, at: now() } });
    audit(event, { outcome: 'ok', orgs, issuer, kids: ours });
    return { ok: true, keys: kids.length, forPeople: jwtForPeople(cfg) };
  }
  // Turn off: remove the keys the console copied. Tokens AI Gateway already checked work until they expire.
  async function jwtOffNow() {
    const g = keyAdmin(), kids = cfg.jwt.kids;
    let orgs = [];
    try {
      if (kids.length) {
        orgs = await orgIds(g, undefined, undefined, { strict: true });
        for (const o of orgs) {
          const held = (await g.orgKeys.get(o)).keys;
          const keep = held.filter(k => !kids.includes(k.kid));
          if (keep.length === held.length) continue;
          await g.orgKeys.set(o, keep);
          if ((await g.orgKeys.get(o)).keys.some(k => kids.includes(k.kid))) fail('AI Gateway kept the signing keys. Try again. If it happens again, remove them in Strata Cloud Manager.');
        }
      }
    } catch (err) {
      audit('jwt.off', { outcome: 'error', orgs, reason: err.detail || err.message });
      fail(jwtError(err, 'change the organisation\'s signing keys'));
    }
    save({ ...draft(), jwt: { ...cfg.jwt, enabled: false, kids: [], at: now() } });
    audit('jwt.off', { outcome: 'ok', orgs, kids });
    return { ok: true };
  }

  /* ── Demo: a Keycloak on this computer as the sign-in provider (demo-idp.js) ── */
  // Starting takes a while (a download the first time, then Keycloak's own start), so it runs on its own and the
  // Demo page asks how far it got. demoJob.phase: checking | downloading | starting | waiting | configuring, or null.
  // With demoAt, the Keycloak runs on its own at a URL: no Docker, nothing to start or stop, and the console only
  // sets up its demo realm. Its admin password stays in the environment, never in the setup file or a response.
  const demoDocker = demo.docker || demoIdp.dockerCli();
  let demoJob = { phase: null, error: null };
  // 127.0.0.1, the address Docker publishes Keycloak on: localhost could reach another program on ::1 first.
  // demoBase is where the console calls Keycloak; demoPublic is where browsers do, and what the issuer is made of.
  const demoBase = () => demoAt?.url || demo.baseUrl || `http://127.0.0.1:${cfg.demo.port}`;
  const demoPublic = () => demoAt?.publicUrl || demoBase();
  // A container started before 1.17 knows itself as localhost. Only with real Docker (no demo.baseUrl).
  const demoOldHost = async () => {
    if (demo.baseUrl || demoAt) return false;
    const r = await demoDocker(['inspect', '-f', '{{range .Config.Env}}{{println .}}{{end}}', demoIdp.DEMO_CONTAINER], { timeout: 15_000 }).catch(() => null);
    return !!r && r.code === 0 && !String(r.out).split('\n').includes(`KC_HOSTNAME=${demoBase()}`);
  };
  const demoIssuer = () => (demoAt || cfg.demo.port || demo.baseUrl ? `${demoPublic()}/realms/${demoIdp.DEMO_REALM}` : null);
  const demoSignsIn = () => !!demoIssuer() && cfg.sso.issuer === demoIssuer();
  // A Keycloak at a URL that browsers reach at another address: the console and the user portal's server reach its
  // realm at the address they share with it (AIUP_DEMO_KEYCLOAK_URL), not the public one.
  const demoBackchannel = () => (demoAt && demoAt.url !== demoAt.publicUrl ? `${demoAt.url}/realms/${demoIdp.DEMO_REALM}` : '');
  const demoJwt = () => !!demoIssuer() && cfg.jwt.enabled && cfg.jwt.issuer === demoIssuer();
  // The demo's backchannel address follows AIUP_DEMO_KEYCLOAK_URL: "Use for sign-in" saved the one it had then, and a
  // console started with another (or with the same internal and public URL) would keep calling, and deploying, the old.
  if (demoAt && !(cfg.demo.port || cfg.demo.adminPassword) && demoSignsIn() && (cfg.sso.backchannelUrl || '') !== demoBackchannel()) {
    const next = draft();
    next.sso = { ...next.sso, backchannelUrl: demoBackchannel() };
    save(next);
  }
  // A setup that ran the demo in Docker, opened by a console set to a Keycloak at a URL. Taking it over would drop
  // the container's admin password and leave sign-in and AI Gateway on the Docker issuer, so every demo action
  // refuses until the Docker demo is removed by a console without the URL.
  const demoDockerLeft = () => !!demoAt && !!(cfg.demo.port || cfg.demo.adminPassword);
  const demoDockerLeftText = () => `This setup has a demo provider in Docker${cfg.demo.port ? ` on port ${cfg.demo.port}` : ''}. Open the admin console without ${demoIdp.DEMO_ENV.url}, remove it on Demo, then come back.`;
  const demoNotDocker = () => { if (demoDockerLeft()) fail(demoDockerLeftText()); };
  const demoKc = () => (demoAt ? demoIdp.keycloakAdmin(demoAt.url, demoAt.adminPassword, fetch, demoAt.adminUser) : demoIdp.keycloakAdmin(demoBase(), cfg.demo.adminPassword));
  // The preview's addresses on this computer, and the user portal's. Behind a proxy there is no preview, so a hosted
  // demo realm sends people back to the portal's own address only.
  const demoRedirects = () => [...new Set([...(proxy ? [] : Array.from({ length: 11 }, (_, i) => `http://localhost:${3000 + i}/auth/callback`)),
    ...(cfg.portal.publicUrl ? [`${cfg.portal.publicUrl}/auth/callback`] : [])])];
  // The demo client must allow the user portal's address, which may have changed a moment ago.
  const demoAllow = async () => {
    try { await demoIdp.provision(demoKc(), { clientSecret: cfg.demo.clientSecret, redirectUris: demoRedirects(), orgId: (await orgIds(gateway(), 'The service account', 'View Only Administrator'))[0] }); }
    catch (err) { fail(demoFail(err, 'allow the user portal\'s address')); }
  };
  // The user portal's saved address, as far as the console can use it: behind a proxy no portal runs next to the
  // console, so a loopback address saved earlier counts as none.
  const portalAddressHere = () => {
    const u = cfg.portal.publicUrl;
    return proxy && u && isLocalHost(new URL(u).hostname) ? '' : u;
  };
  const demoFail = (err, doing) => (err instanceof Fail ? err.message : err instanceof demoIdp.KeycloakError ? err.message
    : err.code === 'NO_DOCKER' ? 'Demo mode needs Docker. Install Docker Desktop, start it, then try again.' : `The demo provider could not ${doing}: ${err.message}`);
  async function demoContainer() {
    if (demoAt) return { docker: null, container: null };
    try {
      const r = await demoDocker(['inspect', '-f', '{{.State.Status}}', demoIdp.DEMO_CONTAINER], { timeout: 15_000 });
      if (r.code === 0) return { docker: 'ok', container: r.out || 'unknown' };
      return { docker: demoIdp.daemonDown(r.err) ? 'stopped' : 'ok', container: 'missing' };
    } catch (err) {
      if (err.code === 'NO_DOCKER') return { docker: 'missing', container: 'missing' };
      throw err;
    }
  }
  // A Keycloak at a URL: 'ok' with the demo realm, 'no-realm' without it (it started again with an empty
  // database, or was never set up), 'down' when it does not answer.
  async function demoRealm() {
    try {
      const r = await timed(`${demoAt.url}/realms/${demoIdp.DEMO_REALM}/.well-known/openid-configuration`, {}, 5);
      return r.ok ? 'ok' : r.status === 404 ? 'no-realm' : 'down';
    } catch { return 'down'; }
  }
  const demoLive = async () => (demoAt ? (await demoRealm()) === 'ok' : (await demoContainer()).container === 'running');
  // heal: only when the Demo page asks (GET /api/demo). Actions that answer with the state (Remove among them) must
  // not start a set-up halfway through what they do.
  async function demoState({ heal = false } = {}) {
    let where;
    if (demoAt) {
      const realm = demoJob.phase ? null : await demoRealm();
      // A viewer only looks: the realm comes back when an editor opens Demo, or when the console starts.
      if (heal && realm === 'no-realm' && asker.getStore()?.role !== 'viewer') demoHeal();
      const busy = !!demoJob.phase;
      where = { mode: 'url', docker: null, container: null, keycloak: busy ? 'starting' : realm, running: !busy && realm === 'ok' && !!cfg.demo.at };
    } else {
      const busy = !!demoJob.phase;
      const { docker, container } = busy ? { docker: 'ok', container: 'starting' } : await demoContainer();
      where = { mode: 'docker', docker, container, keycloak: null, running: container === 'running' && !!cfg.demo.at };
    }
    const issuer = demoIssuer(), base = issuer ? demoPublic() : null;
    return {
      phase: demoJob.phase, error: demoJob.error || (demoDockerLeft() ? demoDockerLeftText() : null), ...where, provisionedAt: cfg.demo.at || null,
      issuer, url: base, adminUrl: base && `${base}/admin/master/console/#/${demoIdp.DEMO_REALM}`,
      admin: !demoAt && cfg.demo.adminPassword ? { username: 'admin', password: cfg.demo.adminPassword } : null,
      clientId: demoIdp.DEMO_CLIENT, tokenMinutes: demoIdp.DEMO_TOKEN_MINUTES,
      people: cfg.demo.people.map(p => ({ email: p.email, password: p.password, outsider: p.email === demoIdp.OUTSIDER })),
      signIn: demoSignsIn(), otherSignIn: !demoSignsIn() && cfg.steps.sso ? cfg.sso.issuer : null, before: cfg.demo.ssoBefore?.sso?.issuer || null,
      keyAdmin: !!(cfg.keyAdmin.clientId && cfg.keyAdmin.clientSecret),
      jwt: { on: demoJwt(), other: cfg.jwt.enabled && !demoJwt() ? cfg.jwt.issuer : null },
      local: localState(), gatewayUrl: cfg.gateway.url, publicUrl: portalAddressHere() || null,
    };
  }
  // Keycloak answers its OpenID configuration once it is ready to sign people in.
  async function demoReady(seconds = 180) {
    const until = Date.now() + seconds * 1000;
    while (Date.now() < until) {
      try { if ((await timed(`${demoBase()}/realms/master/.well-known/openid-configuration`, {}, 5)).ok) return; } catch { /* not yet */ }
      if (demoAt) { await new Promise(r => setTimeout(r, 1000)); continue; }
      const st = await demoContainer();
      if (st.container !== 'running') {
        const logs = await demoDocker(['logs', '--tail', '5', demoIdp.DEMO_CONTAINER]).catch(() => ({ err: '' }));
        fail(`Keycloak stopped while it was starting: ${demoIdp.firstLine(logs.err || logs.out)}`);
      }
      await new Promise(r => setTimeout(r, 1000));
    }
    if (demoAt) fail(`Keycloak at ${demoAt.url} did not answer in ${seconds} seconds. Check that it runs and that ${demoIdp.DEMO_ENV.url} is its address, then try again.`);
    fail(`Keycloak did not get ready in ${seconds} seconds. Try again; the first start after a download can take longer.`);
  }
  async function demoProvision() {
    const [orgId] = await orgIds(gateway(), 'The service account', 'View Only Administrator');
    const kc = demoKc();
    await demoIdp.provision(kc, { clientSecret: cfg.demo.clientSecret, redirectUris: demoRedirects(), orgId });
    await demoIdp.syncPeople(kc, cfg.demo.people);
    save({ ...draft(), demo: { ...cfg.demo, at: now() } });
  }
  // A Keycloak at a URL: wait for it to answer, then set up the realm, the client and the people, keeping the client
  // secret and the people's passwords, so a realm lost when Keycloak started again comes back as it was. Keycloak
  // makes new signing keys for a new realm: with JWT on for it, AI Gateway gets them too.
  async function demoRunAt() {
    demoNotDocker();
    const next = draft();
    next.demo = { ...next.demo, port: null, adminPassword: '', clientSecret: next.demo.clientSecret || demoIdp.demoSecret(32),
      people: next.demo.people.length ? next.demo.people : [{ email: demoIdp.OUTSIDER, password: demoIdp.demoPassword() }] };
    save(next);
    demoJob.phase = 'waiting';
    await demoReady(demo.readySeconds ?? 120);
    demoJob.phase = 'configuring';
    const fresh = (await demoRealm()) !== 'ok';
    await demoProvision();
    if (fresh && demoJwt()) await jwtOn({ issuer: demoIssuer(), scope: cfg.jwt.scope });
  }
  async function demoRun() {
    if (demoAt) return demoRunAt();
    const v = await demoDocker(['version', '--format', '{{.Server.Version}}'], { timeout: 20_000 });
    if (v.code !== 0) fail(demoIdp.daemonDown(v.err) ? 'Docker is installed but not running. Start Docker, then try again.' : `Docker did not answer: ${demoIdp.firstLine(v.err)}`);
    const fresh = !cfg.demo.adminPassword;
    const port = cfg.demo.port || await demoIdp.freePort();
    if (!port) fail('Ports 8180 to 8199 are all in use on this computer. Stop a program that uses one of them, then try again.');
    const next = draft();
    next.demo = { ...next.demo, port, adminPassword: next.demo.adminPassword || demoIdp.demoSecret(24), clientSecret: next.demo.clientSecret || demoIdp.demoSecret(32),
      people: next.demo.people.length ? next.demo.people : [{ email: demoIdp.OUTSIDER, password: demoIdp.demoPassword() }] };
    save(next);
    let { container } = await demoContainer();
    // A container left from an earlier demo has another admin password; this one starts over.
    if ((fresh && container !== 'missing') || (container !== 'missing' && await demoOldHost())) { await demoDocker(['rm', '-f', demoIdp.DEMO_CONTAINER]); container = 'missing'; }
    if (container === 'missing') {
      if ((await demoDocker(['image', 'inspect', '--format', '{{.Id}}', demoIdp.DEMO_IMAGE])).code !== 0) {
        demoJob.phase = 'downloading';
        const p = await demoDocker(['pull', demoIdp.DEMO_IMAGE], { timeout: 20 * 60_000 });
        if (p.code !== 0) fail(`Docker could not download Keycloak: ${demoIdp.firstLine(p.err)}`);
      }
      demoJob.phase = 'starting';
      const r = await demoDocker(demoIdp.runArgs(port), { env: { KC_BOOTSTRAP_ADMIN_PASSWORD: cfg.demo.adminPassword }, timeout: 120_000 });
      if (r.code !== 0) {
        await demoDocker(['rm', '-f', demoIdp.DEMO_CONTAINER]).catch(() => {});
        fail(/port is already allocated|address already in use/i.test(r.err) ? `Port ${port} is in use on this computer. Stop the program that uses it, then try again.`
          : `Docker could not start Keycloak: ${demoIdp.firstLine(r.err)}`);
      }
    } else if (container !== 'running') {
      demoJob.phase = 'starting';
      const r = await demoDocker(['start', demoIdp.DEMO_CONTAINER]);
      if (r.code !== 0) fail(`Docker could not start Keycloak: ${demoIdp.firstLine(r.err)}`);
    }
    demoJob.phase = 'starting';
    await demoReady();
    demoJob.phase = 'configuring';
    await demoProvision();
    // A new container has new signing keys: with JWT on for the demo provider, AI Gateway gets them too.
    if (demoJwt()) await jwtOn({ issuer: demoIssuer(), scope: cfg.jwt.scope });
  }
  function demoKick(again = false) {
    demoJob = { phase: demoAt ? 'waiting' : 'checking', error: null };
    demoRun().then(() => { audit('demo.start', { outcome: 'ok', port: cfg.demo.port, ...(again && { again }) }); demoJob = { phase: null, error: null }; },
      err => { audit('demo.start', { outcome: 'error', reason: err.message, ...(again && { again }) }); demoJob = { phase: null, error: demoFail(err, 'start') }; });
  }
  function demoStart() {
    if (demoJob.phase) return demoState();
    needScm();
    demoKick();
    return demoState();
  }
  // A Keycloak at a URL may keep no database, so its realm is gone each time it starts again. A console that set it
  // up before sets it up again when it starts, and whenever it finds the realm missing.
  function demoHeal() {
    if (!demoAt || demoJob.phase || !cfg.demo.at || !cfg.steps.scm || demoDockerLeft()) return;
    demoKick(true);
  }
  const demoIdle = () => { if (demoJob.phase) fail('Wait for the demo provider to finish starting.'); };
  async function demoStop() {
    demoIdle();
    if (demoAt) fail(`Keycloak at ${demoAt.publicUrl} runs on its own, so the console does not stop it. Remove takes the demo realm out of it.`);
    const r = await demoDocker(['stop', demoIdp.DEMO_CONTAINER], { timeout: 60_000 }).catch(err => fail(demoFail(err, 'stop')));
    if (r.code !== 0 && !/no such container/i.test(r.err)) fail(`Docker could not stop the demo provider: ${demoIdp.firstLine(r.err)}`);
    audit('demo.stop', { outcome: 'ok' });
    return demoState();
  }
  const demoUp = async () => {
    demoIdle();
    if (demoAt && cfg.demo.at) {
      demoNotDocker();
      const realm = await demoRealm();
      if (realm === 'down') fail(`Keycloak at ${demoAt.url} does not answer. Check that it runs, then try again.`);
      // Keycloak started again without its database: set the realm up again before going on. The job is marked
      // busy first, so a request that comes in meanwhile waits instead of setting it up a second time.
      if (realm === 'no-realm') {
        demoIdle();
        demoJob = { phase: 'configuring', error: null };
        try { await demoProvision(); if (demoJwt()) await jwtOn({ issuer: demoIssuer(), scope: cfg.jwt.scope }); } catch (err) { fail(demoFail(err, 'set up its realm again')); }
        finally { demoJob = { phase: null, error: null }; }
        audit('demo.start', { outcome: 'ok', again: true });
      }
      return;
    }
    if (!cfg.demo.at || (await demoContainer()).container !== 'running') fail('Start the demo provider first.');
    if (await demoOldHost()) fail('The demo provider still runs at its old address. Stop it and start it again.');
  };
  // Who is in the demo provider: the people the admin chose, and the outsider, each with a password of their own.
  async function demoPeople(b) {
    demoIdle();
    const emails = [...new Set((Array.isArray(b.emails) ? b.emails : []).map(e => String(e).trim().toLowerCase()).filter(Boolean))];
    if (emails.length > 50) fail('Add up to 50 people.');
    const bad = emails.find(e => !isEmail(e));
    if (bad) fail(`${bad} is not an email address.`);
    const had = new Map(cfg.demo.people.map(p => [p.email, p]));
    const keep = e => had.get(e) || { email: e, password: demoIdp.demoPassword() };
    const people = [...emails.filter(e => e !== demoIdp.OUTSIDER).map(keep), keep(demoIdp.OUTSIDER)];
    save({ ...draft(), demo: { ...cfg.demo, people } });
    if (cfg.demo.at && await demoLive()) {
      try { await demoIdp.syncPeople(demoKc(), people); } catch (err) { fail(demoFail(err, 'change its people')); }
    }
    audit('demo.people', { outcome: 'ok', people: people.map(p => p.email) });
    return demoState();
  }
  // People who can sign in to the user portal: members found in the workspaces, for the People list to offer.
  async function demoSuggestions() {
    try {
      const p = await people();
      return { emails: p.people.filter(x => x.email && x.source !== 'unknown').map(x => ({ email: x.email, workspaces: x.workspaces })).slice(0, 200) };
    } catch { return { emails: [] }; }
  }
  // Use the demo provider for sign-in, keeping the admin's own settings to put back; or put them back. A user
  // portal running on this computer restarts, so it signs in the new way at once.
  async function demoSignIn(b) {
    const restart = async () => { if (local) { stopLocal(); await startLocal().catch(() => {}); } };
    if (b.use === false) {
      if (!demoSignsIn()) return demoState();
      const before = cfg.demo.ssoBefore, next = draft();
      if (before?.sso?.issuer) { next.sso = before.sso; next.portal = { ...next.portal, publicUrl: fixedPortal || before.publicUrl || next.portal.publicUrl }; next.steps.sso = before.step || now(); }
      else { next.sso = emptyConfig().sso; delete next.steps.sso; }
      next.demo = { ...next.demo, ssoBefore: null };
      save(next);
      audit('demo.signin', { outcome: 'ok', use: false, back_to: before?.sso?.issuer || null });
      if (local) { stopLocal(); if (cfg.steps.sso) await startLocal().catch(() => {}); }
      return demoState();
    }
    // The user portal's address: the install's, the one given, the one saved, or on this computer the preview's. Behind
    // a proxy no portal runs next to the console, so the admin gives it, and a loopback address is refused.
    const given = String(b.publicUrl ?? '').trim();
    const publicUrl = fixedPortal || (given ? portalAddress(given, 'User portal address', 'https://portal.example.com')
      : portalAddressHere() || (proxy ? fail(`Enter the user portal address: where people will open it, such as ${PORTAL_EXAMPLE}.`) : 'http://localhost:3000'));
    if (proxy && isLocalHost(new URL(publicUrl).hostname)) fail(`No user portal runs next to this console. Enter the address people will open, such as ${PORTAL_EXAMPLE}.`);
    await demoUp();
    const next = draft();
    if (!demoSignsIn()) next.demo = { ...next.demo, ssoBefore: cfg.steps.sso ? { sso: cfg.sso, publicUrl: cfg.portal.publicUrl, step: cfg.steps.sso } : null };
    next.sso = { issuer: demoIssuer(), clientId: demoIdp.DEMO_CLIENT, clientSecret: cfg.demo.clientSecret, emailClaim: 'email', backchannelUrl: demoBackchannel() };
    next.portal = { ...next.portal, publicUrl, sessionSecret: next.portal.sessionSecret || crypto.randomBytes(48).toString('base64url') };
    next.steps.sso = now();
    save(next);
    await demoAllow();
    audit('demo.signin', { outcome: 'ok', use: true });
    await restart();
    return demoState();
  }
  // Setup's Sign-in step, with a demo provider at an address: start it, then sign people in to the user portal with it.
  // Starting runs in the background, so the page asks (GET) until it is up and posts again to sign in. The demo
  // provider has a realm of its own: directory sync and the people AI Gateway knows stay as they are.
  const demoAtOnly = () => { if (!demoAt) fail('There is no demo provider at an address here. Once setup is done, Demo runs one on this computer.'); };
  async function setupDemoState() {
    demoAtOnly();
    const s = await demoState();
    return { ok: true, phase: s.phase, error: s.error, running: s.running, keycloak: s.keycloak, signIn: s.signIn, url: s.url };
  }
  async function setupDemoSignIn(b) {
    demoAtOnly();
    needScm();
    if (demoJob.phase) return setupDemoState();
    // The demo client must allow the user portal's address, so it is saved first.
    const publicUrl = fixedPortal || (String(b.publicUrl ?? '').trim() || !cfg.portal.publicUrl
      ? portalAddress(b.publicUrl, 'User portal address', 'https://portal.example.com') : cfg.portal.publicUrl);
    const moved = publicUrl !== cfg.portal.publicUrl;
    if (moved) save({ ...draft(), portal: { ...cfg.portal, publicUrl } });
    const s = await demoState();
    if (s.keycloak === 'down') fail(`Keycloak at ${demoAt.publicUrl} does not answer. Check that it runs, then try again.`);
    if (!s.running) { demoKick(); return setupDemoState(); }
    // Signing in again with a new address lets the demo client allow it.
    if (!s.signIn || moved) await demoSignIn({ use: true });
    return setupDemoState();
  }
  // JWT with the demo provider: its signing keys go to AI Gateway, as for any provider. It never replaces the keys
  // of another provider: that would stop tokens the customer's own apps use.
  async function demoJwtSet(b) {
    if (b.enabled === false) {
      if (demoJwt()) await jwtOff();
      return demoState();
    }
    await demoUp();
    if (cfg.jwt.enabled && !demoJwt()) fail(`JWT is on with ${cfg.jwt.issuer}. Turning it on for the demo provider would take that provider's keys out of AI Gateway, so turn JWT off on Keys first.`);
    await jwtOn({ issuer: demoIssuer(), scope: JWT_SCOPE });
    return demoState();
  }
  // AI Gateway's answer as the admin acts on it here (tokenVerdict speaks to the person in the user portal).
  function demoVerdict(v, email) {
    const outsider = email === demoIdp.OUTSIDER;
    if (v.ok) return outsider ? { ...v, text: 'AI Gateway accepts this token, though the outsider is in no workspace. The gateway lets in people who are in none, so check its settings.' } : v;
    const text = {
      unknown_key: demoJwt() ? 'AI Gateway does not have the key this token was signed with: the demo provider has new keys. Update them, then get a new token.' : 'AI Gateway does not know the demo provider yet. Turn on JWT, then get a new token.',
      expired: 'This token has expired. Get a new one.',
      scope: 'AI Gateway found no scope it accepts in this token.',
      workspace: outsider ? `AI Gateway refused it: ${email} is in no workspace. This is what someone outside your workspaces sees.`
        : `AI Gateway could not match ${email} to a workspace. Add them to a workspace in Strata Cloud Manager, then get a new token.`,
    }[v.code];
    return text ? { ...v, text, expected: outsider && v.code === 'workspace' } : v;
  }
  // A token for one of the demo people, straight from Keycloak (no browser), with what AI Gateway makes of it.
  async function demoToken(b) {
    await demoUp();
    const p = cfg.demo.people.find(x => x.email === String(b.email || '').toLowerCase());
    if (!p) fail('Choose one of the demo people.');
    let r, j = {};
    try {
      r = await timed(`${demoBase()}/realms/${demoIdp.DEMO_REALM}/protocol/openid-connect/token`, { method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded',
          authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(demoIdp.DEMO_CLIENT)}:${encodeURIComponent(cfg.demo.clientSecret)}`).toString('base64') },
        body: new URLSearchParams({ grant_type: 'password', username: p.email, password: p.password, scope: `openid ${cfg.jwt.scope || JWT_SCOPE}` }) }, 15);
      j = await r.json().catch(() => ({}));
    } catch { fail('The demo provider did not answer.'); }
    if (!r.ok || !j.access_token) fail(`Keycloak did not give ${p.email} a token: ${j.error_description || j.error || `HTTP ${r.status}`}.`);
    const token = j.access_token, c = claimsOf(token), head = headOf(token);
    const orgs = await orgIds(gateway(), 'The service account', 'View Only Administrator').catch(() => []);
    const missing = tokenGaps(token, { orgs, email: p.email });
    const gateway_ = cfg.gateway.url ? demoVerdict(await tokenVerdict(cfg.gateway.url, token), p.email) : { ok: null, text: 'Set up the gateway first.' };
    audit('demo.token', { outcome: 'ok', email: p.email, kid: head.kid ?? null, gateway: gateway_.code || (gateway_.ok ? 'accepted' : 'unreachable') });
    const shown = ['iss', 'sub', 'email_id', 'organisation_id', 'scope', 'scopes', 'workspace_slug', 'aud', 'iat', 'exp'];
    return { email: p.email, token, header: { alg: head.alg ?? null, kid: head.kid ?? null }, expiresAt: Number(c.exp) > 0 ? Number(c.exp) * 1000 : null,
      claims: shown.filter(k => c[k] !== undefined).map(k => [k, c[k]]), missing, gateway: gateway_, jwtOn: demoJwt() };
  }
  async function demoEvents() {
    await demoUp();
    try { return { events: await demoIdp.recentEvents(demoKc()) }; } catch (err) { fail(demoFail(err, 'list its sign-ins')); }
  }
  // Remove everything the demo changed: its keys in AI Gateway, sign-in (back to the admin's own provider), and
  // the container, or with a Keycloak at a URL, the demo realm in it (Keycloak itself runs on). Keys first: without
  // the container no one can sign with its key, but AI Gateway should not keep a key that is gone.
  async function demoRemove() {
    demoIdle();
    demoNotDocker();
    const notes = [];
    if (demoJwt()) {
      try { await jwtOff(); } catch (err) { notes.push(`The demo provider's signing keys are still in AI Gateway: ${err.message} Turn JWT off on Keys.`); }
    }
    if (demoSignsIn()) await demoSignIn({ use: false });
    if (demoAt) {
      const r = await demoKc()('DELETE', `/${demoIdp.DEMO_REALM}`).catch(err => ({ status: 0, err }));
      if (![204, 404].includes(r.status)) notes.push(`Keycloak at ${demoAt.url} did not delete the realm ${demoIdp.DEMO_REALM}: ${r.err?.message || `HTTP ${r.status}`}. Delete it in Keycloak's admin console.`);
    } else {
      const r = await demoDocker(['rm', '-f', demoIdp.DEMO_CONTAINER], { timeout: 60_000 }).catch(err => ({ code: 1, err: demoFail(err, 'be removed') }));
      if (r.code !== 0 && !/no such container/i.test(r.err)) notes.push(`Docker could not remove the container ${demoIdp.DEMO_CONTAINER}: ${demoIdp.firstLine(r.err)}`);
    }
    save({ ...draft(), demo: emptyConfig().demo });
    demoJob = { phase: null, error: null };
    audit('demo.remove', { outcome: notes.length ? 'partial' : 'ok' });
    return { ...(await demoState()), notes };
  }

  /* ── Decisions: optional /v1/decisions settings, readiness checks, and in-console assistant routing ── */
  const decisionsCfg = () => decisionsConfigFromEnv({
    GATEWAY_URL: cfg.gateway.url,
    DECISIONS_ENABLED: cfg.decisions?.enabled ? 'on' : 'off',
    DECISIONS_MODEL: cfg.decisions?.model || '',
    DECISIONS_API_KEY: cfg.decisions?.apiKey || '',
  });

  // How long sign-ins last, in the user portal and in this console: hours at most, and idle minutes (0: never).
  function setupSessions(b) {
    const hours = Number(b.hours), idleMinutes = Number(b.idleMinutes);
    if (!Number.isInteger(hours) || hours < 1 || hours > SESSION_DEFAULTS.maxHours) fail(`A sign-in lasts from 1 to ${SESSION_DEFAULTS.maxHours} hours.`);
    if (!Number.isInteger(idleMinutes) || idleMinutes < 0 || idleMinutes > SESSION_DEFAULTS.maxIdleMinutes) fail(`Idle minutes go from 0 (never) to ${SESSION_DEFAULTS.maxIdleMinutes}.`);
    const next = draft();
    next.sessions = { hours, idleMinutes };
    save(next);
    return { ok: true, sessions: next.sessions };
  }

  function setupDecisions(b) {
    const enabled = b.enabled !== false;
    const next = draft();
    if (!enabled) {
      next.decisions = { enabled: false, model: '', apiKey: '' };
      save(next);
      return { ok: true, decisions: { enabled: false, model: '', hasApiKey: false } };
    }
    const model = text(b.model, 'Decision model slug', { max: 200 });
    const apiKey = text(b.apiKey, 'Gateway API key', { required: false, max: 500 }) || cfg.decisions?.apiKey || '';
    if (!apiKey) fail('Gateway API key is required when Decisions is enabled.');
    next.decisions = { enabled: true, model, apiKey };
    save(next);
    return { ok: true, decisions: { enabled: true, model, hasApiKey: true } };
  }

  function setupClaudeCode(b) {
    const enabled = b.enabled !== false;
    const next = draft();
    if (!enabled) {
      next.claudeCode = { ...CLAUDE_CODE_DEFAULTS, enabled: false };
      save(next);
      return { ok: true, claudeCode: next.claudeCode };
    }
    const authPattern = typeof b.authPattern === 'string' ? b.authPattern.trim() : '';
    if (!CLAUDE_CODE_AUTH_PATTERNS.includes(authPattern)) fail('Choose api_key, jwt or oauth for the Claude Code auth pattern.');
    const provider = text(b.provider, 'Provider slug', { required: false, max: 120 });
    if (/\s|["']/.test(provider)) fail('Provider slug cannot contain spaces or quotes.');
    const model = text(b.model, 'Default model', { required: false, max: 200 });
    if (/\s|["']/.test(model)) fail('Default model cannot contain spaces or quotes.');
    const apiKeyHelper = authPattern === 'jwt' || authPattern === 'oauth'
      ? text(b.apiKeyHelper, 'Token helper command', { required: false, max: 500 })
      : '';
    let oauthIssuer = '', oauthClientId = '', oauthScopes = '';
    if (authPattern === 'oauth') {
      const rawOauthIssuer = String(b.oauthIssuer ?? '').trim();
      oauthIssuer = rawOauthIssuer ? httpsUrl(rawOauthIssuer, 'OAuth issuer', 'https://login.example.com') : '';
      oauthClientId = text(b.oauthClientId, 'OAuth client ID', { required: false, max: 200 });
      oauthScopes = text(b.oauthScopes, 'OAuth scopes', { required: false, max: 200 });
      if (oauthScopes && (!/^[\x21-\x7e]+( [\x21-\x7e]+)*$/.test(oauthScopes) || /["\\]/.test(oauthScopes))) {
        fail('OAuth scopes must be one or more scope names split by single spaces, without quotes.');
      }
    }
    next.claudeCode = { enabled: true, authPattern, provider, model, apiKeyHelper, oauthIssuer, oauthClientId, oauthScopes };
    save(next);
    return { ok: true, claudeCode: next.claudeCode };
  }

  // Batched `noul` readiness checks over the selected workspace (or first workspace) and tenant setup state.
  // Falls back deterministically when /v1/decisions is unconfigured or unavailable on the customer's gateway.
  async function readinessInfo(params) {
    needScm();
    const g = gateway();
    const workspaces = await listWorkspaces(g);
    const chosenId = params.get('workspace');
    const ws = (chosenId && workspaces.find(w => w.id === chosenId)) || workspaces[0] || null;
    let detail = null, keys = [];
    if (ws) {
      const [dRes, kRes] = await Promise.allSettled([within(g.wsDetail(ws.id), 15), within(g.listKeys(ws, 'users'), 15)]);
      if (dRes.status === 'fulfilled') detail = dRes.value;
      if (kRes.status === 'fulfilled') keys = kRes.value;
    }
    const snapshot = {
      workspace: ws ? { id: ws.id, name: ws.name, slug: detail?.slug || null } : null,
      ssoConfigured: !!cfg.steps.sso,
      demoSignIn: demoSignsIn(),
      jwtEnabled: jwtForPeople(cfg),
      directoryConnected: cfg.onboard?.connected || null,
      securitySettings: detail?.security_settings || {},
      settings: detail?.settings || {},
      keys,
    };
    const result = await evaluateReadiness(decisionsCfg(), snapshot, { fetchImpl: decisionsFetch });
    return { ok: true, ...result, workspaces, decisionsConfigured: decisionsCfg().enabled };
  }

  async function consoleAssistantRoute(b) {
    const question = text(b.question, 'Question', { max: 2000 });
    const result = await routeAssistantQuestion(decisionsCfg(), {
      question,
      context: { surface: 'admin-console', ssoConfigured: !!cfg.steps.sso, jwtEnabled: jwtForPeople(cfg) },
    }, { fetchImpl: decisionsFetch });
    return { ok: true, ...result };
  }

  function finishSetup() {
    const missing = REQUIRED_STEPS.filter(s => !cfg.steps[s]);
    if (missing.length) fail(`Finish these steps first: ${missing.map(s => STEP_NAMES[s]).join(', ')}.`, { missing });
    save({ ...draft(), setupDone: true });
    return { ok: true };
  }

  // Tokens for people, as setup shows them: whether they get one, from where, and what the user portal puts first.
  const jwtState = (outside = null) => ({ forPeople: jwtForPeople(cfg), lead: jwtLead(cfg), console: jwtForPeople(cfg) && !outsideJwt(cfg),
    outside: outside && { trusted: outside.trusted, by: outside.by ?? cfg.jwt.trusted?.by ?? null, keys: outside.keys ?? null, held: outside.held ?? null, error: outside.error ?? null } });
  // The issuer the last scan found AI Gateway trusting, for the sign-in step to start from.
  let scannedIssuer = null;
  const setupState = () => ({
    setupDone: !!cfg.setupDone, docsBase, redirectUri: redirectUri(), configPath: store ? store.label : configPath,
    // demoAtUrl: the address of a demo provider that runs on its own (AIUP_DEMO_KEYCLOAK_URL), which Sign-in can use.
    demoAtUrl: demoAt ? demoAt.publicUrl : null,
    values: {
      // With an account the console made, the step shows the Superuser the admin gave, and names the made account.
      scm: cfg.scm.made ? { clientId: cfg.keyAdmin.clientId, tsgId: cfg.keyAdmin.tsgId, hasSecret: !!cfg.keyAdmin.clientSecret,
        portalAccount: { name: cfg.scm.made.name, clientId: cfg.scm.clientId, at: cfg.scm.made.at } }
        : { clientId: cfg.scm.clientId, tsgId: cfg.scm.tsgId, hasSecret: !!cfg.scm.clientSecret, portalAccount: null },
      gateway: { url: cfg.gateway.url, portalName: cfg.gateway.portalName },
      // fixed: the install declares the address (AIUP_PORTAL_PUBLIC_URL), so the step shows it and cannot change it.
      portal: { publicUrl: cfg.portal.publicUrl, fixed: !!fixedPortal },
      sso: { issuer: cfg.sso.issuer, clientId: cfg.sso.clientId, hasSecret: !!cfg.sso.clientSecret, emailClaim: cfg.sso.emailClaim, backchannelUrl: cfg.sso.backchannelUrl || '', demo: demoSignsIn(), scannedIssuer },
      jwt: jwtState(),
      directory: cfg.directory,
      keyAdmin: { clientId: cfg.keyAdmin.clientId, tsgId: cfg.keyAdmin.tsgId, hasSecret: !!cfg.keyAdmin.clientSecret },
      serviceKeys: cfg.serviceKeys,
      decisions: { enabled: !!cfg.decisions?.enabled, model: cfg.decisions?.model || '', hasApiKey: !!cfg.decisions?.apiKey },
      claudeCode: { ...CLAUDE_CODE_DEFAULTS, ...(cfg.claudeCode || {}) },
      sessions: { hours: cfg.sessions?.hours ?? SESSION_DEFAULTS.hours, idleMinutes: cfg.sessions?.idleMinutes ?? SESSION_DEFAULTS.idleMinutes },
    },
    steps: Object.fromEntries(Object.keys(STEP_NAMES).map(s => [s, !!cfg.steps[s]])),
  });

  /* ── Scan: what the tenant already has, and what setup would do about it (scan.js, plan.js) ── */
  // Read-only, with the user portal's own account. The organisation comes from one workspace's detail.
  async function scan() {
    needScm();
    const g = gateway();
    const ws = await listWorkspaces(g);
    let orgId = null;
    if (ws.length) orgId = (await within(g.wsDetail(ws[0].id), 20).catch(() => null))?.organisation_id || null;
    let profile;
    try { profile = await within(scanTenant(g, { clientId: cfg.scm.clientId, consoleKids: cfg.jwt.kids, orgId, demoBuilt: !!cfg.onboard.demo?.at }), 30); } catch (err) {
      fail(unreachable(err) ? unreachableText(err) : 'Strata Cloud Manager took too long to answer the scan. Try again.');
    }
    scannedIssuer = profile.jwt.issuer || null;
    const demoTenant = { roster: cfg.onboard.demo?.roster || DEFAULT_ROSTER, built: !!(cfg.onboard.demo?.at || cfg.onboard.demo?.groups?.length), directory: DEMO_DIRECTORY, outsider: demoIdp.OUTSIDER,
      connectedByConsole: cfg.onboard.connected === DEMO_DIRECTORY,
      docker: ['demo', 'activate-cie'].includes(profile.track) ? (await demoContainer().catch(() => ({ docker: 'missing' }))).docker : null };
    return { ok: true, ...profile, plan: plan(profile), suggestions: profile.sync.connected ? suggestMappings(profile) : [], demoTenant, at: now() };
  }

  /* ── Setup's changes to the tenant (onboard.js), made with the key admin account ── */
  // Its own client, on ONBOARD_ROUTES, used only here.
  let ob = null, obKey = '';
  const onboarder = () => {
    if (!cfg.keyAdmin.clientId || !cfg.keyAdmin.clientSecret) fail('Setup makes these changes with a Superuser account. Add one under Key admin first.');
    const k = JSON.stringify([cfg.keyAdmin, cfg.endpoints]);
    if (!ob || obKey !== k) { ob = createGateway(gatewayConfigFromEnv(keyAdminEnv(cfg)), { routes: ONBOARD_ROUTES }); obKey = k; }
    return ob;
  };
  const because = err => (err.detail ? `: ${String(err.detail).replace(/\.$/, '')}` : '');
  const onboardText = (err, doing) => (err instanceof OnboardError || err instanceof Fail ? err.message
    : err.code === 'SCM_AUTH' ? 'Strata Cloud Manager did not accept the key admin account. Check it under Key admin.'
    : err.code === 'SCM_DENIED' ? `The key admin account may not ${doing}. Give it the Superuser role on All Apps & Services.`
    : err.code === 'GATEWAY_REFUSED' ? `AI Gateway would not ${doing}${because(err)}.`
    : unreachable(err) ? unreachableText(err) : `Strata Cloud Manager would not ${doing}${because(err)}.`);
  // What setup made, by ID, so a later step (or Remove) touches only those.
  const record = (kind, item) => save({ ...draft(), onboard: { ...cfg.onboard, created: { ...cfg.onboard.created, [kind]: [...(cfg.onboard.created?.[kind] || []), { ...item, at: now() }] } } });

  // One run at a time. Each step: todo | running | action (waiting on the admin) | done | skipped | waiting (not
  // finished in time: it carries on by itself, or the run stops there when the step says stop) | failed.
  let job = null;
  const jobView = () => job && { kind: job.kind, running: job.running, error: job.error, at: job.at, done: job.done || null,
    steps: job.steps.map(({ id, title, state, detail }) => ({ id, title, state, detail })) };
  function startJob(kind, steps) {
    if (job?.running) fail('Setup is already making changes. Wait for it to finish.');
    const j = job = { kind, running: true, error: null, at: now(), steps: steps.map(st => ({ ...st, state: 'todo', detail: null })) };
    (async () => {
      for (const st of j.steps) {
        st.state = 'running';
        try {
          const out = await st.run(line => { st.detail = line; }, need => { st.state = 'action'; st.detail = need; });
          st.state = out?.waiting || out?.stop ? 'waiting' : out?.skipped ? 'skipped' : 'done';
          if (out?.detail) st.detail = out.detail;
          if (out?.stop) break;
        } catch (err) {
          st.state = 'failed';
          j.error = onboardText(err, st.doing || 'make this change');
          if (!(err instanceof OnboardError || err instanceof Fail || err instanceof HttpError)) console.error(err);
          break;
        }
      }
      j.running = false;
      j.done = now();
    })();
    return { ok: true, job: jobView() };
  }

  // Connect AI Gateway to a directory. The admin types its name: it changes directory sync for the whole organisation.
  async function onboardConnect(b) {
    const g = onboarder();
    const domain = text(b.directory, 'Directory', { max: 200 });
    const attribute = b.attribute ?? 'Mail';
    if (!ATTRIBUTES.includes(attribute)) fail('Match people by Mail or User Principal Name.');
    if (text(b.confirm, 'Confirmation', { required: false, max: 200 }) !== domain) fail(`Type ${domain} to confirm. Connecting changes directory sync for the whole organisation.`);
    if (job?.running) fail('Setup is already making changes. Wait for it to finish.');
    let r;
    try { r = await within(connectDirectory(g, { domain, attribute }), 30); } catch (err) {
      audit('onboard.connect', { outcome: 'error', domain, reason: err.detail || err.message });
      fail(onboardText(err, 'connect the directory'));
    }
    if (r.changed) {
      save({ ...draft(), onboard: { ...cfg.onboard, connected: domain, at: now() } });
      audit('onboard.connect', { outcome: 'ok', domain, attribute });
    }
    return { ok: true, changed: r.changed };
  }

  // Map groups to workspaces (making the new ones first), then a full sync, as one run.
  const WS_ID = /^[A-Za-z0-9_-]{1,128}$/;
  function onboardMap(b) {
    const g = onboarder();
    const list = Array.isArray(b.mappings) ? b.mappings : [];
    if (!list.length) fail('Choose at least one group.');
    if (list.length > 50) fail('Map up to 50 groups at a time.');
    const items = list.map(m => {
      const groupId = text(m?.groupId, 'Group', { max: 128 });
      const group = text(m?.group, 'Group name', { required: false, max: 256 }) || groupId;
      if (m?.workspaceId) {
        if (typeof m.workspaceId !== 'string' || !WS_ID.test(m.workspaceId)) fail('That workspace ID is not valid.');
        return { groupId, group, workspaceId: m.workspaceId, name: null };
      }
      return { groupId, group, workspaceId: null, name: text(m?.name, 'Workspace name', { max: 128 }) };
    });
    if (new Set(items.map(i => i.groupId)).size !== items.length) fail('Each group maps to one workspace.');
    const made = {};
    const steps = [...new Set(items.filter(i => !i.workspaceId).map(i => i.name))].map(name => ({
      id: `workspace:${name}`, title: `Create the ${name} workspace`, doing: 'create the workspace',
      run: async () => {
        const w = await ensureWorkspace(g, name);
        made[name] = w.id;
        if (w.created) { record('workspaces', { id: w.id, name: w.name, scope: w.scope }); audit('onboard.workspace', { outcome: 'ok', id: w.id, name: w.name, scope: w.scope }); }
        return { detail: w.created ? 'Created.' : 'A workspace with this name exists, so setup uses it.' };
      },
    }));
    const wsIds = () => [...new Set(items.map(i => i.workspaceId || made[i.name]))];
    steps.push({
      id: 'map', title: items.length === 1 ? `Map ${items[0].group} to its workspace` : `Map ${items.length} groups to workspaces`, doing: 'map the groups',
      run: async line => {
        const [groups, mappings] = await Promise.all([g.tenant.syncGroups(), g.tenant.mappings()]);
        let n = 0;
        for (const i of items) {
          const r = await mapGroup(g, { groupId: i.groupId, workspaceId: i.workspaceId || made[i.name] }, { groups, mappings });
          if (r.changed) { record('mappings', { id: r.id, group: i.groupId, workspace: i.workspaceId || made[i.name] }); audit('onboard.map', { outcome: 'ok', id: r.id, group: i.groupId, workspace: i.workspaceId || made[i.name] }); }
          line(`${++n} of ${items.length} mapped.`);
        }
        return { detail: `${items.length} mapped.` };
      },
    });
    steps.push(syncStep(g, wsIds));
    return startJob('map', steps);
  }
  const syncStep = (g, wsIds) => ({
    id: 'sync', title: 'Run a full sync and wait until people appear', doing: 'start a full sync',
    run: async line => {
      const r = await syncAndWait(g, wsIds(), { ...syncWait, onProgress: p => line(`${p.synced} ${p.synced === 1 ? 'person' : 'people'} synced so far.`) });
      audit('onboard.sync', { outcome: r.done ? 'ok' : r.failure ? 'error' : 'waiting', synced: r.synced, reason: r.failure || undefined });
      if (r.failure) throw new OnboardError(`AI Gateway says the sync failed: ${r.failure}`);
      if (!r.done) return { waiting: true, detail: 'AI Gateway has not finished yet. It also syncs every 15 minutes, so people still arrive. Scan again in a few minutes.' };
      return { detail: `${r.synced} ${r.synced === 1 ? 'person' : 'people'} synced.` };
    },
  });
  // A full sync on its own, for mapped groups whose people have not arrived.
  async function onboardSync() {
    const g = onboarder();
    const ids = [...new Set((await within(g.tenant.mappings(), 20).catch(err => fail(onboardText(err, 'read the mappings')))).map(m => m.workspace?.id).filter(Boolean))];
    return startJob('sync', [syncStep(g, () => ids)]);
  }

  /* ── A demo tenant: the console's own directory, workspaces, sync, Keycloak and JWT ── */
  const saveDemo = fields => save({ ...draft(), onboard: { ...cfg.onboard, demo: { ...cfg.onboard.demo, ...fields } } });
  // A password for each person in the directory. Nobody uses it (Keycloak signs them in) and it is never kept.
  const directoryPassword = () => `${crypto.randomBytes(18).toString('base64url')}-Aa9!`;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const asFail = fn => { try { return fn(); } catch (err) { if (err instanceof OnboardError) fail(err.message); throw err; } };
  const readTenant = (g, doing) => within(Promise.all([g.tenant.sync(), g.tenant.cieDirectories()]), 20).catch(err => fail(onboardText(err, doing)));

  async function onboardDemo(b) {
    const g = onboarder();
    if (job?.running) fail('Setup is already making changes. Wait for it to finish.');
    const roster = asFail(() => checkRoster(b.roster, { reserved: [demoIdp.OUTSIDER] }));
    const [sync, dirs] = await readTenant(g, 'read directory sync');
    const current = sync.domains?.[0] || null;
    if (current && current !== DEMO_DIRECTORY) fail(`AI Gateway syncs people from the ${current} directory. Setup never changes that, so it cannot build a demo tenant here. To sign people in with the demo provider, use Demo.`);
    if (!current && text(b.confirm, 'Confirmation', { required: false, max: 200 }) !== DEMO_DIRECTORY) fail(`Type ${DEMO_DIRECTORY} to confirm. The demo connects directory sync for the whole organisation.`);
    saveDemo({ roster });
    const ids = { dir: null, ws: {} };
    const groupsOf = w => roster.people.filter(p => p.workspaces.includes(w)).length;
    const steps = [
      { id: 'directory', doing: 'make the directory', title: dirs.some(d => d.domain === DEMO_DIRECTORY) ? `Use the ${DEMO_DIRECTORY} directory` : `Create the ${DEMO_DIRECTORY} directory`,
        run: async () => {
          const d = await ensureDirectory(g);
          ids.dir = d.id;
          saveDemo({ directoryId: d.id });
          if (d.created) audit('onboard.directory', { outcome: 'ok', id: d.id, name: DEMO_DIRECTORY });
          return { detail: d.created ? 'Created in the Cloud Identity Engine.' : 'It exists, so setup uses it.' };
        } },
      { id: 'people', doing: 'write the people and groups', title: `Write ${plural(roster.people.length, 'person', 'people')} and ${plural(roster.workspaces.length, 'group', 'groups')} to it`,
        run: async line => {
          const r = await syncRoster(g, ids.dir, roster, { before: cfg.onboard.demo.groups || [], password: directoryPassword, onProgress: line });
          saveDemo({ groups: Object.keys(r.groups), ...(r.changed && { wroteAt: Date.now() }) });
          audit('onboard.people', { outcome: 'ok', changed: r.changed, people: roster.people.map(p => p.email), groups: Object.keys(r.groups) });
          return { detail: r.changed ? 'Written.' : 'The directory already holds this list.' };
        } },
      // The one step a person does: a full sync in Cloud Identity Engine, which has no API.
      { id: 'first-sync', doing: 'read the directory', title: 'Run a full sync of the directory in Cloud Identity Engine',
        run: async (line, need) => {
          const { timeoutMs = 30 * 60_000, pollMs = 10_000 } = cacheWait;
          const until = Date.now() + timeoutMs;
          for (;;) {
            const c = await directoryCache(g, ids.dir, cfg.onboard.demo.wroteAt || 0);
            if (c.ready) return { detail: `Done. Its cache holds ${plural(c.users, 'person', 'people')}.` };
            if (Date.now() >= until) return { stop: true, detail: 'The full sync has not finished. Build again once it has: setup picks up where it stopped.' };
            need(`In Strata Cloud Manager, open Cloud Identity Engine, then Directories. For ${DEMO_DIRECTORY}, choose Full Sync from Actions. There is no API for it. Setup carries on when it finishes.`);
            await sleep(pollMs);
          }
        } },
      ...roster.workspaces.map(w => ({ id: `workspace:${w}`, doing: 'create the workspace', title: `Create the ${w} workspace`,
        run: async () => {
          // Only a workspace this setup made, or another console's demo made (its scope starts aiup_): a production
          // workspace that happens to have the name must not get the demo's people.
          const made = new Set((cfg.onboard.created?.workspaces || []).map(x => x.id));
          const r = await ensureWorkspace(g, w, 'Made by AI User Portal for a demo.', { reuse: x => made.has(x.id) || String(x.scope_name || '').startsWith('aiup_') });
          ids.ws[w] = r.id;
          if (r.created) { record('workspaces', { id: r.id, name: r.name, scope: r.scope, demo: true }); audit('onboard.workspace', { outcome: 'ok', id: r.id, name: r.name, scope: r.scope }); }
          return { detail: r.created ? 'Created.' : 'A workspace with this name exists, so setup uses it.' };
        } })),
      { id: 'connect', doing: 'connect the directory', title: `Connect AI Gateway to ${DEMO_DIRECTORY}`,
        run: async () => {
          const r = await connectDirectory(g, { domain: DEMO_DIRECTORY, attribute: 'Mail' });
          if (r.changed) { save({ ...draft(), onboard: { ...cfg.onboard, connected: DEMO_DIRECTORY, at: now() } }); audit('onboard.connect', { outcome: 'ok', domain: DEMO_DIRECTORY, attribute: 'Mail' }); }
          return { detail: r.changed ? 'Connected, matching people by email address.' : 'Connected already.' };
        } },
      { id: 'map', doing: 'map the groups', title: 'Map each group to its workspace',
        run: async () => {
          const [groups, mappings] = await Promise.all([g.tenant.syncGroups(), g.tenant.mappings()]);
          for (const w of roster.workspaces) {
            const grp = groups.find(x => String(x.name).toLowerCase() === groupName(w).toLowerCase());
            if (!grp) throw new OnboardError(`AI Gateway does not list the ${groupName(w)} group yet. Run a full sync of ${DEMO_DIRECTORY} in Cloud Identity Engine, then build again.`);
            const r = await mapGroup(g, { groupId: grp.unique_identifier, workspaceId: ids.ws[w] }, { groups, mappings });
            if (r.changed) { record('mappings', { id: r.id, group: grp.unique_identifier, workspace: ids.ws[w], demo: true }); audit('onboard.map', { outcome: 'ok', id: r.id, group: grp.unique_identifier, workspace: ids.ws[w] }); }
          }
          return { detail: `${plural(roster.workspaces.length, 'group', 'groups')} mapped.` };
        } },
      { id: 'sync', doing: 'start a full sync', title: 'Run a full sync and wait until the people appear',
        run: async line => {
          const r = await syncAndWait(g, Object.values(ids.ws), { ...syncWait, onProgress: p => line(`${p.synced} ${p.synced === 1 ? 'person' : 'people'} synced so far.`) });
          audit('onboard.sync', { outcome: r.done ? 'ok' : r.failure ? 'error' : 'waiting', synced: r.synced, reason: r.failure || undefined });
          if (r.failure) throw new OnboardError(`AI Gateway says the sync failed: ${r.failure}`);
          const short = roster.workspaces.filter(w => (r.members[ids.ws[w]] ?? 0) < groupsOf(w));
          saveDemo({ at: now() });
          if (!r.done || short.length) return { waiting: true, detail: `Not everyone is in ${short.length ? short.join(' and ') : 'their workspace'} yet. AI Gateway also syncs every 15 minutes, so they still arrive.` };
          return { detail: roster.workspaces.map(w => `${w}: ${plural(r.members[ids.ws[w]], 'member', 'members')}`).join(', ') + '.' };
        } },
      { id: 'keycloak', doing: 'start the demo sign-in provider', title: 'Start the demo sign-in provider',
        run: async () => {
          if (demoJob.phase) throw new OnboardError('The demo provider is starting from Demo. Wait for it, then build again.');
          const had = new Map(cfg.demo.people.map(p => [p.email, p]));
          const keep = (email, name) => ({ ...(had.get(email) || { email, password: demoIdp.demoPassword() }), ...(name && { name }) });
          save({ ...draft(), demo: { ...cfg.demo, people: [...roster.people.map(p => keep(p.email, p.name)), keep(demoIdp.OUTSIDER)] } });
          demoJob = { phase: demoAt ? 'waiting' : 'checking', error: null };
          try { await demoRun(); audit('demo.start', { outcome: 'ok', port: cfg.demo.port }); }
          catch (err) { audit('demo.start', { outcome: 'error', reason: err.message }); throw new OnboardError(demoFail(err, 'start')); }
          finally { demoJob = { phase: null, error: null }; }
          return { detail: `${demoAt ? `Keycloak at ${demoAt.publicUrl} has` : 'Keycloak runs on this computer with'} ${plural(cfg.demo.people.length, 'person', 'people')}. Their passwords are on Demo.` };
        } },
      { id: 'sign-in', doing: 'sign people in with it', title: 'Sign people in to the user portal with it',
        run: async () => {
          if (demoSignsIn()) return { detail: 'The user portal signs people in with it already.' };
          if (cfg.steps.sso) return { skipped: true, detail: `The user portal keeps signing people in with ${cfg.sso.issuer}. To sign in as the demo people, choose Use for sign-in on Demo.` };
          await demoSignIn({ use: true });
          return { detail: 'The user portal signs people in with it.' };
        } },
      { id: 'jwt', doing: 'turn on JWT', title: 'Let AI Gateway accept its tokens',
        run: async () => {
          if (demoJwt()) return { detail: 'AI Gateway accepts its tokens already.' };
          if (cfg.jwt.enabled) return { skipped: true, detail: `JWT is on with ${cfg.jwt.issuer}, and the console leaves it on.` };
          await jwtOn({ issuer: demoIssuer(), scope: JWT_SCOPE });
          return { detail: 'AI Gateway accepts tokens from the demo provider.' };
        } },
    ];
    return startJob('demo', steps);
  }

  // Takes the demo tenant down, deleting only what the console recorded: Keycloak, its sign-in and JWT keys, the
  // directory sync connection it made, and the people and groups in its directory. Workspaces and the directory
  // stay: Strata Cloud Manager cannot delete them, and the next demo reuses them.
  async function onboardDemoRemove(b) {
    const g = onboarder();
    if (job?.running) fail('Setup is already making changes. Wait for it to finish.');
    const d = cfg.onboard.demo;
    if (!d.at && !d.directoryId) fail('There is no demo tenant to remove.');
    const [sync] = await readTenant(g, 'read directory sync');
    const disconnect = sync.domains?.[0] === DEMO_DIRECTORY && cfg.onboard.connected === DEMO_DIRECTORY;
    if (disconnect && text(b.confirm, 'Confirmation', { required: false, max: 200 }) !== DEMO_DIRECTORY) fail(`Type ${DEMO_DIRECTORY} to confirm. Removing the demo turns directory sync off for the whole organisation.`);
    const made = (cfg.onboard.created?.workspaces || []).filter(w => w.demo).map(w => w.name);
    const steps = [
      { id: 'demo-idp', doing: 'remove the demo sign-in provider', title: 'Remove the demo sign-in provider, its sign-in and its JWT keys',
        run: async () => {
          const r = await demoRemove();
          return r.notes?.length ? { waiting: true, detail: r.notes.join(' ') } : { detail: 'Removed.' };
        } },
      disconnect ? { id: 'disconnect', doing: 'turn directory sync off', title: 'Turn directory sync off',
        run: async () => {
          await g.onboard.disconnect();
          save({ ...draft(), onboard: { ...cfg.onboard, connected: null, at: now(), created: { ...cfg.onboard.created, mappings: (cfg.onboard.created?.mappings || []).filter(m => !m.demo) } } });
          audit('onboard.disconnect', { outcome: 'ok', domain: DEMO_DIRECTORY });
          return { detail: 'Off. Its mappings and synced people went with it.' };
        } } : { id: 'unmap', doing: 'remove the mappings', title: 'Remove the demo\'s mappings',
        run: async () => {
          const mine = (cfg.onboard.created?.mappings || []).filter(m => m.demo);
          for (const m of mine) {
            try { await g.onboard.removeMapping(m.id); } catch (err) { if (err.status !== 404) throw err; }
            audit('onboard.unmap', { outcome: 'ok', id: m.id });
          }
          save({ ...draft(), onboard: { ...cfg.onboard, created: { ...cfg.onboard.created, mappings: (cfg.onboard.created?.mappings || []).filter(m => !m.demo) } } });
          return { detail: mine.length ? `${plural(mine.length, 'mapping', 'mappings')} removed.` : 'There were none.' };
        } },
      { id: 'directory', doing: 'empty the directory', title: `Remove the people and groups from ${DEMO_DIRECTORY}`,
        run: async () => {
          if (!d.directoryId) return { detail: 'There was no directory.' };
          const r = await syncRoster(g, d.directoryId, { workspaces: [], people: [] }, { before: d.groups || [], password: directoryPassword });
          saveDemo({ at: null, groups: [], wroteAt: Date.now() });
          audit('onboard.people', { outcome: 'ok', changed: r.changed, people: [], groups: [] });
          return { detail: `Emptied. The directory stays${made.length ? `, and so ${made.length === 1 ? 'does the' : 'do the'} ${made.join(' and ')} ${made.length === 1 ? 'workspace' : 'workspaces'}` : ''}: Strata Cloud Manager cannot delete them, and the next demo reuses them.` };
        } },
    ];
    return startJob('demo-remove', steps);
  }

  /* ── What Deploy and Settings need beyond /api/setup ── */
  async function adminMe() {
    // Deploy and Settings work from the saved setup alone, so an unreachable Strata Cloud Manager empties
    // the workspace list (with the reason) instead of failing the page.
    let workspaces = [], workspacesError = null;
    try { workspaces = await listWorkspaces(); } catch (err) { workspacesError = err.message; }
    return {
      // demoAtUrl: the demo provider is a Keycloak at an address (AIUP_DEMO_KEYCLOAK_URL), which a deployed portal can reach.
      workspaces, workspacesError, signIn: !!cfg.steps.sso, demoSignIn: demoSignsIn(), demoAtUrl: !!demoAt, keyAdmin: !!(cfg.keyAdmin.clientId && cfg.keyAdmin.clientSecret), publicUrl: cfg.portal.publicUrl, redirectUri: redirectUri(), deploy: { lastCheck: cfg.deploy.lastCheck }, startCommand,
      // managed: the console publishes the portal's settings (hosted mode), so Deploy is Publish.
      managed: portal ? { secret: portal.label } : null,
      // portalUrl: where the user portal answers, once it has been published or its deploy check passed.
      portalUrl: (cfg.publish?.live && cfg.portal.publicUrl) || (cfg.deploy.lastCheck?.ok && cfg.deploy.lastCheck.url) || null,
      config: { portalName: cfg.gateway.portalName, adminConsoleName: 'Strata Cloud Manager', adminConsoleUrl: 'https://stratacloudmanager.paloaltonetworks.com' },
      // update: a newer release, { version, manual }, or null. Editors and viewers both see it.
      update: updates?.notice() ?? null,
    };
  }

  /* ── Deploy ── */
  // c: the setup to build from; for a viewer, hiddenCfg().
  function deployInfo(q, c = cfg) {
    // Managed: the settings live in the Secret; the page lists their names, and which are secrets, never a value.
    if (portal) return { managed: true, secret: portal.label, publicUrl: c.portal.publicUrl, redirectUri: redirectUri(),
      settings: configToEnv(c).filter(v => v.name !== 'NODE_ENV' && v.value !== '').map(v => ({ name: v.name, secret: v.secret, value: v.secret ? null : v.value })) };
    const target = q.get('target') || 'docker';
    const out = deployFiles(c, target, { replicas: q.get('replicas'), min: q.get('min'), max: q.get('max'), cpu: q.get('cpu') });
    return { env: configToEnv(c), publicUrl: c.portal.publicUrl, redirectUri: redirectUri(), image: IMAGE, ...out };
  }

  async function checkUp(base) {
    const name = 'Portal is up';
    try {
      const r = await timed(`${base}/healthz`, { redirect: 'manual' }, 10);
      const j = await r.json().catch(() => null);
      // developer-portal: what releases before the rename answer.
      if (r.status === 200 && ['user-portal', 'developer-portal'].includes(j?.app)) {
        // phase: a portal from before 1.4.0 reports none, which counts as ready.
        if (j.phase === 'misconfigured') return { name, ok: false, detail: 'The user portal is up, but Strata Cloud Manager refuses its service account. Check SCM_CLIENT_ID, SCM_CLIENT_SECRET and SCM_TSG_ID in the deployed settings.' };
        if (j.phase === 'warming') return { name, ok: false, detail: 'The user portal is starting. Check again in a few seconds.' };
        return { name, ok: true, delivery: j.delivery ?? null, reveals: j.reveals ?? null, jwt: j.jwt ?? null, jwtFirst: j.jwtFirst ?? null, detail: `The user portal answered at ${base}/healthz${j.version ? ` (version ${j.version})` : ''}.` };
      }
      if (j?.app === 'admin-console') return { name, ok: false, detail: `${base} is an admin console. Enter the address of the user portal you deployed.` };
      if (r.status !== 200) return { name, ok: false, detail: `${base}/healthz answered HTTP ${r.status}. Check that this address points at the user portal and that it started. Its logs say why it did not.` };
      return { name, ok: false, detail: `Something answered at ${base}/healthz, but it is not the user portal.` };
    } catch (err) {
      return { name, ok: false, detail: `Could not reach ${hostOf(base)} from this machine: ${netReason(err, 10)}.` };
    }
  }

  // base: where to reach the portal; publicBase: the address people use, which sign-in must come back to (the same,
  // unless the console checks the portal at its in-cluster address).
  async function checkSignIn(base, publicBase = base) {
    const name = 'Sign-in is wired';
    if (!cfg.steps.sso) return { name, ok: false, detail: 'Sign-in is not set up. Set it up in Settings, then deploy the new files.' };
    let d;
    // Read where the user portal's server reads it; the browser's redirect is compared with the public address.
    try { d = await discover(cfg.sso.issuer, backchannelOf(cfg.sso.issuer)); } catch (err) {
      return { name, ok: false, detail: `Sign-in could not be checked. ${err instanceof Fail ? err.message : 'Your SSO provider could not be reached.'}` };
    }
    let r;
    try { r = await timed(`${base}/auth/login`, { redirect: 'manual' }, 10); } catch (err) {
      return { name, ok: false, detail: `Could not reach ${base}/auth/login: ${netReason(err, 10)}.` };
    }
    await r.body?.cancel();
    if (r.status !== 302) return { name, ok: false, detail: `${base}/auth/login answered HTTP ${r.status} instead of sending you to your SSO provider. The portal's logs say why.` };
    let to;
    try { to = new URL(r.headers.get('location') || '', base); } catch { return { name, ok: false, detail: `${base}/auth/login sent an address that is not a URL.` }; }
    const want = new URL(d.authorization_endpoint);
    // A portal from 1.4.0 on that cannot start sign-in sends the browser back to itself with ?auth=<outcome>.
    const home = [base, publicBase].includes((to.origin + to.pathname).replace(/\/+$/, ''));
    const auth = home && to.searchParams.get('auth');
    if (auth) {
      const why = (SIGN_IN_NOTICES[auth] || 'Sign-in failed.').replace(/\.$/, '');
      return { name, ok: false, detail: `The portal could not start sign-in: ${why[0].toLowerCase()}${why.slice(1)}. Its logs say why.` };
    }
    if (to.origin + to.pathname !== want.origin + want.pathname) {
      if (home) return { name, ok: false, detail: 'The portal signs people in without SSO, so it runs with DEV_LOGIN_EMAIL. Remove that setting.' };
      return { name, ok: false, detail: `The portal sends people to ${to.origin + to.pathname}, but your SSO provider signs people in at ${want.origin + want.pathname}. Check OIDC_ISSUER.` };
    }
    const cid = to.searchParams.get('client_id'), ru = to.searchParams.get('redirect_uri');
    if (cid !== cfg.sso.clientId) return { name, ok: false, detail: `The portal uses the SSO client ID ${cid}, but setup saved ${cfg.sso.clientId}. Set OIDC_CLIENT_ID to ${cfg.sso.clientId}.` };
    if (ru !== `${publicBase}/auth/callback`) return { name, ok: false, detail: `The portal asks your SSO provider to send people back to ${ru}, but it runs at ${publicBase}. Set PUBLIC_URL to ${publicBase}.` };
    return { name, ok: true, detail: `Signing in goes to your SSO provider with client ID ${cid} and comes back to ${ru}.` };
  }

  function checkPublicUrl(base) {
    const name = 'Address matches';
    if (base === cfg.portal.publicUrl) return { name, ok: true, detail: `${base} is the address saved in setup.` };
    return { name, ok: false, detail: `You checked ${base}, but setup saved ${cfg.portal.publicUrl} as the user portal address. Sign-in will fail at ${base} until PUBLIC_URL and the redirect URI in your SSO app both use this address. Change the address in setup, then deploy the new files.` };
  }

  async function tokensCheck(up) {
    const name = 'Tokens', first = jwtLead(cfg) === 'tokens';
    if (up.jwt !== true) return { name, ok: false, detail: 'The portal does not hand out tokens yet. Deploy the latest files, which carry JWT_AUTH.' };
    if (!!up.jwtFirst !== first) return { name, ok: false, detail: first ? 'The portal still puts API keys first. Deploy the latest files, which carry JWT_AUTH=first.' : 'The portal still puts the token first. Deploy the latest files, which carry JWT_AUTH=on.' };
    if (outsideJwt(cfg)) {
      const t = await checkOutsideTrust();
      if (t?.error) return { name, ok: false, detail: t.error };
      if (!t?.trusted) return { name, ok: false, detail: 'AI Gateway no longer takes tokens from your sign-in provider: someone changed its JWKS URL or keys in Strata Cloud Manager. Turn on JWT on Keys, or put them back.' };
    }
    return { name, ok: true, detail: first ? 'People get a token on Token in the user portal, with API keys behind a link.' : 'People can get a token in the user portal, on API keys.' };
  }

  async function deployCheck(b) {
    const raw = text(b.url, 'Portal address');
    let u;
    try { u = new URL(raw); } catch { fail('Enter the portal address in full, for example https://portal.example.com.'); }
    if (!['http:', 'https:'].includes(u.protocol)) fail('The portal address must start with https:// or http://.');
    const path = basePathOf(raw);
    if (path === null || u.search || u.hash) fail('Enter the portal address, with the path it is served under if it has one, for example https://portal.example.com or https://tools.example.com/portal.');
    const base = u.origin + path;
    const [up, ...rest] = await Promise.all([checkUp(base), checkSignIn(base), checkPublicUrl(base)]);
    const checks = [up, ...rest, ...(await laterChecks(up))];
    const ok = checks.every(c => c.ok);
    return { ok, checks: recordCheck(base, ok, up, checks) };
  }

  // Saves the result as the last check (what the other pages read to tell the latest settings are live), and returns
  // the checks as the page shows them.
  function recordCheck(base, ok, up, checks) {
    const { delivery, reveals, jwt, jwtFirst, ...upShown } = up;
    save({ ...draft(), deploy: { ...cfg.deploy, lastCheck: { url: base, ok, at: now(), delivery: delivery ?? null, reveals: reveals ?? null, jwt: jwt ?? null, jwtFirst: jwtFirst ?? null } } });
    return [upShown, ...checks.slice(1)];
  }

  // The checks that need the portal up: keys reach people, and tokens.
  async function laterChecks(up) {
    const checks = [];
    // With a key admin, the portal must hold the delivery key, or people cannot see the keys made for them.
    if (cfg.portal.deliveryKey && up.ok) {
      const want = deliveryFingerprint(cfg.portal.deliveryKey);
      const name = 'Keys reach people';
      checks.push(up.delivery !== want
        ? { name, ok: false, detail: 'The portal cannot show people the keys you make yet. Deploy the latest files, which carry KEY_DELIVERY_KEY.' }
        : LASTING.includes(up.reveals) ? { name, ok: true, detail: 'People can see each key you make for them once, in the user portal.' }
        : up.reveals === 'unavailable' ? { name, ok: false, detail: 'The portal cannot reach where it records which keys it has shown (the ConfigMap ai-user-portal-reveals, or STATE_DIR), so it shows none. Its log says why.' }
        : up.reveals === 'memory' ? { name, ok: false, detail: 'The portal records which keys it has shown only in memory, so after a restart, or on another replica, a key could show again. Deploy the latest files.' }
        : { name, ok: false, detail: 'The portal has nowhere to record which keys it has shown, so it shows none. Deploy the latest files, which give it one.' });
    }
    // With tokens for people, the portal must hand them out the way the settings say, and AI Gateway must still take
    // the provider's tokens when someone else set that up.
    if (jwtForPeople(cfg) && up.ok) checks.push(await tokensCheck(up));
    return checks;
  }

  /* ── Publish (managed modes): the console writes the portal's settings Secret and checks the portal ── */
  // The checks run against the portal's in-cluster address, under its base path, with sign-in compared to the public
  // address. "Address matches" is left out: the portal runs exactly the PUBLIC_URL just published, and the sign-in
  // check proves it. A rollback checks only that the portal is up, since the setup now differs from what it runs.
  const publisher = portal && createPublisher({ sink: portal, cfg: () => cfg, save, audit, who: () => asker.getStore()?.user ?? null, ...publishOpts,
    checks: async (_health, kind) => {
      const pub = cfg.portal.publicUrl, at = portal.serviceUrl + (basePathOf(pub) || '');
      const up = await checkUp(at);
      if (kind === 'rollback') { const { delivery, reveals, jwt, jwtFirst, ...shown } = up; return [shown]; }
      const checks = [up, await checkSignIn(at, pub), ...(await laterChecks(up))];
      return recordCheck(pub, checks.every(c => c.ok), up, checks);
    } });
  /* ── Deploy to Kubernetes from this computer, with the operator's kubeconfig ── */
  // The kubeconfig is read for each request and kept nowhere. The operator confirms the context, cluster and
  // namespace by name; a dry run shows what would change; apply writes the settings Secret (publish.js, with its
  // resourceVersion) and then whichever of the portal's objects changed. Checks run against the public address.
  let clusterTarget = null;   // the sink of the last apply, for the run in progress and rollback
  const clusterPublisher = !proxy && createPublisher({ sink: () => clusterTarget, cfg: () => cfg, save, audit, who: () => asker.getStore()?.user ?? null, ...publishOpts,
    checks: async (_health, kind) => {
      const pub = cfg.portal.publicUrl, up = await checkUp(pub);
      if (kind === 'rollback') { const { delivery, reveals, jwt, jwtFirst, ...shown } = up; return [shown]; }
      const checks = [up, await checkSignIn(pub), ...(await laterChecks(up))];
      return recordCheck(pub, checks.every(c => c.ok), up, checks);
    } });
  const kubeconfig = () => loadKubeconfig(clusterOpts.paths || kubeconfigPaths());
  function clusterInfo() {
    if (proxy) fail('Deploy to Kubernetes runs only when the console runs on your computer, with your kubeconfig.');
    const kc = kubeconfig();
    return { ok: true, available: !!kc, contexts: contextsOf(kc), saved: cfg.cluster || null };
  }
  async function clusterPrepare(b) {
    if (proxy) fail('Deploy to Kubernetes runs only when the console runs on your computer, with your kubeconfig.');
    if (!cfg.steps.sso) fail('Set up sign-in first. The user portal does not start without it.');
    const context = text(b.context, 'Context', { max: 253 }), namespace = text(b.namespace, 'Namespace', { max: 63 });
    if (!isName(namespace)) fail('A namespace is lowercase letters, digits and dashes.');
    const replicas = b.replicas == null ? 2 : Number(b.replicas);
    if (!Number.isInteger(replicas) || replicas < 1 || replicas > 50) fail('Replicas go from 1 to 50.');
    const ingressClass = b.ingressClass ? text(b.ingressClass, 'Ingress class', { max: 63 }) : '';
    if (ingressClass && !isName(ingressClass)) fail('An ingress class is lowercase letters, digits and dashes.');
    const client = clusterClient(kubeconfig(), context, { exec: clusterOpts.exec });
    // Each of the three, by name, as the page showed them: deploying to the wrong cluster is the mistake to prevent.
    const c = b.confirm || {};
    if (c.context !== context || c.cluster !== client.cluster || c.namespace !== namespace) {
      throw new Fail(400, 'Confirm the context, the cluster and the namespace before deploying.', { code: 'CONFIRM_TARGET', target: { context, cluster: client.cluster, server: client.server, namespace } });
    }
    const pub = cfg.portal.publicUrl;
    const settings = portalSettings(cfg);
    try { parseConfigFile(JSON.stringify({ revision: 1, settings }), { allowHttp: !!publishOpts.allowHttp }); } catch (err) { fail(`The portal would refuse these settings: ${err.message}`); }
    const image = await (clusterOpts.resolveImage || resolveImage)();
    const sink = clusterSink(client, { namespace, publicUrl: pub });
    const prev = await sink.read();
    const doc = { revision: Math.max(prev.doc?.revision || 0, cfg.publish?.live?.revision || 0) + 1, settings };
    const objects = portalObjects({ namespace, image, replicas, publicUrl: pub, ingressClass, doc, resourceVersion: prev.secret?.metadata.resourceVersion });
    return { client, sink, objects, image, target: { context, cluster: client.cluster, server: client.server, namespace }, opts: { replicas, ingressClass } };
  }
  const clustering = async fn => {
    try { return await fn(); } catch (err) {
      if (err instanceof ClusterError) throw new Fail(err.status === 409 ? 409 : 400, err.message);
      throw err;
    }
  };
  async function clusterPlan(b) {
    const p = await clusterPrepare(b);
    return { ok: true, ...p.target, image: p.image, objects: await planObjects(p.client, p.objects) };
  }
  async function clusterApply(b) {
    const run = clusterPublisher.view().run;
    if (run && run.step !== 'done') throw new Fail(409, 'A deploy is already running. Wait for it to finish.');
    const p = await clusterPrepare(b);
    const plan = await planObjects(p.client, p.objects);
    // The settings first (they say whether a new sign-in provider needs confirming), then what else changed.
    clusterTarget = p.sink;
    const published = await publishing(() => clusterPublisher.publish({ confirmIssuer: b.confirmIssuer }));
    const applied = [];
    for (const o of p.objects) {
      if (o.kind === 'Secret' || plan.find(x => x.kind === o.kind && x.name === o.metadata.name)?.action === 'unchanged') continue;
      await p.client.apply(o);
      applied.push(`${o.kind}/${o.metadata.name}`);
    }
    save({ ...draft(), cluster: { context: p.target.context, namespace: p.target.namespace, ...p.opts } });
    audit('cluster.apply', { context: p.target.context, cluster: p.target.cluster, namespace: p.target.namespace, image: p.image, applied, revision: published.run?.label });
    return { ok: true, ...p.target, applied, ...clusterPublisher.view() };
  }

  // A publish error as the page gets it: its sentence, and for an issuer change, what to confirm.
  const publishing = async fn => {
    try { return await fn(); } catch (err) {
      if (err.status) throw new Fail(err.status, err.message, err.code ? { code: err.code, ...(err.confirm && { confirm: err.confirm }) } : {});
      if (err instanceof KubeError) throw new Fail(503, err.message);
      throw err;
    }
  };

  /* ── The user portal on this machine, to try before deploying ── */
  // It is built once from the setup as it was at Start; stale tells the page that a later save changed it.
  let local = null;
  const localKey = () => JSON.stringify(envObject(cfg));
  const localState = () => (local ? { running: true, url: local.url, redirectUri: `${local.url}/auth/callback`, stale: local.key !== localKey() }
    : { running: false, url: null, redirectUri: null, stale: false });
  // Browsers try ::1 first for localhost, so a port another program holds on ::1 would send them there.
  const freeOnIpv6 = p => new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', err => resolve(err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT'));   // no IPv6 loopback: nothing can hold it
    probe.listen(p, '::1', () => probe.close(() => resolve(true)));
  });
  async function startLocal() {
    if (local) return localState();
    if (!cfg.steps.sso) fail('Set up sign-in first. The user portal signs people in with your identity provider.');
    for (let p = 3000; p <= 3010; p++) {
      if (!(await freeOnIpv6(p))) continue;
      const url = `http://localhost:${p}`;
      let app;
      // A throwaway session secret: the preview's cookie is not Secure and reaches every localhost port, so it
      // must not be a session the deployed portal (which uses the saved secret) would accept.
      // No delivery key: the preview keeps its own show-once log in memory, so it must not open the values sealed
      // for the deployed portal, or a value shown there could be shown again here (or the other way round). Its
      // sign-in lasts an hour, since another user on this computer could catch a cookie sent to localhost.
      const { KEY_DELIVERY_KEY, ...env } = envObject(cfg);
      try { app = createApp({ ...env, SESSION_SECRET: crypto.randomBytes(48).toString('base64url'), SESSION_HOURS: '1', PUBLIC_URL: url, PORT: String(p), NODE_ENV: 'development' }, { preview: true }); } catch (err) {
        fail(`The user portal could not start with the saved setup: ${String(err.message).replace(/\.$/, '')}.`);
      }
      const listening = await new Promise(resolve => { app.once('error', () => resolve(false)); app.listen(p, '127.0.0.1', () => resolve(true)); });
      if (listening) { local = { server: app, url, key: localKey() }; app.warm(); return localState(); }
    }
    fail('Ports 3000 to 3010 are all in use on this machine. Stop a program that uses one of them, then try again.');
  }
  function stopLocal() {
    if (local) { local.server.close(); local.server.closeAllConnections?.(); local = null; }
    return localState();
  }

  /* ── HTTP ── */
  const json = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
  // render: a compiled page (nonce -> HTML), or a plain string with no script.
  const html = (res, status, render) => {
    const nonce = newNonce();
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': csp(nonce) });
    res.end(typeof render === 'function' ? render(nonce) : render);
  };
  const bearer = req => String(req.headers.authorization || '').match(/^Bearer ([\w-]{20,200})$/)?.[1];
  const readBody = req => new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > BODY_LIMIT) return reject(new Fail(413, 'The request is too large.'));
    const chunks = []; let size = 0, over = false;
    req.on('data', c => {
      if (over) return;
      size += c.length;
      if (size > BODY_LIMIT) { over = true; reject(new Fail(413, 'The request is too large.')); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  // Every secret the console holds. A viewer's answers carry none of them: each value is replaced wherever it
  // appears, so a field added later cannot leak one. Demo people's passwords stay: they are for signing in to the demo.
  // Where the setup file keeps a secret. Add a path here when the setup file gets a new one.
  const SECRET_PATHS = [['scm', 'clientSecret'], ['portal', 'sessionSecret'], ['portal', 'deliveryKey'], ['sso', 'clientSecret'],
    ['keyAdmin', 'clientSecret'], ['decisions', 'apiKey'], ['demo', 'adminPassword'], ['demo', 'clientSecret'], ['demo', 'ssoBefore', 'sso', 'clientSecret']];
  const secretValues = () => [...SECRET_PATHS.map(p => p.reduce((o, k) => o?.[k], cfg)), demoAt?.adminPassword, proxy?.secret]
    .filter(v => typeof v === 'string' && v.length >= 6);
  // The setup with each secret replaced, for answers built from it (deploy files), so no quoting or encoding of a
  // secret can slip past the search in forViewer.
  const hiddenCfg = () => {
    const c = structuredClone(cfg);
    for (const p of SECRET_PATHS) {
      const o = p.slice(0, -1).reduce((x, k) => x?.[k], c), k = p.at(-1);
      if (o && typeof o[k] === 'string' && o[k]) o[k] = HIDDEN;
    }
    return c;
  };
  const forViewer = (who, body) => {
    if (who.role !== 'viewer' && !portal) return body;
    let t = JSON.stringify(body);
    // Each secret as it appears in a JSON string, and inside a JSON or YAML string within one (a deploy file).
    const once = v => JSON.stringify(v).slice(1, -1);
    const needles = [...new Set(secretValues().flatMap(v => [once(once(v)), once(v)]))].sort((a, b) => b.length - a.length);
    for (const n of needles) t = t.split(n).join(HIDDEN);
    return JSON.parse(t);
  };

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // Behind a proxy, the proxy's secret stands in for the checks below: only the proxy can reach the console.
    const host = String(req.headers.host || '').toLowerCase(), p0 = portOf();
    if (proxy) {
      // /healthz names the app and nothing else, so probes that call the console directly need no secret.
      if (!sameToken(String(req.headers['x-aiup-proxy-secret'] || ''), proxy.secret) && String(req.url).split('?')[0] !== '/healthz') {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Open the admin console through the site that hosts it.');
      }
    // DNS rebinding: a page on another site whose name now points at 127.0.0.1 still sends its own Host.
    } else if (host !== `127.0.0.1:${p0}` && host !== `localhost:${p0}`) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('The admin console answers only on 127.0.0.1 and localhost. Open the link printed in the terminal.');
    }
    const url = new URL(req.url, `http://${host}`);
    let p = url.pathname;
    // Under a base path every request carries it; /healthz answers without it too.
    if (base && p !== '/healthz') {
      if (p === base) { res.writeHead(301, { Location: `${base}/${url.search}` }); return res.end(); }
      if (!p.startsWith(`${base}/`)) return html(res, 404, page('Not found', `<h1 style="font-size:20px">Not found</h1><p><a href="${base}/" style="color:#3451E0">Go to the admin console</a></p>`));
      p = p.slice(base.length);
    }
    const route = `${req.method} ${p}`;
    const who = asker.getStore();
    if (p === '/healthz') return json(res, 200, { ok: true, app: 'admin-console' });

    // The pages are the same for everyone and hold no data. The page reads the one-time code from ?k=,
    // drops it from the address bar and trades it at /api/session.
    if (route === 'GET /') return html(res, 200, cfg.setupDone ? ADMIN_PAGE : SETUP_PAGE);
    if (route === 'GET /setup') return html(res, 200, SETUP_PAGE);
    if (req.method === 'GET' && serveVendor(req, res, p)) return;
    // Whether this console runs behind a proxy, and as whom, so the page can skip the launch link and show view-only.
    if (route === 'GET /api/whoami') return json(res, 200, proxy ? { ok: true, mode: 'proxy', role: who.role, user: who.user } : { ok: true, mode: 'local' });
    if (!p.startsWith('/api/')) return html(res, 404, page('Not found', `<h1 style="font-size:20px">Not found</h1><p><a href="${base}/" style="color:#3451E0">Go to the admin console</a></p>`));

    const authed = !!proxy || sessionLive(digest(bearer(req) ?? '').toString('base64'));
    if (proxy && route === 'POST /api/session') return json(res, 404, { ok: false, error: 'This console signs people in through the site that hosts it.', code: 'NOT_FOUND' });
    if (who.role === 'viewer' && req.method !== 'GET' && req.method !== 'HEAD') return json(res, 403, { ok: false, error: VIEW_ONLY, code: 'READ_ONLY' });
    if (!authed && route !== 'POST /api/session') return json(res, 401, { ok: false, error: 'Open the link printed in the terminal to use the admin console.', code: 'NO_SESSION' });

    let body = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (type !== 'application/json') throw new Fail(415, 'Send the request as JSON.');
      const from = req.headers.origin;
      if (from !== undefined && from !== (proxy ? proxy.origin : `http://${host}`)) throw new Fail(403, 'This request came from another site, so the admin console refused it.');
      const raw = await readBody(req);
      try { body = raw ? JSON.parse(raw) : {}; } catch { throw new Fail(400, 'The request body is not valid JSON.'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Fail(400, 'The request body must be a JSON object.');
    }

    // The launch code works once, so a copy that leaks (browser history, a process list) is useless after the
    // admin's browser used it. A tab that already has a session keeps it.
    if (route === 'POST /api/session') {
      if (!sameToken(body.code, launchCode)) return json(res, 401, { ok: false, error: LINK_USED, code: 'LINK_USED' });
      if (!reuseLaunchCode) launchCode = null;
      const session = newSecret();
      sessions.set(digest(session).toString('base64'), { at: Date.now(), seen: Date.now() });
      return json(res, 200, { ok: true, session });
    }

    const setup = {
      'GET /api/setup': () => setupState(),
      'POST /api/setup/scm': () => setupScm(body),
      'POST /api/setup/account/remove': () => removePortalAccount(),
      'GET /api/setup/scan': () => scan(),
      'POST /api/setup/connect': () => onboardConnect(body),
      'POST /api/setup/map': () => onboardMap(body),
      'POST /api/setup/sync': () => onboardSync(),
      'GET /api/setup/job': () => ({ ok: true, job: jobView() }),
      'POST /api/setup/demo': () => onboardDemo(body),
      'POST /api/setup/demo/remove': () => onboardDemoRemove(body),
      'POST /api/setup/gateway': () => setupGateway(body),
      'POST /api/setup/sso': () => setupSso(body),
      'GET /api/setup/sso/demo': () => setupDemoState(),
      'POST /api/setup/sso/demo': () => setupDemoSignIn(body),
      'POST /api/setup/jwt-lead': () => setJwtLead(body),
      'GET /api/setup/people': () => people(),
      'POST /api/setup/people': () => setupPeople(body),
      'POST /api/setup/keyadmin': () => setupKeyAdmin(body),
      'POST /api/setup/servicekeys': () => setupServiceKeys(body),
      'POST /api/setup/servicekeys/preview': () => previewServiceKeys(body),
      'POST /api/setup/done': () => finishSetup(),
    }[route];
    if (setup) return json(res, 200, forViewer(who, await answer(setup)));

    const afterSetup = {
      'GET /api/deploy': () => deployInfo(url.searchParams, who.role === 'viewer' ? hiddenCfg() : cfg),
      'POST /api/deploy/check': () => deployCheck(body),
      'GET /api/deploy/local': () => localState(),
      'GET /api/cluster': () => clusterInfo(),
      'POST /api/cluster/plan': () => clustering(() => clusterPlan(body)),
      'POST /api/cluster/apply': () => clustering(() => clusterApply(body)),
      'GET /api/cluster/run': () => (proxy ? fail('Deploy to Kubernetes runs only on your computer.') : { ok: true, ...clusterPublisher.view() }),
      'POST /api/cluster/rollback': () => clustering(() => publishing(async () => ({ ok: true, ...(await clusterPublisher.rollback()) }))),
      'GET /api/publish': () => (publisher ? { ok: true, ...publisher.view() } : fail('This console does not publish the portal: it runs on your computer. Use the deploy files.')),
      'GET /api/publish/preview': () => publishing(() => (publisher ? publisher.preview() : fail('This console does not publish the portal.'))),
      'POST /api/publish': () => publishing(async () => ({ ok: true, ...(await (publisher ? publisher.publish({ confirmIssuer: body.confirmIssuer }) : fail('This console does not publish the portal.'))) })),
      'POST /api/publish/rollback': () => publishing(async () => ({ ok: true, ...(await (publisher ? publisher.rollback() : fail('This console does not publish the portal.'))) })),
      'POST /api/deploy/local': () => {
        if (proxy && body.action === 'start') fail('The preview runs only when the console runs on your computer.');
        if (body.action === 'start') return startLocal();
        if (body.action === 'stop') return stopLocal();
        fail('Choose start or stop.');
      },
      'GET /api/admin/me': () => adminMe(),
      'GET /api/keys': () => keysInfo(url.searchParams),
      'POST /api/keys/create': () => keysApi.create(body),
      'POST /api/keys/create-missing': () => keysApi.createMissing(body),
      'POST /api/keys/rotate': () => keysApi.rotate(body),
      'POST /api/keys/expire': () => keysApi.expire(body),
      'POST /api/keys/revoke': () => keysApi.revoke(body),
      'POST /api/keys/hand-off': () => keysApi.handOff(body),
      'POST /api/keys/service': () => keysApi.createService(body),
      'GET /api/demo': () => demoState({ heal: true }),
      'GET /api/demo/suggestions': () => demoSuggestions(),
      'GET /api/demo/events': () => demoEvents(),
      'POST /api/demo/start': () => demoStart(),
      'POST /api/demo/stop': () => demoStop(),
      'POST /api/demo/remove': () => demoRemove(),
      'POST /api/demo/people': () => demoPeople(body),
      'POST /api/demo/sign-in': () => demoSignIn(body),
      'POST /api/demo/jwt': () => demoJwtSet(body),
      'POST /api/demo/token': () => demoToken(body),
      'GET /api/keys/jwt': () => jwtInfo(),
      'POST /api/keys/jwt': () => (body.enabled === false ? jwtOff() : jwtOn(body)),
      'GET /api/readiness': () => readinessInfo(url.searchParams),
      'POST /api/settings/decisions': () => setupDecisions(body),
      'POST /api/settings/claude-code': () => setupClaudeCode(body),
      'POST /api/settings/sessions': () => setupSessions(body),
      'POST /api/assistant/route': () => consoleAssistantRoute(body),
    }[route];
    if (!afterSetup) return json(res, 404, { ok: false, error: 'Not found', code: 'NOT_FOUND' });
    if (!cfg.setupDone) return json(res, 409, { ok: false, error: 'Finish setup first', code: 'SETUP_REQUIRED' });
    return json(res, 200, forViewer(who, await answer(afterSetup)));
  }

  // Who is asking: behind a proxy, what the proxy says (checked against its secret in handle); else the admin here.
  const whoOf = req => (proxy ? { role: req.headers['x-aiup-role'] === 'editor' ? 'editor' : 'viewer',
    user: isEmail(String(req.headers['x-aiup-user'] || '')) ? String(req.headers['x-aiup-user']).toLowerCase() : null } : { role: 'editor', user: null });
  server = http.createServer((req, res) => asker.run(whoOf(req), () => handle(req, res)).catch(err => {
    const known = err instanceof Fail || err instanceof ConfigError || err instanceof HttpError;
    if (!known) console.error(err);
    if (res.headersSent) return res.end();
    const status = err instanceof ConfigError ? 400 : known ? err.status : 500;
    const code = err instanceof HttpError ? err.code : err instanceof ConfigError ? 'BAD_CONFIG' : known ? FAIL_CODES[status] || 'BAD_REQUEST' : 'INTERNAL';
    json(res, status, { ok: false, error: known ? err.message : 'Something went wrong in the admin console. The terminal shows the details.', code, ...(err.extra || {}) });
  }));
  server.on('close', stopLocal);
  server.stopLocal = stopLocal;
  // A fresh one-time code for a new launch link; an unused older code stops working.
  server.newLaunchCode = () => (launchCode = newSecret());
  // With a Keycloak at a URL, set its demo realm up again in the background (src/main.js calls this once listening).
  server.demoHeal = demoHeal;
  return server;
}
