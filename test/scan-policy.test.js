// The container scan's policy (.github/scripts/scan-image.mjs): exceptions need an id, a reason and an expiry,
// and CI and the release run the same scan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkExceptions, trivyIgnore } from '../.github/scripts/scan-image.mjs';

const root = path.resolve(import.meta.dir, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const today = new Date('2026-12-11T12:00:00Z');
const ok = { id: 'CVE-2026-12345', reason: 'Only in the build stage; not in the image we ship', expires: '2027-01-31' };

test('a complete exception passes; the checked-in file is valid', () => {
  assert.deepEqual(checkExceptions({ vulnerabilities: [ok] }, today).errors, []);
  assert.deepEqual(checkExceptions(JSON.parse(read('.github/vulnerability-exceptions.json'))).errors, []);
});

test('an exception without a reason, an expiry, or a real id is refused', () => {
  const errs = v => checkExceptions({ vulnerabilities: [v] }, today).errors;
  assert.match(errs({ ...ok, reason: '' })[0], /reason/);
  assert.match(errs({ ...ok, expires: undefined })[0], /expires/);
  assert.match(errs({ ...ok, expires: '31/01/2027' })[0], /expires/);
  assert.match(errs({ ...ok, id: 'all' })[0], /id/);
  assert.match(errs({ ...ok, expires: '2027-06-01' })[0], /more than 90 days/);
  assert.match(checkExceptions({}, today).errors[0], /vulnerabilities/);
});

test('an expired exception is reported and no longer hides anything', () => {
  const r = checkExceptions({ vulnerabilities: [{ ...ok, expires: '2026-12-10' }] }, today);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.expired, ['CVE-2026-12345']);
  // Trivy itself stops ignoring an entry after expired_at.
  assert.match(trivyIgnore(r.list), /expired_at: 2026-12-10\n/);
});

test('the Trivy ignore file keeps dates unquoted and quotes the reason', () => {
  assert.equal(trivyIgnore([{ ...ok, reason: 'has: a colon' }]),
    'vulnerabilities:\n  - id: CVE-2026-12345\n    expired_at: 2027-01-31\n    statement: "has: a colon"\n');
});

test('CI and the release both run the scan before anything is published', () => {
  const ci = read('.github/workflows/ci.yml'), release = read('.github/workflows/release.yml');
  assert.match(ci, /node \.github\/scripts\/scan-image\.mjs ai-user-portal:ci/);
  assert.match(release, /node \.github\/scripts\/scan-image\.mjs ai-user-portal:release/);
  // The tag, which starts the build, waits for the scan, the tests, the builds and a person; the build scans again.
  assert.match(release, /\n  tag:\n(.*\n)*?\s+needs: \[test, scan, binaries, upgrade\]\n(.*\n)*?\s+environment: release/);
  assert.match(release, /\n  image:\n(.*\n)*?\s+needs: \[test, scan, binaries\]/);
  assert.match(release, /\n  release:\n(.*\n)*?\s+needs: \[test, scan, binaries, image, upgrade\]/);
  // The same pinned Trivy in both.
  const pin = w => w.match(/TRIVY_SHA256: ([0-9a-f]{64})/)?.[1];
  assert.ok(pin(ci) && pin(ci) === pin(release), 'ci.yml and release.yml pin the same Trivy');
});
