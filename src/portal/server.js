// The user portal: a backend-for-frontend over the Prisma AIRS AI Gateway management APIs, for
// everyone who signs in. They see only the workspaces they are a member of. It is read-only: their
// usage, their own API keys, the catalog. It runs on the customer's infrastructure, configured by
// environment variables that the admin console (admin.js) generates.
//
// People sign in with the customer's own SSO (any OIDC IdP); SCM has no per-user roles. Everything
// that talks to SCM lives in gateway.js: one service-account token, GET-only management calls.
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import pkg from '../../package.json' with { type: 'json' };
import { createGateway, gatewayConfigFromEnv, HttpError, isLoopback } from '../shared/gateway.js';
import { checkDeliveryKey, deliveryFingerprint, openSealed, sealId, serviceSeal } from '../shared/seal.js';
import { createRevealLog, LATE_MS } from './reveals.js';
import { SESSION_DEFAULTS, basePathOf } from '../console/config.js';
import { decisionsConfigFromEnv, guideModelSelection, routeAssistantQuestion } from '../shared/decisions.js';
// Text imports put the UI inside the compiled binary, so the binary needs no files beside it.
// The styles (app.css) and the shared building blocks (shared.jsx) are inlined into the page at startup.
import userHtml from '../ui/index.html' with { type: 'text' };
import appCss from '../ui/app.css' with { type: 'text' };
import reactJs from '../ui/vendor/react.production.min.js' with { type: 'text' };
import reactDomJs from '../ui/vendor/react-dom.production.min.js' with { type: 'text' };
import sharedJsx from '../ui/shared.jsx' with { type: 'text' };

/* ── Pages: JSX compiled once at startup, a fresh CSP nonce per response ── */
// The pages are written as <script type="text/babel"> for readability. Compiling them here with Bun's
// transpiler (classic runtime: React.createElement, React.Fragment) means the browser needs no Babel
// download and no eval. Every inline script gets the response's nonce, so the CSP allows no other.
const jsx = new Bun.Transpiler({ loader: 'jsx', target: 'browser',
  tsconfig: { compilerOptions: { jsx: 'react', jsxFactory: 'React.createElement', jsxFragmentFactory: 'React.Fragment' } } });
const js = new Bun.Transpiler({ loader: 'js' });
const NONCE = '\u0000nonce\u0000';   // cannot occur in a page; split on it once, joined with the nonce per response

