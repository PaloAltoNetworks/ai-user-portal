// The hosted admin console's setup, kept in the Kubernetes Secret aiup-console-state instead of config.json on a
// disk the pod does not have. The setup holds the console's strongest credentials (the setup account, the key
// admin, the demo provider's admin), so it is sealed with AIUP_STATE_KEY, which only the console's environment
// holds: someone who can read the Secret alone gets nothing.
//
// The console keeps the setup in memory and calls save() as it always has. Each save is written in order, with the
// resourceVersion the console last read, and a request waits for its writes (flush) before it answers. If someone
// else wrote first (another console, or kubectl), the write fails with a conflict, the console goes back to what
// the Secret now holds, and the request says so. Nothing is silently overwritten, and nothing unsaved is shown as saved.
//
// seal.js does not fit here: it seals a key's value to the user portal's delivery key (X25519), bound to a person
// and a key. This is one symmetric key for one blob: HKDF-SHA256 from AIUP_STATE_KEY, then AES-256-GCM, with the
// Secret's namespace and name bound in, so the sealed setup does not open if copied into another Secret.
//
// Upgrades and rollbacks. Every save stamps the setup with its format, { version, readableFrom }: the format this
// console writes, and the oldest format a console must read to open it. A console opening a setup whose readableFrom
// is newer than it understands refuses to start and writes nothing, so a rollback never damages a newer setup. One in
// an older format is moved forward at startup (MIGRATIONS), and the sealed value it had is kept beside it in the same
// Secret, under state.prev, because the console may not create Secrets. Copying state.prev back over state restores it.
// A setup saved before formats existed is format 1. Opening never touches the portal's Secret: publishing stays a
// person's action.
import crypto from 'node:crypto';
import { emptyConfig, normalizeConfig } from './config.js';
import { KubeError, b64, unb64 } from '../cluster/kube.js';

export const STATE_SECRET = 'aiup-console-state';
const DATA_KEY = 'state';
export const PREV_KEY = 'state.prev';
const FORMAT_KEY = 'stateFormat';
const PREFIX = 'aiups1.';
const MAX_BYTES = 700_000;   // a Secret holds at most 1 MiB, and base64 adds a third
const SECRET_MAX = 1024 * 1024;
const INFO = Buffer.from('ai-user-portal console state v1');

// The format this release writes, and the oldest format a console must understand to read what it writes. Raise
// STATE_FORMAT with a migration; raise READABLE_FROM only when an older console could no longer read the result, which
// makes the release's upgrade note one-way (deploy/upgrade.json).
export const STATE_FORMAT = 1;
export const READABLE_FROM = 1;
// MIGRATIONS[n](setup) returns the format n-1 setup in format n. Each must give the same result when run again on a
// setup an older console saved after it (that console keeps the keys it does not know, and stamps its own format).
export const MIGRATIONS = Object.freeze({});

// AIUP_STATE_KEY: 32 bytes or more of randomness, in base64 or base64url (openssl rand -base64 32).
export function stateKey(raw) {
  const s = String(raw || '').trim();
  const bytes = /^[A-Za-z0-9+/_-]+={0,2}$/.test(s) ? Buffer.from(s, 'base64') : Buffer.alloc(0);
  if (bytes.length < 32) throw new KubeError('AIUP_STATE_KEY must be 32 bytes or more in base64. Make one with: openssl rand -base64 32');
  return Buffer.from(crypto.hkdfSync('sha256', bytes, Buffer.alloc(0), INFO, 32));
}

export function sealState(text, key, where) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(`${PREFIX}${where}`));
  return PREFIX + Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64url');
}

// The text, or throws when the sealed text was changed, sealed with another key, or sealed for another Secret.
export function openState(sealed, key, where) {
  if (typeof sealed !== 'string' || !sealed.startsWith(PREFIX)) throw new Error('not a sealed setup');
  const b = Buffer.from(sealed.slice(PREFIX.length), 'base64url');
  if (b.length < 12 + 16 + 1) throw new Error('too short');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAAD(Buffer.from(`${PREFIX}${where}`));
  d.setAuthTag(b.subarray(-16));
  return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8');
}

// The stored text as { setup, format }, the format stamp taken out of the setup.
function parseStored(text) {
  const doc = JSON.parse(text);
  const stamp = doc?.[FORMAT_KEY];
  if (doc && typeof doc === 'object') delete doc[FORMAT_KEY];
  const version = Number.isSafeInteger(stamp?.version) && stamp.version > 0 ? stamp.version : 1;
  const readableFrom = Number.isSafeInteger(stamp?.readableFrom) && stamp.readableFrom > 0 ? Math.min(stamp.readableFrom, version) : 1;
  return { setup: doc, format: { version, readableFrom } };
}

