// Tells the hosted console's people that a newer release is out. It only informs: nothing here, or anywhere in the
// console, upgrades the install. The console's Role cannot change a Deployment or an image, and upgrades go through
// the operator's own pipeline, which checks what the console cannot (docs/deploy.html#upgrade).
//
// At startup and then once a day it reads the latest release from GitHub's public API with a plain GET: no token, and
// no tenant, install or user data. The User-Agent names only the app. When that release is newer than the one
// running, and its upgrade note (ai-user-portal-upgrade.json) says it is not safe to apply unattended, the notice says
// it has manual steps. Any failure (no egress, a rate limit, GitHub down) shows nothing and logs at most a line a day.
import pkg from '../../package.json' with { type: 'json' };

export const LATEST_RELEASE = 'https://api.github.com/repos/PaloAltoNetworks/ai-user-portal/releases/latest';
// Where the release's files are downloaded from; the note is read only from there.
const DOWNLOADS = 'https://github.com/PaloAltoNetworks/ai-user-portal/releases/download/';
export const UPGRADE_NOTE = 'ai-user-portal-upgrade.json';
export const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10_000;

// 'v1.2.3' or '1.2.3' -> [1, 2, 3]; null for anything else, a pre-release included.
export function parseVersion(v) {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(v ?? ''));
  return m ? m.slice(1).map(Number) : null;
}
export function isNewer(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// AIUP_UPDATE_CHECK: empty or on, the check runs; off, it never makes a request. Anything else is a mistake to say.
export function updateCheckSetting(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'on') return true;
  if (v === 'off') return false;
  throw new Error(`AIUP_UPDATE_CHECK must be off, on or empty (on), not "${String(raw).slice(0, 20)}".`);
}

// current: the running version. fetch: for tests. log: at most one line per everyMs.
// Returns { start(), stop(), check(), notice() }. notice() is null, or { version, manual } for a newer release:
// manual is true when its upgrade note says it needs steps from a person.
export function createUpdateCheck({ current = pkg.version, enabled = true, fetch: get = globalThis.fetch, everyMs = DAY_MS, log = console.error, now = Date.now } = {}) {
  let latest = null;
  let timer = null;
  let loggedAt = -Infinity;
  const fail = reason => {
    if (now() - loggedAt < everyMs) return;
    loggedAt = now();
    log(`Could not check for a newer release: ${reason}. The console works the same without it.`);
  };
  const read = async url => {
    const r = await get(url, { headers: { accept: 'application/json', 'user-agent': 'ai-user-portal' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
    return r.json();
  };

  async function check() {
    if (!enabled) return null;
    try {
      const release = await read(LATEST_RELEASE);
      const version = String(release?.tag_name ?? '');
      if (!parseVersion(version)) throw new Error('the latest release has no version tag');
      if (!isNewer(version, current)) { latest = null; return null; }
      // The note's own answer, read only from this repository's download address. A release without one, or a note
      // that cannot be read, shows the version alone: the notice never claims a release is safe.
      let manual = false;
      const asset = (Array.isArray(release.assets) ? release.assets : []).find(a => a?.name === UPGRADE_NOTE);
      const url = String(asset?.browser_download_url ?? '');
      if (url.startsWith(`${DOWNLOADS}${version}/`)) {
        try {
          const note = await read(url);
          manual = note?.version === version && note.unattended === false;
        } catch (err) { fail(`its upgrade note: ${err.message}`); }
      }
      latest = { version: version.replace(/^v/, ''), manual };
      return latest;
    } catch (err) {
      fail(err?.name === 'TimeoutError' ? 'no answer within 10 seconds' : String(err?.message || err).replace(/\.$/, ''));
      return latest;
    }
  }

  return {
    check,
    notice: () => (enabled && latest ? { ...latest } : null),
    // Checks now and then every everyMs. The timer never holds the process open, and a check never throws.
    start() {
      if (!enabled || timer) return;
      check();
      timer = setInterval(check, everyMs);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}