// Returns render(nonce) -> HTML. Throws at startup if a page script would need a module import.
/* ── Tokens from the identity provider, as AI Gateway reads them ── */
export const claimsOf = token => { try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url')); } catch { return {}; } };
export const headOf = token => { try { return JSON.parse(Buffer.from(String(token).split('.')[0], 'base64url')); } catch { return {}; } };
const scopesOf = c => (Array.isArray(c.scopes) ? c.scopes : String(c.scopes ?? c.scope ?? '').split(' ')).map(String).filter(Boolean);
// What AI Gateway needs that the token does not carry, as the admin would fix it in the provider. orgs: the
// organisations the person's workspaces belong to; email: whose token it should be.
export function tokenGaps(token, { orgs = [], email } = {}) {
  const c = claimsOf(token), head = headOf(token), scopes = scopesOf(c);
  const mail = String(c.email_id || '').toLowerCase();
  const slug = typeof c.workspace_slug === 'string' ? c.workspace_slug : null;
  const missing = [];
  if (head.alg !== 'RS256') missing.push(`AI Gateway takes RS256 tokens only; this one is ${String(head.alg || 'unsigned').slice(0, 20)}.`);
  if (!c.organisation_id) missing.push('It has no organisation_id claim.');
  else if (orgs.length && !orgs.includes(c.organisation_id)) missing.push('Its organisation_id is not your organisation\'s.');
  if (!scopes.some(x => x.replace(/^portkey\./, '') === 'completions.write')) missing.push('Its scope does not include completions.write.');
  if (!mail && !slug) missing.push('It has no email_id claim, so AI Gateway cannot tell which workspaces are yours.');
  else if (mail && email && mail !== email) missing.push('Its email_id is not your email address.');
  return missing;
}
// AI Gateway's sentence from an error answer, without its product prefix and error code.
const gatewaySaid = j => String(j?.error?.message || j?.message || '').replace(/^\S+ Error:\s*/, '').replace(/\s*Error Code: \w+\.?\s*$/, '').trim();
// Whether AI Gateway takes a token: a models list with it, and AI Gateway's own reason when it refuses.
export async function tokenVerdict(gatewayUrl, token) {
  let r, j;
  try {
    r = await fetch(`${gatewayUrl}/models`, { headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    j = await r.json().catch(() => null);
  } catch { return { ok: null, text: 'Could not reach AI Gateway to try this token.' }; }
  if (r.ok) return { ok: true, text: 'AI Gateway accepts this token.' };
  const said = gatewaySaid(j);
  if (/no matching key/i.test(said)) return { ok: false, code: 'unknown_key', text: 'AI Gateway does not have the key this token was signed with. Ask your admin to update JWT in the admin console.' };
  if (/expired/i.test(said)) return { ok: false, code: 'expired', text: 'This token has expired. Get a new one.' };
  if (/no valid scopes/i.test(said)) return { ok: false, code: 'scope', text: 'AI Gateway found no scope it accepts in this token. Ask your admin.' };
  if (/no workspace could be resolved/i.test(said)) return { ok: false, code: 'workspace', text: 'AI Gateway could not match this token to a workspace you are a member of. Ask your admin.' };
  return { ok: false, code: 'refused', text: `AI Gateway refused this token (HTTP ${r.status})${said ? `: ${said.slice(0, 200).replace(/\.$/, '')}` : ''}.` };
}

export function compilePage(html, name = 'page') {
  const out = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>[ \t]*\n?/gi, (tag, attrs, body) => {
    if (/\bsrc\s*=/i.test(attrs)) return /\bsrc\s*=\s*["'][^"']*babel[^"']*["']/i.test(attrs) ? '' : tag;
    const type = attrs.match(/\btype\s*=\s*["']([^"']*)["']/i)?.[1].toLowerCase() || '';
    if (type === 'text/babel' || type === 'text/jsx') {
      // The transpiler turns '<\/script>' back into '</script>', which would end the script early.
      let code;
      try { code = jsx.transformSync(body).replace(/<\/(script)/gi, '<\\/$1'); } catch (err) {
        throw new Error(`${name} does not compile: ${String(err.message || err).split('\n')[0]}`);
      }
      if (js.scan(code).imports.length) throw new Error(`${name} compiled to code with import statements`);
      return `<script${NONCE}>\n${code}</script>\n`;
    }
    if (!type || type === 'text/javascript' || type === 'module') return `<script${attrs}${NONCE}>${body}</script>\n`;
    return tag;   // data blocks (application/json and the like) are not run
  });
  const parts = out.split(NONCE);
  return nonce => parts.join(` nonce="${nonce}"`);
}
export const newNonce = () => crypto.randomBytes(18).toString('base64');

// React and ReactDOM, served by each app itself (the same bytes as the npm release, checked by the pages'
// Subresource Integrity), so no page loads code from another site. The version is in the path, so browsers
// keep them for a year.
const VENDOR = new Map([['/vendor/react@18.3.1.js', reactJs], ['/vendor/react-dom@18.3.1.js', reactDomJs]]
  .map(([p, text]) => [p, { plain: Buffer.from(text), gzip: zlib.gzipSync(text) }]));
export function serveVendor(req, res, p) {
  const f = VENDOR.get(p);
  if (!f) return false;
  const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff', vary: 'accept-encoding', ...(gz && { 'content-encoding': 'gzip' }) });
  res.end(gz ? f.gzip : f.plain);
  return true;
}

const USER_HTML = userHtml.replace('/* @app-css */', () => appCss).replace('/* @shared */', () => sharedJsx);
const USER_PAGE = compilePage(USER_HTML, 'src/ui/index.html');
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
// The portal name goes in the served <title>, so the sign-in screen and the first tab title carry it.
const userPageNamed = name => (name === 'AI User Portal' ? USER_PAGE
  : compilePage(USER_HTML.replace('<title>AI User Portal</title>', () => `<title>${escapeHtml(name)}</title>`), 'src/ui/index.html'));
const userCsp = nonce => ["default-src 'self'", `script-src 'self' 'nonce-${nonce}'`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com data:',
  "img-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'"].join('; ');

/** How a sign-in ends. Every outcome but ok redirects to /?auth=<outcome>; the page shows SIGN_IN_NOTICES[outcome]. */
export const SIGN_IN_OUTCOMES = Object.freeze(['ok', 'denied', 'provider_error', 'tx_expired', 'provider_unavailable', 'failed', 'unverified_email', 'no_email', 'bad_email']);
/** The sentences the sign-in screen shows for each ?auth= value (src/ui/index.html keeps the same list). */
export const SIGN_IN_NOTICES = Object.freeze({
  signed_out: 'You signed out of {name}. Your company account may still be signed in on this browser.',
  expired: 'Your session ended. Sign in again.',
  denied: 'Your company account is not allowed to use this portal. Ask your admin for access.',
  provider_error: 'Your sign-in provider returned an error. Try again. If it happens again, tell your admin.',
  tx_expired: 'Sign-in took too long or started in another tab. Sign in again.',
  provider_unavailable: 'Your sign-in provider did not answer. Try again in a minute.',
  failed: 'Sign-in could not finish. Try again. If it happens again, tell your admin.',
  unverified_email: 'Your sign-in provider says your email address is not verified. Ask your admin.',
  no_email: 'Your account has no email address, which the portal needs. Ask your admin.',
  bad_email: 'The email address on your account has characters the portal does not take. Ask your admin.',
});
export const PORTAL_PHASES = Object.freeze(['warming', 'ready', 'misconfigured']);
class SignInFailed extends Error { constructor(outcome, reason) { super(reason); this.outcome = outcome; } }
const signInFail = (outcome, reason) => {
  if (!SIGN_IN_OUTCOMES.includes(outcome) || outcome === 'ok') throw new Error(`not a sign-in failure: ${outcome}`);
  throw new SignInFailed(outcome, reason);
};

// opts.kube: a stand-in for the Kubernetes API, for tests of REVEAL_STORE=kubernetes. opts.lateMs: when Show key
// counts as late (reveals.js LATE_MS), for tests.
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function createApp(env = process.env, opts = {}) {
  const port = Number(env.PORT) || 3000;
  const trim = u => (u || '').replace(/\/+$/, '');
  const gw = createGateway(gatewayConfigFromEnv(env));
  const { cached } = gw;
  const cfg = {
    publicUrl: trim(env.PUBLIC_URL || `http://localhost:${port}`),
    sessionSecret: env.SESSION_SECRET || '',
    // SESSION_HOURS: how long a sign-in lasts, a week at most. SESSION_IDLE_MINUTES: it ends sooner after that many
    // minutes without a request (0: never). Both set by the admin in the console.
    sessionHours: env.SESSION_HOURS ? Number(env.SESSION_HOURS) : SESSION_DEFAULTS.hours,
    idleMinutes: env.SESSION_IDLE_MINUTES != null && env.SESSION_IDLE_MINUTES !== '' ? Number(env.SESSION_IDLE_MINUTES) : SESSION_DEFAULTS.idleMinutes,
    oidc: {
      issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET,
      emailClaim: env.OIDC_EMAIL_CLAIM || 'email', scopes: env.OIDC_SCOPES || 'openid email profile',
      // OIDC_BACKCHANNEL_URL: where this server reaches the provider when the issuer's own address does not work from
      // here, such as an in-cluster address next to a public issuer behind a sign-in gate. Every call the server makes
      // goes there; browsers, and every check of the issuer, keep OIDC_ISSUER.
      backchannel: trim(env.OIDC_BACKCHANNEL_URL),
    },
    devEmail: env.DEV_LOGIN_EMAIL?.toLowerCase(),
    // What the browser code is told.
    userUi: {
      portalName: env.PORTAL_NAME || 'AI User Portal',
      gatewayUrl: trim(env.GATEWAY_URL),
      docsUrl: env.DOCS_URL || null,
      // Whether the admin hands service keys to people (SERVICE_KEY_METADATA), so the page lists them.
      serviceKeys: gw.serviceKeySettings.metadataKeys.length > 0,
      // Whether people get tokens here (JWT_AUTH on or first), so API keys offers one; first: the token leads.
      jwt: ['on', 'first'].includes(env.JWT_AUTH),
      jwtFirst: env.JWT_AUTH === 'first',
      // Whether /v1/decisions is configured on this portal (otherwise guidance & routing use local fallbacks).
      decisions: decisionsConfigFromEnv(env).enabled,
    },
    decisions: decisionsConfigFromEnv(env),
    // JWT_AUTH=on: people get an access token from the SSO provider here, to call AI Gateway with instead of a key.
    // first: the same, and the pages lead with the token, with API keys behind a link.
    // JWT_SCOPES: what the token request asks for, on top of OIDC_SCOPES.
    jwt: ['on', 'first'].includes(env.JWT_AUTH) ? { scopes: env.JWT_SCOPES || 'completions.write', first: env.JWT_AUTH === 'first' } : null,
  };
  const userPage = userPageNamed(cfg.userUi.portalName);
  for (const v of ['SCM_CLIENT_ID', 'SCM_CLIENT_SECRET', 'SCM_TSG_ID', 'GATEWAY_URL']) if (!env[v]) throw new Error(`${v} is required`);
  if (cfg.sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  // The path the portal is served under, from PUBLIC_URL: '' at the root of its host, or /portal behind a proxy
  // that serves it at https://tools.example.com/portal. Every route, redirect and cookie lives under it.
  const base = /[?#]/.test(cfg.publicUrl) ? null : basePathOf(cfg.publicUrl);
  if (base === null) throw new Error('PUBLIC_URL must be an address with an optional path of letters, digits and - . _ ~, and no ? or # part');
  if (!(cfg.sessionHours > 0 && cfg.sessionHours <= SESSION_DEFAULTS.maxHours)) throw new Error(`SESSION_HOURS must be a number of hours above 0 and at most ${SESSION_DEFAULTS.maxHours}`);
  if (!(Number.isInteger(cfg.idleMinutes) && cfg.idleMinutes >= 0 && cfg.idleMinutes <= SESSION_DEFAULTS.maxIdleMinutes)) throw new Error(`SESSION_IDLE_MINUTES must be a whole number of minutes from 0 to ${SESSION_DEFAULTS.maxIdleMinutes}`);
  if (cfg.devEmail && env.NODE_ENV === 'production') throw new Error('DEV_LOGIN_EMAIL is not allowed in production');
  // Dev sign-in lets anyone in as DEV_LOGIN_EMAIL, so it works only for a portal on this machine.
  if (cfg.devEmail && !isLoopback(cfg.publicUrl)) throw new Error('DEV_LOGIN_EMAIL works only when PUBLIC_URL is a localhost address');
  if (env.JWT_AUTH && !['on', 'first', 'off'].includes(env.JWT_AUTH)) throw new Error('JWT_AUTH must be on, first or off');
  if (cfg.jwt && cfg.devEmail) throw new Error(`JWT_AUTH=${env.JWT_AUTH} needs SSO sign-in: tokens come from the SSO provider, and DEV_LOGIN_EMAIL has none`);
  if (cfg.jwt && !/^[\x21-\x7e]+( [\x21-\x7e]+)*$/.test(cfg.jwt.scopes)) throw new Error('JWT_SCOPES must be scope names split by single spaces');
  if (!cfg.devEmail && !(cfg.oidc.issuer && cfg.oidc.clientId && cfg.oidc.clientSecret)) {
    throw new Error('Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET (or DEV_LOGIN_EMAIL for local dev)');
  }
  if (cfg.oidc.backchannel) {
    let u; try { u = new URL(cfg.oidc.backchannel); } catch { u = null; }
    if (!u || !['https:', 'http:'].includes(u.protocol) || u.username || u.password || /[?#]/.test(env.OIDC_BACKCHANNEL_URL)) {
      throw new Error('OIDC_BACKCHANNEL_URL must be an https:// or http:// address with no user name, password, ? or # part');
    }
  }
  // Opens the key values the admin console seals for each person (seal.js). Unset: new keys wait for it.
  const deliveryKey = env.KEY_DELIVERY_KEY ? checkDeliveryKey(env.KEY_DELIVERY_KEY) : null;
  const delivery = deliveryKey ? deliveryFingerprint(deliveryKey) : null;
  // Where the portal remembers which key values it has shown, so each is shown once (reveals.js). Null: a
  // production portal with nowhere to remember, which shows no values.
  const reveals = createRevealLog(env, { kube: opts.kube });
  let revealsOk = !!reveals;   // false after warm() finds the store unusable, until a claim succeeds
  const secureCookie = /^https:\/\//i.test(cfg.publicUrl);
  const redirectUri = `${cfg.publicUrl}/auth/callback`;

  /* ── Signed cookies (stateless, so any replica can serve any request) ── */
  const hmac = p => crypto.createHmac('sha256', cfg.sessionSecret).update(p).digest('base64url');
  // Each cookie carries its purpose, so the sign-in state cookie can never stand in for a session.
  const sign = (typ, obj) => { const p = Buffer.from(JSON.stringify({ ...obj, typ })).toString('base64url'); return `${p}.${hmac(p)}`; };
  // A signed cookie is absent, invalid (bad signature, another purpose, unreadable), expired or active.
  const readSigned = (typ, v) => {
    if (!v) return { state: 'absent' };
    const [p, s] = v.split('.');
    // Compare bytes, not characters: a non-ASCII signature of the right length would make timingSafeEqual throw.
    const got = Buffer.from(s || ''), want = Buffer.from(hmac(p || ''));
    if (!s || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return { state: 'invalid' };
    let obj; try { obj = JSON.parse(Buffer.from(p, 'base64url')); } catch { return { state: 'invalid' }; }
    if (obj?.typ !== typ) return { state: 'invalid' };
    return obj.exp > Date.now() ? { state: 'active', value: obj } : { state: 'expired' };
  };
  const unsign = (typ, v) => { const r = readSigned(typ, v); return r.state === 'active' ? r.value : null; };
  // The first value of a name wins. Browsers send the cookie with the longest Path first, so under a base path
  // the portal's own sid (Path=/portal) beats another app's sid at Path=/ on the same host.
  const cookies = req => {
    const out = Object.create(null);
    for (const c of (req.headers.cookie || '').split(/;\s*/)) {
      const i = c.indexOf('=');
      if (i > 0 && !Object.hasOwn(out, c.slice(0, i))) out[c.slice(0, i)] = c.slice(i + 1);
    }
    return out;
  };
  const setCookie = (res, name, value, maxAgeSec, at = '/') => res.appendHeader('Set-Cookie',
    // at is a route path; the cookie's Path puts the base path in front, so another app on the host never gets it.
    `${name}=${value}; Path=${base + at === '/' ? '/' : (base + at).replace(/\/$/, '')}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureCookie ? '; Secure' : ''}`);

  /* ── The token cookie: an access token on its way from the callback to the page ── */
  // Encrypted (AES-256-GCM, a key derived from SESSION_SECRET), so the token cannot be read from the browser's
  // cookie store, sent only to POST /api/token, and good for two minutes. A long token is split over up to four
  // cookies, as a browser keeps about 4 KB in each.
  const TOKEN_PATH = '/api/token', TOKEN_PARTS = 4, PART = 3800;
  const tokenKey = Buffer.from(crypto.hkdfSync('sha256', cfg.sessionSecret, 'ai-user-portal', 'token-cookie', 32));
  const setTokenCookie = (res, obj) => {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', tokenKey, iv);
    const body = Buffer.concat([c.update(zlib.deflateRawSync(JSON.stringify(obj))), c.final()]);
    const v = Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
    if (v.length > PART * TOKEN_PARTS) return false;
    for (let i = 0; i < TOKEN_PARTS; i++) setCookie(res, `tok${i}`, v.slice(i * PART, (i + 1) * PART), i * PART < v.length ? 120 : 0, TOKEN_PATH);
    return true;
  };
  const clearTokenCookie = res => { for (let i = 0; i < TOKEN_PARTS; i++) setCookie(res, `tok${i}`, '', 0, TOKEN_PATH); };
  const openTokenCookie = jar => {
    try {
      const v = Buffer.from(Array.from({ length: TOKEN_PARTS }, (_, i) => jar[`tok${i}`] || '').join(''), 'base64url');
      const d = crypto.createDecipheriv('aes-256-gcm', tokenKey, v.subarray(0, 12));
      d.setAuthTag(v.subarray(12, 28));
      const obj = JSON.parse(zlib.inflateRawSync(Buffer.concat([d.update(v.subarray(28)), d.final()])));
      return obj && obj.exp > Date.now() ? obj : null;
    } catch { return null; }
  };

  /* ── Identity: SSO session → the workspaces the person is a member of, with their user ID in each ── */
  // Nobody sees a workspace they are not a member of (gw.membership). One workspace Strata Cloud Manager will
  // not answer for must not take the others down with it; but if it answered for none and found nothing,
  // the portal cannot say the person is in no workspace, so it says it could not check.
  const loadUser = session => cached(`user:${session.email}`, 60_000, async () => {
    const all = await gw.allWorkspaces();
    const settled = await Promise.allSettled(all.map(async w => {
      const d = await gw.wsDetail(w.id);
      const id = await gw.membership(d, session.email);
      return id ? { id: w.id, name: w.name, slug: d.slug, gatewayUserId: id, org: d.organisation_id || null } : null;
    }));
    settled.forEach((r, i) => { if (r.status === 'rejected') console.error(`workspace ${all[i].id} skipped: ${r.reason?.message}`); });
    const workspaces = settled.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
    const unknown = settled.filter(r => r.status === 'rejected').length;
    if (!workspaces.length && unknown) throw new HttpError(502, 'Could not check which workspaces you are in. Try again in a minute.', 'MEMBERSHIP_UNKNOWN');
    // Some workspaces could not say: show the ones that did, and ask again on the next request, not in a minute.
    if (unknown) gw.forget(`user:${session.email}`);
    return { email: session.email, name: session.name || session.email, workspaces };
  });

  /* ── OIDC login ── */
  // The provider must call itself exactly the issuer configured, and its endpoints must be on that origin over
  // HTTPS (or loopback, to test locally): a tampered discovery document cannot send the client secret elsewhere.
  const sameIssuer = (a, b) => String(a || '').replace(/\/$/, '') === String(b || '').replace(/\/$/, '');
  const onIssuerOrigin = u => { try { const x = new URL(u), i = new URL(cfg.oidc.issuer); return x.origin === i.origin && (x.protocol === 'https:' || isLoopback(u)); } catch { return false; } };
  // With OIDC_BACKCHANNEL_URL, the server makes its calls there: an endpoint under the issuer moves under the
  // backchannel address. The browser is still sent to the endpoints as discovered, on the issuer's address.
  const issuerBase = () => String(cfg.oidc.issuer || '').replace(/\/+$/, '');
  const underBase = (u, b) => typeof u === 'string' && !!b && (u === b || u.startsWith(`${b}/`) || u.startsWith(`${b}?`));
  // An endpoint on the issuer's origin but outside its path (no Keycloak realm does this) is not moved: the server
  // calls it at its public address.
  const serverSide = u => (cfg.oidc.backchannel && underBase(u, issuerBase()) ? cfg.oidc.backchannel + u.slice(issuerBase().length) : u);
  // A provider that already names its backchannel address for server calls (Keycloak with a dynamic backchannel
  // hostname) is fine too: that address is the admin's own setting.
  const tokenEndpointOk = u => onIssuerOrigin(u) || (!!cfg.oidc.backchannel && underBase(u, cfg.oidc.backchannel) && u !== cfg.oidc.backchannel);
  const discovery = () => cached('oidc', 3_600_000, async () => {
    let r, d;
    try { r = await fetch(`${cfg.oidc.backchannel || issuerBase()}/.well-known/openid-configuration`, { redirect: 'error', signal: AbortSignal.timeout(10_000) }); } catch (err) {
      signInFail('provider_unavailable', `discovery: ${err.name === 'TimeoutError' ? 'no answer in 10 s' : err.message}`);
    }
    if (r.status >= 500) signInFail('provider_unavailable', `discovery answered ${r.status}`);
    if (!r.ok) signInFail('provider_error', `discovery answered ${r.status}`);
    try { d = await r.json(); } catch { signInFail('provider_error', 'discovery document is not JSON'); }
    if (!sameIssuer(d?.issuer, cfg.oidc.issuer) || !tokenEndpointOk(d.token_endpoint) || !isUrl(d.authorization_endpoint)) {
      signInFail('provider_error', `discovery refused: issuer ${d?.issuer}, token endpoint ${d?.token_endpoint}`);
    }
    return d;
  });
  const txCookie = state => `oidc_${state.slice(0, 12)}`;
  const isUrl = v => { try { return /^https?:$/.test(new URL(v).protocol); } catch { return false; } };
  // seen: the last request, so a sign-in nobody uses ends after SESSION_IDLE_MINUTES. Renewed at most once a minute.
  // iss: the provider that signed the person in. When the portal moves to another (back from the demo provider,
  // say), sign-ins from the old one end, even with the same SESSION_SECRET.
  const sessionIssuer = cfg.devEmail ? 'dev' : String(cfg.oidc.issuer || '').replace(/\/+$/, '');
  const startSession = (res, s) => { const now = Date.now(); setCookie(res, 'sid', sign('sid', { ...s, iss: sessionIssuer, seen: now, exp: now + cfg.sessionHours * 3_600_000 }), Math.round(cfg.sessionHours * 3600)); };
  const idleMs = cfg.idleMinutes * 60_000;
  const touchSession = (res, v) => {
    const now = Date.now();
    if (!idleMs || now - (v.seen ?? 0) < 60_000) return;
    const { typ, ...rest } = v;
    setCookie(res, 'sid', sign('sid', { ...rest, seen: now }), Math.max(1, Math.round((v.exp - now) / 1000)));
  };
  // A path of this portal ('/', '/auth/login') gets the base path in front; the provider's address goes as it is.
  const here = to => (typeof to === 'string' && to.startsWith('/') ? base + to : String(to));
  const redirect = (res, to) => { res.writeHead(302, { Location: here(to) }); res.end(); };
  const rand = () => crypto.randomBytes(32).toString('base64url');

  // Sends the browser to the provider. One cookie per sign-in, so two tabs signing in at once do not undo each
  // other; at most 3 stay, the oldest go. extra: more tx fields (purpose) and authorize parameters.
  async function beginTx(req, res, { tx = {}, params = {}, scope = cfg.oidc.scopes } = {}) {
    const d = await discovery();
    const t = { state: rand(), nonce: rand(), verifier: rand(), exp: Date.now() + 600_000, ...tx };
    const jar = cookies(req);
    const live = Object.keys(jar).filter(k => k.startsWith('oidc_')).map(k => ({ k, exp: unsign('oidc', jar[k])?.exp ?? 0 })).sort((a, b) => b.exp - a.exp);
    for (const { k } of live.slice(2)) setCookie(res, k, '', 0);
    setCookie(res, txCookie(t.state), sign('oidc', t), 600);
    const u = new URL(d.authorization_endpoint);
    u.search = new URLSearchParams({
      response_type: 'code', client_id: cfg.oidc.clientId, redirect_uri: redirectUri, scope,
      state: t.state, nonce: t.nonce, code_challenge_method: 'S256',
      code_challenge: crypto.createHash('sha256').update(t.verifier).digest('base64url'), ...params,
    });
    redirect(res, u);
  }

  // After sign-in, always back to /: the portal has one page, so there is nothing to remember.
  async function login(req, res) {
    if (cfg.devEmail) { startSession(res, { email: cfg.devEmail }); return redirect(res, '/'); }
    return beginTx(req, res);
  }

  // The code for tokens, checked as OIDC Core asks: { c: the ID token's claims, accessToken }.
  async function exchange(url, t) {
    const d = await discovery();
    let r;
    try {
      r = await fetch(serverSide(d.token_endpoint), {
        method: 'POST', redirect: 'error', verbose: false, signal: AbortSignal.timeout(10_000),
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(cfg.oidc.clientId)}:${encodeURIComponent(cfg.oidc.clientSecret)}`).toString('base64'),
        },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: redirectUri, code_verifier: t.verifier }),
      });
    } catch (err) { signInFail('provider_unavailable', `token endpoint: ${err.name === 'TimeoutError' ? 'no answer in 10 s' : err.message}`); }
    if (r.status >= 500) signInFail('provider_unavailable', `token endpoint answered ${r.status}`);
    if (!r.ok) signInFail('failed', `token endpoint answered ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    // OIDC Core 3.1.3.7: an ID token fetched directly from the token endpoint over TLS
    // may rely on TLS instead of a signature check, so no JWKS handling is needed.
    let body, c;
    try { body = await r.json(); c = JSON.parse(Buffer.from(String(body.id_token).split('.')[1] || '', 'base64url')); } catch { c = null; }
    if (!c || typeof c !== 'object') signInFail('failed', 'id_token missing or not JSON');
    if (c.iss !== d.issuer) signInFail('failed', 'iss is not the issuer');
    if (![].concat(c.aud).includes(cfg.oidc.clientId)) signInFail('failed', 'aud is not this client');
    if (c.nonce !== t.nonce) signInFail('failed', 'nonce mismatch');
    if (!(Number(c.exp) * 1000 > Date.now())) signInFail('failed', 'exp missing or past');
    return { c, accessToken: typeof body.access_token === 'string' ? body.access_token : '' };
  }

  /* ── Tokens: an access token from the SSO provider, to call AI Gateway with instead of an API key ── */
  // The person is already signed in, so the provider is asked without a prompt (prompt=none); if it wants one
  // (login_required and the like), it is asked once more with one. The callback keeps the token in the token
  // cookie and sends the browser back to /?token=ready, and the page fetches it with POST /api/token. The portal
  // never makes or signs a token: the provider does, and AI Gateway checks it against the provider's keys,
  // which the admin console copied there. Every outcome but ready redirects to /?token=<outcome>. The page that
  // asked (from=start or from=keys) is where the person lands again, so a token shows where it was wanted.
  const SILENT_REFUSED = new Set(['login_required', 'interaction_required', 'consent_required', 'account_selection_required']);
  const tokenScopes = () => [...new Set(`${cfg.oidc.scopes} ${cfg.jwt.scopes}`.split(' ').filter(Boolean))].join(' ');
  const TOKEN_PAGES = new Set(['start', 'keys']);
  const tokenPage = v => (TOKEN_PAGES.has(v) ? v : 'keys');
  async function tokenStart(req, res, url) {
    const status = sessionStatus(req);
    if (status.state !== 'active') return redirect(res, '/auth/login');
    const from = tokenPage(url.searchParams.get('from'));
    if (!cfg.jwt) return redirect(res, `/?token=off#${from}`);
    const again = url.searchParams.get('again') === '1';
    return beginTx(req, res, { tx: { purpose: 'token', again, from }, scope: tokenScopes(),
      params: { ...(!again && { prompt: 'none' }), login_hint: status.value.email } });
  }
  const tokenOutcome = { provider_unavailable: 'unavailable', tx_expired: 'tx_expired' };
  async function tokenCallback(req, res, url, t) {
    const status = sessionStatus(req);
    if (status.state !== 'active') return redirect(res, '/?auth=expired');
    const email = status.value.email;
    const from = tokenPage(t.from);
    const done = (outcome, reason) => { console.error(`token outcome=${outcome} actor=${email} reason=${reason}`); redirect(res, `/?token=${outcome}#${from}`); };
    const said = url.searchParams.get('error');
    if (said) {
      if (!t.again && SILENT_REFUSED.has(said)) return redirect(res, `/auth/token?again=1&from=${from}`);
      return done(said === 'invalid_scope' ? 'scope' : said === 'access_denied' ? 'denied' : 'provider_error', `provider said ${said.slice(0, 60)}`);
    }
    let got;
    try { got = await exchange(url, t); } catch (err) {
      if (!(err instanceof SignInFailed)) console.error(err);
      return done(tokenOutcome[err.outcome] || 'failed', err.message);
    }
    // The token must be this person's: a provider signed in as someone else in this browser gives theirs.
    if (String(got.c[cfg.oidc.emailClaim] || '').toLowerCase() !== email) return done('other_account', 'the provider signed in someone else');
    if (got.accessToken.split('.').length !== 3) return done('not_jwt', 'the access token is not a JWT');
    if (!setTokenCookie(res, { token: got.accessToken, email, exp: Date.now() + 120_000 })) return done('too_long', 'the access token is longer than 15 KB');
    redirect(res, `/?token=ready#${from}`);
  }

  // Exactly one outcome per callback; only this sign-in's cookie is cleared.
  async function callback(req, res, url) {
    const state = url.searchParams.get('state') || '';
    const jar = cookies(req);
    // The legacy single `oidc` cookie still finishes a sign-in begun before this version.
    const own = /^[A-Za-z0-9_-]{12}/.test(state) && jar[txCookie(state)] ? txCookie(state) : 'oidc';
    setCookie(res, own, '', 0);
    const peek = readSigned('oidc', jar[own]);
    if (peek.state === 'active' && peek.value.purpose === 'token' && peek.value.state === state) return tokenCallback(req, res, url, peek.value);
    const said = url.searchParams.get('error');
    if (said) signInFail(said === 'access_denied' ? 'denied' : 'provider_error', `provider said ${said.slice(0, 60)}`);
    const tx = readSigned('oidc', jar[own]);
    if (tx.state !== 'active') signInFail('tx_expired', tx.state === 'absent' ? 'no sign-in cookie for this state' : `sign-in cookie ${tx.state}`);
    const t = tx.value;
    if (state !== t.state) signInFail('tx_expired', 'state mismatch');
    if (t.purpose === 'token') signInFail('tx_expired', 'a token request, not a sign-in');
    const { c } = await exchange(url, t);
    // The email decides whose keys and usage a person sees, so an address the IdP calls unverified is refused.
    // (=== false: Entra and other workforce IdPs leave email_verified out.)
    // Only the claim the admin chose (email by default) names a person: a username someone may pick for
    // themselves must not stand in for it.
    if (c.email_verified === false || c.email_verified === 'false') signInFail('unverified_email', 'email_verified is false');
    // ASCII only: toLowerCase folds some other letters into ASCII ones (U+212A KELVIN SIGN to k), so a distinct
    // address could become someone else's.
    const raw = String(c[cfg.oidc.emailClaim] || '');
    if (/[^\x21-\x7e]/.test(raw)) signInFail('bad_email', `the ${cfg.oidc.emailClaim} claim has characters other than ASCII`);
    const email = raw.toLowerCase();
    if (!email.includes('@')) signInFail('no_email', `no email in the ${cfg.oidc.emailClaim} claim`);
    startSession(res, { email, name: c.name || null });
    redirect(res, '/');
  }

  /* ── Phase: warming | ready | misconfigured ── */
  // warming: warm() has not settled. misconfigured: Strata Cloud Manager refused the service account (400, 401, 403).
  // While misconfigured, /healthz starts at most one background mint every 30 s, so the phase recovers without traffic.
  let warming = false, lastProbe = 0;
  const portalPhase = () => (warming ? 'warming' : [400, 401, 403].includes(gw.lastAuthStatus()) ? 'misconfigured' : 'ready');
  const healthPhase = () => {
    const phase = portalPhase();
    if (phase === 'misconfigured' && Date.now() - lastProbe >= 30_000) { lastProbe = Date.now(); gw.warmToken().catch(() => {}); }
    return phase;
  };

  /* ── HTTP ── */
  const json = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  const readJsonBody = (req, limit = 16 * 1024) => new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) return reject(new HttpError(413, 'Request is too large.', 'TOO_LARGE'));
    const chunks = []; let size = 0, over = false;
    req.on('data', c => {
      if (over) return;
      size += c.length;
      if (size > limit) { over = true; reject(new HttpError(413, 'Request is too large.', 'TOO_LARGE')); } else chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reject(new HttpError(400, 'Send a JSON object.', 'BAD_REQUEST'));
        resolve(parsed);
      } catch { reject(new HttpError(400, 'Request body is not valid JSON.', 'BAD_REQUEST')); }
    });
    req.on('error', reject);
  });
  const page = (req, res) => {
    const nonce = newNonce(), headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache',
      'content-security-policy': userCsp(nonce), vary: 'accept-encoding' };
    let body = userPage(nonce);
    // The page carries the whole UI inline, so compress it for people far from the server.
    if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) { body = zlib.gzipSync(body); headers['content-encoding'] = 'gzip'; }
    res.writeHead(200, headers);
    res.end(body);
  };
  // absent | invalid | expired | active, with the session when active.
  const sessionStatus = req => {
    const r = readSigned('sid', cookies(req).sid);
    if (r.state === 'active' && !(typeof r.value.email === 'string' && r.value.email.includes('@'))) return { state: 'invalid' };
    if (r.state === 'active' && r.value.iss !== sessionIssuer) return { state: 'expired' };
    // A cookie from before idle sign-out has no seen; its next request starts the clock.
    if (r.state === 'active' && idleMs && Date.now() - (r.value.seen ?? Date.now()) > idleMs) return { state: 'expired' };
    return r;
  };
  const match = (p, re) => { const x = p.match(re); try { return x && x.slice(1).map(decodeURIComponent); } catch { return null; } };

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    // Dev sign-in lets anyone in as DEV_LOGIN_EMAIL, so it answers only this machine, whatever address it listens on.
    if (cfg.devEmail && !LOOPBACK_PEERS.has(req.socket?.remoteAddress)) return json(res, 403, { error: 'Dev sign-in answers only this machine', code: 'NOT_LOCAL' });
    const url = new URL(req.url, cfg.publicUrl);
    let p = url.pathname;
    // Behind a proxy that serves the portal under a path, every request carries it. /healthz answers without
    // it too, for container health checks and probes that call the portal directly.
    if (base && p !== '/healthz') {
      if (p === base) { res.writeHead(301, { Location: `${base}/${url.search}` }); return res.end(); }
      if (!p.startsWith(`${base}/`)) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
      p = p.slice(base.length);
    }

    if (req.method === 'GET' && p === '/') return page(req, res);
    if (req.method === 'GET' && serveVendor(req, res, p)) return;
    // The admin console's deploy check reads app to tell this portal apart from anything else at the address.
    // delivery: which key it opens sealed key values with, so the console can tell the latest settings are deployed.
    // phase: warming | ready | misconfigured, so the deploy check can tell a portal still starting, or one
    // whose service account Strata Cloud Manager refuses, from one that works.
    // reveals: where it remembers the key values it has shown (file, kubernetes or memory), 'unavailable' when
    // that store cannot be used, or null when there is none, so no value can be shown.
    // jwt: whether people get tokens here, and jwtFirst whether the token leads, so the deploy check can tell the
    // latest settings are deployed.
    // configRevision: in file mode (--config-file), the revision of the settings this portal runs, and phase
    // config_rejected while a newer file failed its checks (opts.health, from portal-runtime.js). Never a value.
    if (p === '/healthz') return json(res, 200, { ok: true, app: 'user-portal', version: pkg.version, phase: healthPhase(), delivery,
      reveals: reveals ? (revealsOk ? reveals.kind : 'unavailable') : null, jwt: !!cfg.jwt, jwtFirst: !!cfg.jwt?.first,
      ...(opts.health && { configRevision: null, ...opts.health() }) });
    if (p === '/auth/token') {
      try { return await tokenStart(req, res, url); } catch (err) {
        if (!(err instanceof SignInFailed)) console.error(err);
        console.error(`token outcome=${tokenOutcome[err.outcome] || 'failed'} reason=${err.message}`);
        return redirect(res, `/?token=${tokenOutcome[err.outcome] || 'failed'}#${tokenPage(url.searchParams.get('from'))}`);
      }
    }
    if (p === '/auth/login' || p === '/auth/callback') {
      try { return await (p === '/auth/login' ? login(req, res) : callback(req, res, url)); } catch (err) {
        const outcome = err instanceof SignInFailed ? err.outcome : 'failed';
        if (!(err instanceof SignInFailed)) console.error(err);
        console.error(`sign-in outcome=${outcome} reason=${err.message}`);
        return redirect(res, `/?auth=${outcome}`);
      }
    }
    // A POST from the page, same origin only. A GET, which any site can send, signs no one out: it goes home.
    if (p === '/auth/logout') {
      if (req.method !== 'POST') return redirect(res, '/');
      if (req.headers.origin !== new URL(cfg.publicUrl).origin) return json(res, 403, { error: 'Sign out from the portal', code: 'CROSS_SITE' });
      setCookie(res, 'sid', '', 0);
      res.writeHead(303, { Location: here('/?auth=signed_out') });
      return res.end();
    }
    if (!p.startsWith('/api/')) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });

    // The portal never changes anything in Strata Cloud Manager, so the API takes GET only, plus POST to show
    // a key's value (a user key once, a service key handed to the person as often as they need it), to pick
    // up the token the SSO provider just gave them, to send one request through AI Gateway with the token or
    // key they give, and to run stateless /v1/decisions guidance and routing.
    const reveal = req.method === 'POST' && match(p, /^\/api\/w\/([^/]+)\/(keys|service-keys)\/([A-Za-z0-9_-]{1,128})\/reveal$/);
    const pickUp = req.method === 'POST' && p === TOKEN_PATH;
    const attempt = req.method === 'POST' && match(p, /^\/api\/w\/([^/]+)\/try$/);
    const guide = req.method === 'POST' && match(p, /^\/api\/w\/([^/]+)\/guide$/);
    const assist = req.method === 'POST' && p === '/api/assistant/route';
    if (req.method !== 'GET' && !reveal && !pickUp && !attempt && !guide && !assist) return json(res, 405, { error: 'The portal is read-only', code: 'READ_ONLY' });
    const status = sessionStatus(req);
    if (status.state !== 'active') return json(res, 401, { error: 'Sign in to continue', code: 'SIGNED_OUT', reason: status.state });
    const session = status.value;
    touchSession(res, session);
    // A key value, token, request to try, or stateless decision request is accepted only from this portal's origin.
    if (reveal || pickUp || attempt || guide || assist) {
      const site = req.headers['sec-fetch-site'];
      if (req.headers.origin !== new URL(cfg.publicUrl).origin || (site && site !== 'same-origin')) return json(res, 403, { error: 'Open this from the portal', code: 'CROSS_SITE' });
      if (reveal) return revealApi(res, session, ...reveal);
      if (pickUp) return tokenApi(req, res, session);
      if (attempt) return tryApi(req, res, session, attempt[0]);
      if (guide) return guideApi(req, res, session, guide[0]);
      return assistantRouteApi(req, res, session);
    }
    return userApi(res, p, session);
  }

  // One line per attempt to show a key value, so an operator can see who saw which key. Never the value.
  const audit = (event, fields) => console.log(JSON.stringify({ audit: event, t: new Date().toISOString(), ...fields }));

  /* The person's own workspaces, usage and keys. No admin data or flags. */
  async function userApi(res, p, session) {
    const m = p === '/api/me' ? null : match(p, /^\/api\/w\/([^/]+)\/(overview|keys|service-keys|catalog)$/);
    // A page loaded before 1.6.0 asks for a value with GET; it can be shown only once now, from a fresh page.
    if (/^\/api\/w\/[^/]+\/keys\/[^/]+\/secret$/.test(p)) return json(res, 409, { error: 'Reload the page to show this key.', code: 'RELOAD' });
    if (p !== '/api/me' && !m) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });   // before any management call
    const user = await loadUser(session);
    if (p === '/api/me') {
      return json(res, 200, {
        user: { name: user.name, email: user.email },
        workspaces: user.workspaces.map(w => ({ id: w.id, name: w.name, slug: w.slug })),
        config: cfg.userUi,
      });
    }
    const ws = user.workspaces.find(w => w.id === m[0]);
    if (!ws) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    if (m[1] === 'overview') return json(res, 200, await cached(`overview:${ws.id}:${user.email}`, 30_000, () => gw.overview(ws, user)));
    if (m[1] === 'keys') return json(res, 200, await ownKeys(ws));
    if (m[1] === 'service-keys') return json(res, 200, await handedKeys(ws, user));
    return json(res, 200, await gw.catalog(ws));
  }

  // The person's keys. sealed is true only while a key's value can still be shown: it is sealed for them, this
  // portal can open it, and it has not been shown yet.
  async function ownKeys(ws) {
    const keys = await gw.listKeys(ws, 'mine');
    let shown = null;
    if (deliveryKey && reveals && keys.some(k => k.sealId)) {
      shown = await reveals.shown().catch(err => { console.error(`Show key: could not read which keys were shown: ${err.message}`); return null; });
    }
    return keys.map(({ sealId: seal, ...k }) => ({ ...k, sealed: !!(seal && shown && !shown.has(`${ws.id}/${k.id}/${seal}`)) }));
  }

  // The service keys handed to this person: those whose owner label names their email, or an identifier the
  // admin maps to it. showable: its value is sealed for this portal, so Show key can open it.
  const ownsKey = (labels, email) => labels.some(l => l.emails.includes(email));
  async function handedKeys(ws, user) {
    const email = user.email.toLowerCase();
    return (await gw.labelledServiceKeys(ws)).filter(k => ownsKey(k.labels, email)).map(({ sealId: _s, sealed, user_id: _u, owner: _o, labels, ...k }) => ({
      ...k, labels: labels.map(({ key, value }) => ({ key, value })), showable: !!(deliveryKey && sealed),
    }));
  }

  /* The token the SSO provider just gave this person, once: what it says, what is missing for AI Gateway, and
     whether AI Gateway takes it (one GET /models with it, which runs no model). Logged without the token. */
  const gatewayCheck = token => tokenVerdict(cfg.userUi.gatewayUrl, token);
  async function tokenApi(req, res, session) {
    const t = openTokenCookie(cookies(req));
    clearTokenCookie(res);
    const log = (outcome, extra) => audit('token.show', { outcome, actor: session.email, ...extra });
    if (!cfg.jwt) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    if (!t || t.email !== session.email) { log('none'); return json(res, 410, { error: 'That token was not picked up in time. Get a new one.', code: 'NO_TOKEN' }); }
    const user = await loadUser(session);
    const c = claimsOf(t.token), head = headOf(t.token);
    const slug = typeof c.workspace_slug === 'string' ? c.workspace_slug : null;
    const missing = tokenGaps(t.token, { orgs: [...new Set(user.workspaces.map(w => w.org).filter(Boolean))], email: session.email });
    const gateway = await gatewayCheck(t.token);
    log('ok', { exp: c.exp ?? null, kid: head.kid ?? null, gateway: gateway.code || (gateway.ok ? 'accepted' : 'unreachable') });
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      token: t.token, expiresAt: Number(c.exp) > 0 ? Number(c.exp) * 1000 : null,
      workspace: slug ? user.workspaces.find(w => w.slug === slug)?.name || slug : null,
      missing, gateway,
    }));
  }

  /* One chat request through AI Gateway with the token or key the person gives, so Getting started can show the
     answer as it comes back. It goes to this portal's AI Gateway address and nowhere else, changes nothing in
     Strata Cloud Manager, and the token or key is neither kept nor logged. */
  const CREDENTIAL = /^[\x21-\x7e]{1,16384}$/;
  async function tryApi(req, res, session, wsId) {
    const body = await readJsonBody(req, 32 * 1024);
    const credential = typeof body.credential === 'string' ? body.credential.trim() : '';
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!credential) return json(res, 400, { error: 'Add your token or API key first.', code: 'BAD_REQUEST' });
    if (!CREDENTIAL.test(credential)) return json(res, 400, { error: 'That is not a token or key. Paste only its value.', code: 'BAD_REQUEST' });
    if (!model || model.length > 200) return json(res, 400, { error: 'Choose a model first.', code: 'BAD_REQUEST' });
    const user = await loadUser(session);
    const ws = user.workspaces.find(w => w.id === wsId);
    if (!ws) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    const log = (outcome, extra) => audit('try', { outcome, actor: session.email, ws: ws.id, ...extra });
    // A token that names no workspace, for someone in several, needs the one to use.
    const claims = credential.split('.').length === 3 ? claimsOf(credential) : null;
    const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json',
      ...(claims && !claims.workspace_slug && user.workspaces.length > 1 && { 'x-portkey-workspace': ws.slug }) };
    const started = Date.now();
    let r, text;
    try {
      r = await fetch(`${cfg.userUi.gatewayUrl}/chat/completions`, { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }] }) });
      text = (await r.text()).slice(0, 64 * 1024);
    } catch (err) {
      log('unreachable');
      return json(res, 502, { error: err.name === 'TimeoutError' ? 'AI Gateway did not answer in 60 seconds.' : 'Could not reach AI Gateway.', code: 'GATEWAY_UNREACHABLE' });
    }
    const ms = Date.now() - started;
    let j = null; try { j = JSON.parse(text); } catch { /* not JSON: shown as it is */ }
    const reply = j?.choices?.[0]?.message?.content;
    log(r.ok ? 'ok' : 'refused', { status: r.status, ms });
    res.setHeader('cache-control', 'no-store');
    return json(res, 200, {
      ok: r.ok, status: r.status, ms,
      model: typeof j?.model === 'string' ? j.model.slice(0, 200) : model,
      reply: typeof reply === 'string' ? reply.slice(0, 4000) : null,
      error: r.ok ? null : gatewaySaid(j).slice(0, 300) || `HTTP ${r.status}`,
      raw: (j ? JSON.stringify(j, null, 2) : text).slice(0, 20_000),
    });
  }

  /* Stateless /v1/decisions helpers: guided model & workspace selection, and assistant question routing.
     Both degrade cleanly to local deterministic fallbacks when DECISIONS_MODEL / DECISIONS_API_KEY is unset
     or the gateway does not serve /v1/decisions. */
  async function guideApi(req, res, session, wsId) {
    const body = await readJsonBody(req);
    const useCase = typeof body.useCase === 'string' ? body.useCase.trim() : '';
    if (!useCase) return json(res, 400, { error: 'Describe your use case first.', code: 'BAD_REQUEST' });
    if (useCase.length > 2000) return json(res, 400, { error: 'Keep the use case under 2000 characters.', code: 'BAD_REQUEST' });
    const user = await loadUser(session);
    const ws = user.workspaces.find(w => w.id === wsId);
    if (!ws) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    const cat = await gw.catalog(ws);
    const result = await guideModelSelection(cfg.decisions, {
      useCase,
      models: cat.models,
      workspaces: user.workspaces,
      currentWorkspaceId: ws.id,
    }, { fetchImpl: opts.decisionsFetch });
    return json(res, 200, result);
  }

  async function assistantRouteApi(req, res, session) {
    const body = await readJsonBody(req);
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) return json(res, 400, { error: 'Enter a question to route.', code: 'BAD_REQUEST' });
    if (question.length > 2000) return json(res, 400, { error: 'Keep the question under 2000 characters.', code: 'BAD_REQUEST' });
    const user = await loadUser(session);
    const ws = body.workspaceId ? user.workspaces.find(w => w.id === body.workspaceId) : user.workspaces[0];
    const result = await routeAssistantQuestion(cfg.decisions, {
      question,
      context: { workspace: ws?.name || null, jwtEnabled: !!cfg.jwt },
    }, { fetchImpl: opts.decisionsFetch });
    return json(res, 200, result);
  }

  async function revealApi(res, session, wsId, kind, keyId) {
    const user = await loadUser(session);
    const ws = user.workspaces.find(w => w.id === wsId);
    if (!ws) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    return kind === 'keys' ? revealKey(res, user, ws, keyId) : revealServiceKey(res, user, ws, keyId);
  }

  const noStore = (res, secret) => {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ secret }));
  };

  /* A service key handed to this person: its value, sealed in the key's description when the admin console
     rotated it. Shown as often as they need, like a shared secret in a vault; every showing is logged. */
  async function revealServiceKey(res, user, ws, keyId) {
    const log = (outcome, extra) => audit('servicekey.reveal', { outcome, actor: user.email, ws: ws.id, key_id: keyId, ...extra });
    if (tooManyReveals(user.email)) { log('rate_limited'); return json(res, 429, { error: 'Too many tries. Wait a minute, then try again.', code: 'RATE_LIMITED' }); }
    const k = await gw.sealedServiceKey(ws, keyId);
    if (!k || !ownsKey(k.labels, user.email.toLowerCase())) { log('not_found'); return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' }); }
    if (!deliveryKey) {
      log('delivery_off');
      return json(res, 409, { error: opts.preview ? 'The preview does not show key values. Show them in the deployed user portal.' : 'This portal cannot show keys yet. Ask your admin to deploy its latest files.', code: 'DELIVERY_OFF' });
    }
    const secret = openSealed(k.description, deliveryKey, serviceSeal(ws.id, keyId));
    if (!secret) { log('not_sealed'); return json(res, 409, { error: 'This key cannot be shown here. Ask your admin to hand it off from the admin console.', code: 'NOT_SEALED' }); }
    log('ok', { labels: k.labels.map(l => `${l.key}=${l.value}`) });
    noStore(res, secret);
  }

  /* A key the admin console made or rotated for this person: its value, sealed in the key's description, shown once. */
  // Each try reads the workspace's keys fresh. A person opens a key now and then; 20 tries a minute is plenty.
  const tries = new Map();
  const tooManyReveals = who => {
    const t = Date.now(), recent = (tries.get(who) || []).filter(x => t - x < 60_000);
    if (tries.size > 10_000) tries.clear();
    tries.set(who, [...recent, t]);
    return recent.length >= 20;
  };
  async function revealKey(res, user, ws, keyId) {
    const log = (outcome, extra) => audit('key.reveal', { outcome, actor: user.email, ws: ws.id, key_id: keyId, ...extra });
    if (tooManyReveals(user.email)) { log('rate_limited'); return json(res, 429, { error: 'Too many tries. Wait a minute, then try again.', code: 'RATE_LIMITED' }); }
    const since = Date.now();
    const own = await gw.ownSealedKey(ws, keyId);
    if (!own) { log('not_found'); return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' }); }
    if (!deliveryKey) {
      log('delivery_off');
      return json(res, 409, { error: opts.preview ? 'The preview does not show key values. Show them in the deployed user portal.' : 'This portal cannot show keys yet. Ask your admin to deploy its latest files.', code: 'DELIVERY_OFF' });
    }
    if (!reveals) {
      log('reveals_off');
      return json(res, 409, { error: 'This portal cannot show keys yet. Ask your admin to deploy its latest files.', code: 'REVEALS_OFF' });
    }
    const secret = openSealed(own.description, deliveryKey, { workspaceId: ws.id, userId: ws.gatewayUserId, keyId });
    if (!secret) { log('not_sealed'); return json(res, 409, { error: 'This key cannot be shown here. Ask your admin to rotate it.', code: 'NOT_SEALED' }); }
    // Recorded before the value leaves, so two tabs, devices or replicas cannot both show it. Entries for
    // sealed values no longer on any key in this workspace are retired at the same time (reveals.js prune).
    const seal = sealId(own.description);
    const id = `${ws.id}/${keyId}/${seal}`;
    const gone = e => e.startsWith(`${ws.id}/`) && !own.sealed.has(e.slice(ws.id.length + 1));
    let first;
    try { first = await reveals.claim(id, { gone, since }); } catch (err) {
      revealsOk = false;
      log('unrecorded', { reason: err.message });
      console.error(`Show key: could not record that a key was shown, so it was not shown: ${err.message}`);
      return json(res, 503, { error: 'Could not show the key right now. Try again in a minute.', code: 'REVEALS_UNAVAILABLE' });
    }
    revealsOk = true;
    if (!first) { log('already_shown'); return json(res, 410, { error: 'This key was already shown. If you did not keep it, ask your admin to rotate it.', code: 'ALREADY_SHOWN' }); }
    // A slow request may have read a value that was rotated away since, and whose entry has been dropped: it is
    // shown only if the key still carries it. A sealed value never comes back, so if it is still there it was
    // never retired, and this claim is its first.
    if (Date.now() - since > (opts.lateMs ?? LATE_MS)) {
      let now;
      try { now = await gw.ownSealedKey(ws, keyId); } catch (err) {
        log('late_unchecked', { reason: err.message });
        return json(res, 503, { error: 'Could not show the key right now. Ask your admin to rotate it.', code: 'REVEALS_UNAVAILABLE' });
      }
      if (sealId(now?.description) !== seal) {
        log('rotated');
        return json(res, 409, { error: 'This key changed while it was being opened. Reload the page to see it now.', code: 'ROTATED' });
      }
    }
    log('ok');
    noStore(res, secret);
  }

  const onRequest = (req, res) => handle(req, res).catch(err => {
    if (!(err instanceof HttpError)) console.error(err);
    if (!res.headersSent) json(res, err.status || 500, err instanceof HttpError ? { error: err.message, code: err.code } : { error: 'Internal error', code: 'INTERNAL' });
  });
  const server = http.createServer(onRequest);
  // In file mode one listening server hands each request to the app built from the latest good settings.
  server.onRequest = onRequest;
  // Call after listen: mints the SCM token and loads every workspace, so the first person to sign in
  // does not wait on cold management calls. Never throws; a failure is logged and the first request retries.
  // When warm() settles, the phase leaves warming whatever the result, so a network blip does not hold it.
  server.warm = async () => {
    warming = true;
    // Show key needs its store; say at once in the log (and in /healthz) when it cannot be used.
    const checking = reveals?.check().then(() => { revealsOk = true; }, err => {
      revealsOk = false;
      console.error(`Show key is off until this is fixed: ${err.message}`);
    });
    try {
      await gw.warmToken();
      await Promise.allSettled([...(await gw.allWorkspaces()).map(w => gw.wsDetail(w.id)), ...(cfg.devEmail ? [] : [discovery()])]);
    } catch (err) { console.error(`Warm-up skipped: ${err.message}`); }
    await checking;
    warming = false;
    console.error(`portal phase=${portalPhase()}`);
  };
  return server;
}
