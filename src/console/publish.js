// Publish: the admin console writes the user portal's settings into its Secret, waits until the portal says it runs
// them, and checks it. The console's one way to affect the portal is that Secret (kube.js portalSink); the portal
// reads it with --config-file (portal-runtime.js).
//
//   1. Build the settings from the setup and check them with the portal's own schema (portal-config.js).
//   2. Read the Secret. An issuer different from the live one takes over sign-in, so it needs the editor to confirm it.
//   3. Write { revision, settings } with the resourceVersion just read: a publish from another console in between
//      fails with a conflict instead of being overwritten. The revision only goes up.
//   4. Wait until the portal's /healthz reports the new revision, several times in a row (the Service spreads
//      requests over the replicas), or says it rejected it.
//   5. Run the deploy checks against the portal's in-cluster address. All pass: this is the new last good revision.
//      Any fails: the editor can roll back to the last good revision, which is published again as a new revision.
//
// No value ever leaves here except into the Secret: answers, the audit log and the console's log carry revision labels
// and setting names only.
import { ConfigFileError, parseConfigFile, revisionOf, SECRET_KEYS } from '../shared/portal-config.js';
import { portalSettings as portalSettingsOf } from './config.js';

// sink: kube.js portalSink. cfg(): the setup. save(next): saves the setup (with structuredClone'd input). audit(event,
// fields). checks(serviceBase, publicUrl, health) -> [{ name, ok, detail }]. allowHttp: http://localhost addresses (dev,
// tests). pollMs / waitMs / agree: how often and how long to ask /healthz, and how many answers in a row must agree.
export function createPublisher({ sink, cfg, save, audit, checks, who = () => null, log = console.error, allowHttp = false, pollMs = 1000, waitMs = 150_000, agree = 3 }) {
  // sink may be a function: Deploy to Kubernetes picks the cluster per request.
  const S = () => (typeof sink === 'function' ? sink() : sink) || (() => { throw Object.assign(new Error('Deploy first: nothing has been published to a cluster yet.'), { status: 400 }); })();
  let run = null;   // the publish or rollback in progress, or the last one: { kind, step, label, ok, error, checks, at }

  // A refusal about the portal's address or sign-in names the setup step that sets it, and carries a code the page
  // links to that step with.
  const settingsOf = c => {
    const doc = { revision: 1, settings: c };
    try { return parseConfigFile(JSON.stringify(doc), { allowHttp }).settings; } catch (err) {
      if (!(err instanceof ConfigFileError)) throw err;
      const code = err.key === 'PUBLIC_URL' ? 'PORTAL_ADDRESS' : /^OIDC_/.test(err.key || '') ? 'SIGN_IN' : null;
      const where = code === 'PORTAL_ADDRESS' ? ' Set the user portal address in Setup, on the Sign-in step.' : code === 'SIGN_IN' ? ' Set up sign-in in Setup, on the Sign-in step.' : '';
      throw Object.assign(new Error(`The portal would refuse these settings: ${err.message}${where}`), { status: 400, ...(code && { code }) });
    }
  };
  const nextRevision = live => Math.max(live?.revision || 0, cfg().publish?.live?.revision || 0, cfg().publish?.lastGood?.revision || 0) + 1;
  // What changes, by name: added, removed or changed. Never a value.
  const diff = (from = {}, to = {}) => [...new Set([...Object.keys(from), ...Object.keys(to)])].sort()
    .filter(k => from[k] !== to[k]).map(k => ({ name: k, change: !(k in from) ? 'added' : !(k in to) ? 'removed' : 'changed', secret: SECRET_KEYS.includes(k) }));

  const healthz = async () => {
    try {
      const r = await fetch(`${S().serviceUrl}/healthz`, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      return await r.json().catch(() => null);
    } catch { return null; }
  };
  // Resolves with the last /healthz answer once `agree` answers in a row report label; throws when the portal rejects
  // it or the time runs out.
  async function waitFor(label) {
    const until = Date.now() + waitMs;
    let inRow = 0, last = null;
    while (Date.now() < until) {
      last = await healthz();
      if (last?.phase === 'config_rejected' && last.rejectedRevision === label) {
        throw new Error(`The portal refused revision ${label}${last.configRevision ? ` and keeps running ${last.configRevision}` : ''}. Its log says why.`);
      }
      inRow = last?.configRevision === label && last.phase !== 'warming' ? inRow + 1 : 0;
      if (inRow >= agree) return last;
      await new Promise(r => setTimeout(r, pollMs));
    }
    throw new Error(last?.configRevision
      ? `The portal still runs ${last.configRevision}, not ${label}, after ${Math.round(waitMs / 1000)} seconds. Kubernetes can take a minute or two to update a mounted Secret. Check that the portal mounts ${S().name} as a volume, not a subPath.`
      : `The portal did not answer at ${S().serviceUrl}/healthz within ${Math.round(waitMs / 1000)} seconds. Check that its pods are running.`);
  }

  // Writes doc and records it as live. Throws a 409 when the Secret changed since it was read.
  async function write(prev, doc, label, fields) {
    try { await S().write(prev, doc); } catch (err) {
      if (err.status === 409) throw Object.assign(new Error('Someone else published at the same time. Reload the page to see what is live, then publish again.'), { status: 409 });
      throw err;
    }
    const by = who();
    const next = structuredClone(cfg());
    next.publish = { ...next.publish, live: { revision: doc.revision, label, at: new Date().toISOString(), by } };
    save(next);
    audit('portal.publish', { revision: label, ...fields });
    log(`Published revision ${label} to ${S().label}${by ? ` for ${by}` : ''}.`);
  }

  // Runs the steps after the write, in the background; run tells the page how far it got.
  async function follow(label, doc, kind) {
    try {
      run.step = 'waiting';
      const health = await waitFor(label);
      run.step = 'checking';
      const results = await checks(health, kind);
      const ok = results.every(c => c.ok);
      Object.assign(run, { step: 'done', ok, checks: results });
      if (ok && kind === 'publish') {
        const next = structuredClone(cfg());
        next.publish = { ...next.publish, lastGood: { revision: doc.revision, label, at: new Date().toISOString(), settings: doc.settings } };
        save(next);
      }
      audit('portal.publish.result', { revision: label, kind, outcome: ok ? 'ok' : 'checks_failed', failed: results.filter(c => !c.ok).map(c => c.name) });
    } catch (err) {
      Object.assign(run, { step: 'done', ok: false, error: err.message });
      audit('portal.publish.result', { revision: label, kind, outcome: 'not_running', reason: err.message.slice(0, 200) });
    }
  }

  // Claims the one run slot before any await, so two requests at once cannot both start. undo() gives it back when
  // the run stops before its write.
  const claim = kind => {
    if (run && run.step !== 'done') throw Object.assign(new Error('A publish is already running. Wait for it to finish.'), { status: 409 });
    const before = run, mine = { kind, step: 'writing', label: null, ok: null, error: null, checks: null, at: new Date().toISOString() };
    run = mine;
    return { mine, undo: () => { if (run === mine) run = before; } };
  };
  const view = () => {
    const p = cfg().publish || {};
    const live = p.live && { revision: p.live.revision, label: p.live.label, at: p.live.at, by: p.live.by || null };
    const lastGood = p.lastGood && { revision: p.lastGood.revision, label: p.lastGood.label, at: p.lastGood.at };
    // refused: why the portal would refuse the setup as it stands, so the page says so before anyone publishes.
    // pending: the setup has changed since the live revision, whose label carries a hash of its settings.
    let settings = null, refused = null;
    try { settings = settingsOf(portalSettingsOf(cfg())); } catch (err) { refused = { error: err.message, code: err.code || null }; }
    const pending = p.live ? !settings || revisionOf(p.live.revision, settings) !== p.live.label : null;
    return { live, lastGood, pending, refused, run: run && { ...run },
      canRollback: !!(lastGood && live && lastGood.label !== live.label && (!run || run.step === 'done')) };
  };

  return {
    view,
    // What a publish would change, by name, and whether the issuer changes. Reads the Secret.
    async preview() {
      const settings = settingsOf(portalSettingsOf(cfg()));
      const { doc } = await S().read();
      const liveIssuer = doc?.settings?.OIDC_ISSUER || null;
      return { changes: diff(doc?.settings, settings), issuer: liveIssuer && liveIssuer !== settings.OIDC_ISSUER ? { from: liveIssuer, to: settings.OIDC_ISSUER } : null };
    },
    // confirmIssuer: the new issuer, when it differs from the live one. Returns at once; run follows the rest.
    async publish({ confirmIssuer } = {}) {
      const { mine, undo } = claim('publish');
      try {
        const settings = settingsOf(portalSettingsOf(cfg()));
        const prev = await S().read();
        const liveIssuer = prev.doc?.settings?.OIDC_ISSUER;
        const issuerChange = !!(liveIssuer && liveIssuer !== settings.OIDC_ISSUER);
        if (issuerChange && confirmIssuer !== settings.OIDC_ISSUER) {
          throw Object.assign(new Error('This changes who signs people in to the portal. Confirm the new sign-in provider to publish.'), { status: 409, code: 'CONFIRM_ISSUER', confirm: { from: liveIssuer, to: settings.OIDC_ISSUER } });
        }
        const doc = { revision: nextRevision(prev.doc), settings };
        const { label } = parseConfigFile(JSON.stringify(doc), { allowHttp });
        mine.label = label;
        await write(prev, doc, label, { from: prev.doc ? safeLabel(prev.doc) : null, changed: diff(prev.doc?.settings, settings).map(c => c.name), ...(issuerChange && { issuerChanged: true }) });
        follow(label, doc, 'publish');
        return view();
      } catch (err) { undo(); throw err; }
    },
    // Publishes the last good settings again, as a new revision, and checks the portal is up on them.
    async rollback() {
      const good = cfg().publish?.lastGood;
      if (!good) throw Object.assign(new Error('There is no earlier revision whose checks passed.'), { status: 400 });
      const { mine, undo } = claim('rollback');
      try {
        const prev = await S().read();
        const doc = { revision: nextRevision(prev.doc), settings: good.settings };
        const { label } = parseConfigFile(JSON.stringify(doc), { allowHttp });
        mine.label = label;
        await write(prev, doc, label, { kind: 'rollback', to: good.label, from: prev.doc ? safeLabel(prev.doc) : null });
        follow(label, doc, 'rollback');
        return view();
      } catch (err) { undo(); throw err; }
    },
    // For tests: resolves once the run in progress is done.
    async settled() { while (run && run.step !== 'done') await new Promise(r => setTimeout(r, 10)); return view(); },
  };
}

// The live label from a doc read back, or null when it does not parse.
const safeLabel = doc => { try { return parseConfigFile(JSON.stringify(doc), { allowHttp: true }).label; } catch { return null; } };