// kube: kube.js client. Reads the Secret, opens it, and checks with server-side dry runs that the console may also
// update and patch it, so a missing permission stops the console at startup instead of at the first save. Then moves an
// older setup to this release's format. format, readableFrom, migrations: for tests.
export async function openKubeState({ kube, name = STATE_SECRET, key, log = console.error, format = STATE_FORMAT, readableFrom = READABLE_FROM, migrations = MIGRATIONS }) {
  const k = stateKey(key);
  const where = `${kube.namespace}/${name}`;
  const label = `the Kubernetes Secret ${name} (namespace ${kube.namespace}), sealed`;
  const stamp = setup => JSON.stringify({ ...setup, [FORMAT_KEY]: { version: format, readableFrom } });
  // { setup, format } as stored; an empty Secret is a new, empty setup in this release's format.
  const open = s => {
    const t = s.data?.[DATA_KEY];
    if (!t) return { setup: emptyConfig(), format: { version: format, readableFrom } };
    let text;
    try { text = openState(unb64(t), k, where); } catch {
      throw new KubeError(`Secret ${name} holds a setup that does not open with this AIUP_STATE_KEY. It was sealed with another key, or for another Secret, or changed. Put back the key it was sealed with; or, to start setup again, empty the Secret's ${DATA_KEY} entry.`);
    }
    const stored = parseStored(text);
    if (stored.format.readableFrom > format) {
      throw new KubeError(`Secret ${name} holds a setup saved by a newer release, in format ${stored.format.version}, which this release (format ${format}) cannot read. Nothing was changed. Run the newer release again; or, to go back to the setup as it was before that release, copy the Secret's ${PREV_KEY} entry over its ${DATA_KEY} entry.`);
    }
    return stored;
  };
  const read = s => normalizeConfig(open(s).setup);
  let secret = await kube.get(name);
  const stored = open(secret);
  await kube.update(secret, { dryRun: true });
  await kube.patch(name, secret.metadata.resourceVersion, {}, { dryRun: true });

  // An older format moves forward now, in one write that keeps the value it replaces.
  let setup = stored.setup;
  if (stored.format.version < format && secret.data?.[DATA_KEY]) {
    try {
      for (let v = stored.format.version + 1; v <= format; v++) if (migrations[v]) setup = migrations[v](structuredClone(setup));
    } catch (err) {
      throw new KubeError(`The setup in Secret ${name} could not be moved from format ${stored.format.version} to ${format}: ${err.message}. Nothing was changed.`);
    }
    const sealed = sealState(stamp(setup), k, where);
    // Kubernetes refuses a Secret whose values add up to more than 1 MiB.
    if (sealed.length + unb64(secret.data[DATA_KEY]).length > SECRET_MAX - 4096) throw new KubeError(`The setup in Secret ${name} is too large to keep its previous format beside it, so it was not moved to format ${format}. Nothing was changed.`, 413);
    secret = await kube.update({ ...secret, data: { ...secret.data, [DATA_KEY]: b64(sealed), [PREV_KEY]: secret.data[DATA_KEY] } });
    log(`Moved the setup in Secret ${name} from format ${stored.format.version} to ${format}. The previous one is kept in its ${PREV_KEY} entry.`);
  }
  let persisted = normalizeConfig(setup);

  let current = persisted;
  let epoch = 0;              // moves on after a failed write, so saves made from the old state are dropped
  let chain = Promise.resolve();
  let failure = null;         // the first failed write since the last flush
  const store = {
    kind: 'kubernetes',
    label,
    onRevert: null,           // the console sets this: called with the setup the Secret holds after a failed write
    load: () => current,
    save(next) {
      current = next;
      const text = stamp(next), at = epoch;
      chain = chain.then(() => (at === epoch ? write(text) : null));
    },
    // Waits for every write so far. Rejects with the first that failed (a KubeError; status 409 for a conflict).
    async flush() {
      await chain;
      if (failure) { const f = failure; failure = null; throw f; }
    },
  };
  async function write(text) {
    try {
      if (text.length > MAX_BYTES) throw new KubeError('The setup is too large for one Kubernetes Secret.', 413);
      const sealed = b64(sealState(text, k, where));
      secret = await kube.update({ ...secret, data: { ...secret.data, [DATA_KEY]: sealed } });
      persisted = normalizeConfig(parseStored(text).setup);
    } catch (err) {
      epoch++;
      if (err.status === 409) {
        try { secret = await kube.get(name); persisted = read(secret); } catch (again) { log(`Could not read Secret ${name} again after a conflict: ${again.message}`); }
        failure ||= new KubeError('Someone else changed the setup at the same time, so this change was not saved. The page now shows their change. Make yours again.', 409);
      } else failure ||= err;
      log(`The setup was not saved to Secret ${name}: ${err.message}`);
      current = persisted;
      store.onRevert?.(persisted);
    }
  }
  return store;
}
