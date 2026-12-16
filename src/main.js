// One binary, two apps:
//   ai-user-portal [serve]   the user portal, configured by environment variables (Docker CMD, systemd)
//   ai-user-portal admin     the admin console on this machine: setup and deployment files
//   ai-user-portal up | down setup without a browser, and taking back what it made (headless.js)
//   ai-user-portal preflight which hosted install file this kubeconfig identity may apply (preflight.js)
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { createApp } from './portal/server.js';
import { createAdminConsole, DOCS_BASE, writeLaunchPage } from './console/admin.js';
import { up, down, parseHeadlessArgs, Usage } from './console/headless.js';
import { defaultConfigPath, moveOldConfig, installPortalAddress } from './console/config.js';
import { createConfigRuntime } from './portal/portal-runtime.js';
import { CONFIG_KEYS } from './shared/portal-config.js';
import { openKubeState, STATE_SECRET } from './console/console-state.js';
import { createUpdateCheck, updateCheckSetting } from './console/update-check.js';
import { inClusterKube, portalSink, PORTAL_SECRET } from './cluster/kube.js';
import { clusterClient, isName, loadKubeconfig } from './cluster/kubeconfig.js';
import { preflight, report } from './cluster/preflight.js';

const HELP = `AI User Portal ${pkg.version}

Usage:
  ai-user-portal admin [--port N] [--no-open] [--config PATH] [--base-path PATH] [--public-origin URL] [--hosted]
      Start the admin console on this machine, to set up and deploy the user portal.
        --port N        Port to use. Default: the first free port from 4100.
        --no-open       Do not open the browser. AIUP_NO_OPEN=1 does the same.
        --config PATH   Where to save the setup. Default: $AIUP_CONFIG, else
                        ~/.ai-user-portal/config.json
        --base-path PATH
                        Serve the console under PATH, such as /portal/admin, for a
                        proxy that forwards that path to it. Default: the root.
        --public-origin URL
                        Run behind a proxy that signs people in, such as a website that
                        hosts the console at URL. Needs AIUP_PROXY_SECRET (32 characters
                        or more), which the proxy sends in X-AIUP-Proxy-Secret, with
                        X-AIUP-Role editor or viewer. Viewers change nothing and see no
                        secrets. No link is printed.
        --hosted        Run in Kubernetes, behind that proxy: keep the setup in the Secret
                        aiup-console-state (AIUP_STATE_SECRET to rename it), sealed with
                        AIUP_STATE_KEY (32 bytes or more in base64), instead of a file. Needs
                        --public-origin. Listens on every address, for the proxy in another pod.
                        Publish writes the user portal's settings to the Secret aiup-portal-config
                        (AIUP_PORTAL_SECRET) and checks the portal at http://aiup-portal
                        (AIUP_PORTAL_SERVICE_URL), its address inside the cluster.
                        AIUP_PORTAL_PUBLIC_URL, when set, is where people open the user portal,
                        such as https://tools.example.com/portal: setup uses it and does not ask.
                        Once a day the console asks GitHub for the latest release and says when a
                        newer one is out. It never upgrades itself. AIUP_UPDATE_CHECK=off stops
                        the check.

  ai-user-portal up --creds FILE --gateway URL [--yes] [options]
      Set up without a browser: the admin console's steps, from this terminal.
        --creds FILE        A Strata Cloud Manager service account, as "Client ID: ..." and
                            "Client Secret: ..." lines. With a Superuser, setup can change the
                            tenant, and makes the user portal its own View Only account.
        --gateway URL       Your AI Gateway's address.
        --yes               Make the changes to directory sync, which reach the whole
                            organisation. Without it, setup stops before them and lists them.
        --directory NAME    The directory to sync people from, when there are several.
        --groups A,B        The groups to map, each to the workspace with its name (made if
                            missing). Default: the groups that have one.
        --portal-url URL    Where people open the user portal. With --sso-issuer and
        --sso-issuer URL    --sso-creds, people sign in with your identity provider.
        --sso-creds FILE    Its client ID and secret, in the same format as --creds.
        --target T          The files to write: docker (default), kubernetes or linux.
        --out DIR           Where to write them. Default: the setup's folder.
        --wait MINUTES      How long to wait for a step in Strata Cloud Manager. Default: 30.
        --config PATH       As for admin.
      Exits 0 when set up, 3 when it waits on you (it says what to do), 1 on an error.
      Run it again any time: it picks up where it stopped.

  ai-user-portal down [--yes] [--config PATH]
      Take back what setup made: the demo tenant, JWT keys and the user portal's account.
      Directory sync to your own directory stays. Without --yes, it lists what it would do.

  ai-user-portal preflight [--namespace NS] [--context NAME]
      Before installing in your cluster: which of the two hosted install files your kubeconfig's
      identity may apply, and the verb and kind of each permission it is missing. It only asks
      Kubernetes (as kubectl auth can-i does), changes nothing and prints no value.
        --namespace NS      Where you will install. Default: ai-user-portal.
        --context NAME      The kubeconfig context. Default: the current one.
      Exits 0 when it may apply both files, 3 for ai-user-portal-hosted.yaml only (hand
      ai-user-portal-rbac.yaml to whoever owns RBAC), 1 when it may not apply that file either,
      2 when the check cannot run.

  ai-user-portal [serve] [--config-file PATH] [--allow-localhost-http]
      Start the user portal. It reads the environment variables the admin console generates.
        --config-file PATH  Read the settings from this file instead (also $AIUP_CONFIG_FILE): the
                            Secret the admin console publishes, mounted as a volume. The portal
                            checks the file every few seconds and uses a changed one once it passes
                            its checks; one that fails leaves the last good settings in use.
        --allow-localhost-http
                            For trying it on this computer: let the file's addresses be http://localhost.

  ai-user-portal --version

Docs: ${DOCS_BASE}install.html
`;

const die = (msg, code = 1) => { console.error(msg); process.exit(code); };
const tilde = p => (p.startsWith(os.homedir() + '/') ? `~${p.slice(os.homedir().length)}` : p);
// How to start this console again: the compiled binary's own path, or bun from a source checkout.
const SELF = /\$bunfs|~BUN/.test(import.meta.url) ? process.execPath : 'bun src/main.js';

function parseAdminArgs(args) {
  const o = { open: process.env.AIUP_NO_OPEN !== '1' };
  for (let i = 0; i < args.length; i++) {
    const a = args[i], [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a];
    const value = () => inline ?? args[++i] ?? die(`${flag} needs a value.\n\n${HELP}`, 2);
    if (flag === '--port') {
      o.port = Number(value());
      if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) die('--port must be a number from 1 to 65535.', 2);
    } else if (flag === '--no-open') o.open = false;
    else if (flag === '--config') o.config = value();
    else if (flag === '--base-path') o.basePath = value();
    else if (flag === '--public-origin') o.publicOrigin = value();
    else if (flag === '--hosted') o.hosted = true;
    else die(`Unknown option: ${a}\n\n${HELP}`, 2);
  }
  return o;
}

const listen = (server, port, host) => new Promise(resolve => {
  server.once('error', err => resolve(err));
  server.listen(port, host, () => resolve(null));
});

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
  if (!cmd) return false;
  try { Bun.spawn([cmd, url], { stdio: ['ignore', 'ignore', 'ignore'] }).exited.catch(() => {}); return true; } catch { return false; }
}

function onStop(stop) {
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
    if (stopping) process.exit(1);
    stopping = true;
    stop();
    process.exit(0);
  });
}

// The setup file: --config, else $AIUP_CONFIG, else ~/.ai-user-portal (moved there from where older versions kept it).
function setupPath(config) {
  if (!config && !process.env.AIUP_CONFIG) {
    try {
      const moved = moveOldConfig();
      if (moved) console.log(`Moved your setup from ${tilde(path.dirname(moved.from))} to ${tilde(path.dirname(moved.to))}.`);
    } catch (err) { die(`Could not move your setup to ~/.ai-user-portal: ${err.message}`); }
  }
  return config || defaultConfigPath();
}
const adminCommand = config => `${SELF} admin${config ? ` --config ${/^[\w./~-]+$/.test(config) ? config : `'${config.replace(/'/g, `'\\''`)}'`}` : ''}`;

async function admin(args) {
  const o = parseAdminArgs(args);
  if (o.hosted && o.config) die('Hosted mode keeps the setup in a Kubernetes Secret, so it takes no --config.', 2);
  const configPath = o.hosted ? null : setupPath(o.config);
  const token = crypto.randomBytes(32).toString('base64url');
  const startCommand = adminCommand(o.config);
  // Behind a proxy: the secret comes from the environment, never the command line, which others on the host can read.
  const proxySecret = process.env.AIUP_PROXY_SECRET || '';
  if (!o.publicOrigin !== !proxySecret) die('Running behind a proxy needs both --public-origin and AIUP_PROXY_SECRET.', 2);
  const proxy = o.publicOrigin ? { secret: proxySecret, origin: o.publicOrigin } : null;
  delete process.env.AIUP_PROXY_SECRET;
  // Where people open the user portal, when the install says so. A value the portal would refuse stops the console here.
  let portalUrl;
  try { portalUrl = installPortalAddress(process.env.AIUP_PORTAL_PUBLIC_URL, { proxy: !!proxy }); } catch (err) { die(err.message, 2); }
  // Hosted: the setup lives in a sealed Secret. It holds the console's strongest credentials, so the console runs only
  // behind a proxy that signs people in, and a missing Secret, key or permission stops it here, never falling back to a file.
  let store = null, portal = null, updates = null;
  if (o.hosted) {
    // Says when a newer release is out, and nothing more: the operator's pipeline upgrades the install.
    try { updates = createUpdateCheck({ enabled: updateCheckSetting(process.env.AIUP_UPDATE_CHECK) }); } catch (err) { die(err.message, 2); }
    if (!proxy) die('Hosted mode needs proxy mode: --public-origin and AIUP_PROXY_SECRET. The console holds powerful credentials and must not answer anyone the proxy has not signed in.', 2);
    const key = process.env.AIUP_STATE_KEY;
    delete process.env.AIUP_STATE_KEY;
    if (!key) die('Hosted mode needs AIUP_STATE_KEY, the key the setup is sealed with: 32 bytes or more in base64 (openssl rand -base64 32).', 2);
    const serviceUrl = (process.env.AIUP_PORTAL_SERVICE_URL || 'http://aiup-portal').replace(/\/+$/, '');
    let su; try { su = new URL(serviceUrl); } catch { su = null; }
    if (!su || !['http:', 'https:'].includes(su.protocol) || su.username || su.password || su.pathname !== '/' || su.search) die('AIUP_PORTAL_SERVICE_URL must be the portal Service\'s address alone, such as http://aiup-portal.', 2);
    try {
      const kube = inClusterKube(process.env);
      store = await openKubeState({ kube, name: process.env.AIUP_STATE_SECRET || STATE_SECRET, key });
      portal = portalSink({ kube, name: process.env.AIUP_PORTAL_SECRET || PORTAL_SECRET, serviceUrl: su.origin });
      await portal.check();
    } catch (err) { die(`The admin console cannot start in hosted mode: ${err.message}`); }
  }
  let server, port;
  for (const p of o.port ? [o.port] : Array.from({ length: 100 }, (_, i) => 4100 + i)) {
    try { server = createAdminConsole({ configPath, store, portal, updates, port: p, token, basePath: o.basePath, proxy, portalUrl, docsBase: DOCS_BASE, startCommand }); } catch (err) { die(err.message); }
    // Hosted, the proxy runs in another pod, so the console listens on every address; the proxy secret is the gate.
    const err = await listen(server, p, o.hosted ? undefined : '127.0.0.1');
    if (!err) { port = p; break; }
    if (err.code !== 'EADDRINUSE' || o.port) die(err.code === 'EADDRINUSE' ? `Port ${p} is in use. Choose another with --port.` : `Could not start the admin console: ${err.message}`);
  }
  if (!port) die('Ports 4100 to 4199 are all in use. Choose a free port with --port.');
  // The console holds the Keycloak admin password now; nothing it starts later inherits it.
  delete process.env.AIUP_DEMO_KEYCLOAK_ADMIN_PASSWORD;
  // A Keycloak at a URL (AIUP_DEMO_KEYCLOAK_URL) may have started again without its demo realm.
  server.demoHeal();
  if (proxy) {
    console.log(`AI User Portal ${pkg.version}: admin console on ${o.hosted ? '' : '127.0.0.1'}:${port}${(o.basePath || '').replace(/\/+$/, '')}/ behind the proxy at ${proxy.origin}`);
    updates?.start();
    onStop(() => { updates?.stop(); server.stopLocal(); server.close(); });
    return;
  }
  const link = code => `http://127.0.0.1:${port}${(o.basePath || '').replace(/\/+$/, '')}/?k=${code}`;
  // The link works once, so a copy left in browser history is useless after use. It never goes on a command line.
  // With a terminal to read from, Enter prints a fresh one (for another browser, or after a cleared session).
  const interactive = !!process.stdin.isTTY;
  console.log(`AI User Portal ${pkg.version}\n\n  ${link(token)}\n\n${interactive ? 'Press Enter for a new link, Ctrl+C to stop.' : 'Press Ctrl+C to stop.'}`);
  if (interactive) {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', () => console.log(`  ${link(server.newLaunchCode())}\n`));
    // A terminal Bun cannot watch (macOS kqueue rejects /dev/tty with EINVAL) must not stop the console;
    // it only loses the Enter shortcut.
    process.stdin.on('error', () => {
      process.stdin.removeAllListeners('data');
      console.log('Enter cannot print a new link in this terminal. Restart the console for a new link.');
    });
  }
  // The opener's command line is visible to other users on this computer, so it gets a page only this user can
  // read, which sends the browser on to the link, never the link itself.
  const launch = o.open ? writeLaunchPage(path.dirname(path.resolve(configPath)), link(token)) : null;
  if (launch && !openBrowser(launch.file)) launch.remove();
  onStop(() => { console.log(''); launch?.remove(); server.stopLocal(); server.close(); });
}

async function headless(cmd, args) {
  let o;
  try { o = parseHeadlessArgs(cmd, args); } catch (err) { if (err instanceof Usage) die(`${err.message}\n\n${HELP}`, 2); throw err; }
  const configPath = setupPath(o.config);
  console.log(`AI User Portal ${pkg.version}\n`);
  try {
    process.exit(await (cmd === 'up' ? up : down)({ ...o, configPath }, { startCommand: adminCommand(o.config) }));
  } catch (err) {
    if (err instanceof Usage) die(`${err.message}\n\n${HELP}`, 2);
    die(`Setup stopped: ${err.message}`);
  }
}

async function preflightCommand(args) {
  const o = { namespace: 'ai-user-portal', context: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i], [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a];
    const value = () => inline ?? args[++i] ?? die(`${flag} needs a value.\n\n${HELP}`, 2);
    if (flag === '--namespace' || flag === '-n') o.namespace = value();
    else if (flag === '--context') o.context = value();
    else die(`Unknown option: ${a}\n\n${HELP}`, 2);
  }
  if (!isName(o.namespace)) die('--namespace must be lowercase letters, digits and dashes.', 2);
  try {
    const kc = loadKubeconfig();
    if (kc && !o.context && !kc.current) throw new Error('Your kubeconfig has no current context. Name one with --context.');
    const client = clusterClient(kc, o.context || kc?.current);
    const result = await preflight({ can: client.can, namespace: o.namespace });
    console.log(report(result, { namespace: o.namespace, who: client }));
    process.exit(result.code);
  } catch (err) { die(`Preflight could not run: ${err.message}`, 2); }
}

function parseServeArgs(args) {
  const o = { configFile: process.env.AIUP_CONFIG_FILE || '', allowHttp: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i], [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a];
    if (flag === '--config-file') o.configFile = inline ?? args[++i] ?? die(`--config-file needs a value.\n\n${HELP}`, 2);
    else if (flag === '--allow-localhost-http') o.allowHttp = true;
    else die(`Unknown option: ${a}\n\n${HELP}`, 2);
  }
  return o;
}

// File mode: the settings come from the file alone. Its folder must exist (a mounted volume), so a wrong path is an
// error at once, not a portal that waits forever.
function fileServer(o) {
  const dir = path.dirname(path.resolve(o.configFile));
  try { if (!fs.statSync(dir).isDirectory()) throw new Error(); } catch { die(`The user portal cannot start: the folder of --config-file (${dir}) does not exist. Mount the settings Secret there as a volume.`); }
  const ignored = CONFIG_KEYS.filter(k => process.env[k]);
  if (ignored.length) console.error(`Settings come from ${o.configFile}; ignoring ${ignored.join(', ')} in the environment.`);
  return createConfigRuntime({ file: o.configFile, allowHttp: o.allowHttp });
}

async function serve(args) {
  const o = parseServeArgs(args);
  let server;
  try { server = o.configFile ? fileServer(o) : createApp(process.env); } catch (err) { die(`The user portal cannot start: ${err.message}`); }
  const port = Number(process.env.PORT) || 3000;
  // Dev sign-in lets anyone in as DEV_LOGIN_EMAIL, so it listens on this machine only.
  const host = process.env.DEV_LOGIN_EMAIL && !o.configFile ? '127.0.0.1' : undefined;
  const err = await listen(server, port, host);
  if (err) die(`The user portal cannot listen on port ${port}: ${err.message}`);
  console.log(`AI User Portal ${pkg.version} listening on ${host || ''}:${port}`);
  server.warm();
  drain(server);
}

// The user portal drains on the first SIGINT or SIGTERM: it takes no new connections, closes idle ones and exits
// when the rest finish, or after 10 s. A second signal exits at once. (Kubernetes waits 5 s in preStop first, so
// no request lands on a pod that is going away.)
function drain(server) {
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log('Stopping: finishing open requests, for up to 10 seconds.');
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
    setTimeout(() => { server.closeAllConnections?.(); process.exit(0); }, 10_000).unref();
  });
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === '--version' || cmd === '-v' || cmd === 'version') console.log(pkg.version);
else if (cmd === 'help' || cmd === '--help' || cmd === '-h') console.log(HELP);
else if (cmd === 'admin') await admin(rest);
else if (cmd === 'up' || cmd === 'down') await headless(cmd, rest);
else if (cmd === 'preflight') await preflightCommand(rest);
else if (cmd === undefined) await serve([]);
else if (cmd === 'serve') await serve(rest);
else die(`Unknown command: ${cmd}\n\n${HELP}`, 2);
