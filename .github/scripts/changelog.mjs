// CHANGELOG.md is the one record of what changed in each release. This script turns it into the site's
// Changelog page and a release's notes, and checks the two can't drift.
//
//   node .github/scripts/changelog.mjs build          write docs/changelog.html and docs/changelog.json
//   node .github/scripts/changelog.mjs check          fail if docs/changelog.html or docs/changelog.json is stale,
//                                                    or if the version in package.json has no section
//   node .github/scripts/changelog.mjs notes 1.2.0 [1.1.0]
//                                                     print that version's section (the release notes); with the last
//                                                     published release, every section after it, so versions whose own
//                                                     release failed still reach the notes
//   node .github/scripts/changelog.mjs bumped BASE    fail if the app changed since BASE (a git ref) but the
//                                                    version did not go up
//   node .github/scripts/changelog.mjs deps BASE      raise the patch version past BASE's and add a section for
//                                                    the base images in $DEPS (Dependabot's updated-dependencies-json),
//                                                    and write deploy/upgrade.json for it, unless the version is
//                                                    already raised
//
// A section is "## <version> · <day month year>", an optional one-line summary, then bullets.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = 'https://paloaltonetworks.github.io/ai-user-portal';
const REPO = 'PaloAltoNetworks/ai-user-portal';
const PROJECT = 'gatewa';
const PROJECT_NAME = 'Prisma AIRS AI User Portal';
const OUT = join(root, 'docs/changelog.html');
const JSON_OUT = join(root, 'docs/changelog.json');
// What a release ships: a change to any of these needs a new version and a changelog section.
export const APP_FILES = ['src/', 'deploy/', 'Dockerfile'];

// The site's footer note, as docs/index.html has it, so the changelog page says the same.
const footNote = () => { const m = readFileSync(join(root, 'docs/index.html'), 'utf8').match(/<p class="note">[\s\S]*?<\/p>/); return m ? `    ${m[0]}\n` : ''; };
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const inline = s => esc(s)
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|[\w./#-]+)\)/g, '<a href="$2">$1</a>');

export function releases(md = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')) {
  return md.split(/^## /m).slice(1).map(sec => {
    const [head, ...rest] = sec.split('\n');
    const [version, date] = head.split('·').map(x => x.trim());
    return { version, date, body: rest.join('\n').trim() };
  });
}

// The release notes for version: its section, or, given since (the last published release), every section newer than
// since up to version, each under its own heading.
export function notes(rs, version, since) {
  const v = version.replace(/^v/, ''), from = since?.replace(/^v/, '');
  const i = rs.findIndex(x => x.version === v);
  if (i < 0) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const j = from ? rs.findIndex(x => x.version === from) : -1;
  const picked = j > i ? rs.slice(i, j) : [rs[i]];
  if (picked.length === 1) return picked[0].body + '\n';
  return `Also in this release: ${picked.slice(1).map(x => x.version).join(', ')}, whose own releases were not published.\n\n`
    + picked.map(x => `## ${x.version} · ${x.date}\n\n${x.body}\n`).join('\n');
}

function bodyHtml(body) {
  const out = [];
  let list = null;
  for (const line of body.split('\n')) {
    if (/^- /.test(line)) { (list ??= []).push(`<li>${inline(line.slice(2))}</li>`); continue; }
    if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; }
    if (line.trim()) out.push(`<p>${inline(line.trim())}</p>`);
  }
  if (list) out.push(`<ul>${list.join('')}</ul>`);
  return out.join('\n');
}

export function page(rs = releases()) {
  const desc = 'Every AI User Portal release and what changed in it.';
  const meta = (t, d) => `<title>${t}</title>
<meta name="description" content="${d}">
<meta name="color-scheme" content="light dark">
<link rel="icon" href="favicon.svg" type="image/svg+xml">
<link rel="canonical" href="${SITE}/changelog.html">
<link rel="apple-touch-icon" href="apple-touch-icon.png">
<meta name="theme-color" content="#FAFAFA" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0B0B0D" media="(prefers-color-scheme: dark)">
<meta property="og:type" content="website">
<meta property="og:site_name" content="AI User Portal">
<meta property="og:title" content="${t}">
<meta property="og:description" content="${d}">
<meta property="og:url" content="${SITE}/changelog.html">
<meta property="og:image" content="${SITE}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="AI User Portal: developers sign in with SSO and see their AI Gateway keys and usage.">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${t}">
<meta name="twitter:description" content="${d}">
<meta name="twitter:image" content="${SITE}/og.png">`;
  const items = rs.map(r => `<article class="rel" id="v${r.version.replace(/\./g, '-')}">
<div class="when"><a href="#v${r.version.replace(/\./g, '-')}">${esc(r.version)}</a><span>${esc(r.date || '')}</span></div>
<div class="notes">
${bodyHtml(r.body)}
</div>
</article>`).join('\n');
  return `<!DOCTYPE html>
<!-- Generated from CHANGELOG.md by .github/scripts/changelog.mjs. Edit CHANGELOG.md, then run: node .github/scripts/changelog.mjs build -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${meta('Changelog · AI User Portal', desc)}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&amp;display=swap">
<link rel="stylesheet" href="styles.css">
<script src="site.js" defer></script>
</head>
<body class="page-docs">
${readFileSync(join(root, 'docs/install.html'), 'utf8').match(/<header class="topbar">[\s\S]*?<\/header>/)[0]
    .replace(' aria-current="page"', '').replace('<a href="changelog.html">', '<a href="changelog.html" aria-current="page">')}
<main class="wrap changelog">
<h1>Changelog</h1>
<p class="lead">What changed in each release, newest first. To update, run the install command again.</p>
${items}
</main>
<footer class="foot">
  <div class="wrap">
    <span>AI User Portal</span>
${footNote()}  </div>
</footer>
</body>
</html>
`;
}

// A release that only updates the container's base images (.github/workflows/dependencies.yml).
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const day = (d = new Date()) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
const plain = s => String(s ?? '').replace(/[^\w.:@/+-]/g, '');

function isoDate(date) {
  const m = String(date || '').match(/^(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/);
  if (!m) return date || '';
  const month = MONTHS.indexOf(m[2]);
  if (month < 0) return date || '';
  return `${m[3]}-${String(month + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

function parseEntryBody(body) {
  const summaryLines = [];
  const sections = {};
  let currentSection = null;
  let seenContent = false;
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const h = line.match(/^###\s+(.+)$/);
    if (h) {
      currentSection = h[1].trim();
      sections[currentSection] ??= [];
      seenContent = true;
      continue;
    }
    if (/^- /.test(line)) {
      const key = currentSection || 'Changes';
      (sections[key] ??= []).push(line.slice(2).trim());
      seenContent = true;
      continue;
    }
    if (!seenContent && !currentSection) summaryLines.push(line);
  }
  return { summary: summaryLines.join(' '), sections };
}

export function feed(rs = releases(), currentVersion = version()) {
  return {
    project: PROJECT,
    name: PROJECT_NAME,
    repo: REPO,
    current_version: currentVersion,
    entries: rs.map(r => {
      const { summary, sections } = parseEntryBody(r.body);
      const anchor = `v${r.version.replace(/\./g, '-')}`;
      return {
        version: r.version,
        date: isoDate(r.date),
        summary,
        sections,
        markdown: r.body,
        url: `${SITE}/changelog.html#${anchor}`,
        release_url: `https://github.com/${REPO}/releases/tag/v${r.version}`,
      };
    }),
  };
}

export const feedJson = (rs = releases(), currentVersion = version()) =>
  JSON.stringify(feed(rs, currentVersion), null, 2) + '\n';
export function depsRelease(md, base, deps, date = day()) {
  const [a, b, c] = base.split('.').map(Number);
  const v = `${a}.${b}.${c + 1}`;
  const lines = deps.map(d => {
    const name = plain(d.dependencyName), from = plain(d.prevVersion), to = plain(d.newVersion);
    const tag = x => x && !x.startsWith('sha256:');
    return tag(from) && tag(to) && from !== to ? `- **${name}** from ${from} to ${to}.` : `- **${name}**: a newer build of the same tag.`;
  });
  if (!lines.length) lines.push('- **Base images**: newer builds.');
  const section = `## ${v} · ${date}\n\nNewer base images for the container image.\n\n${lines.join('\n')}\n\n`;
  const at = md.indexOf('\n## ');
  return { version: v, md: at < 0 ? md + '\n' + section : md.slice(0, at + 1) + section + md.slice(at + 1) };
}

const version = () => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
const die = msg => { console.error(msg); process.exit(1); };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'build') {
    const rs = releases();
    writeFileSync(OUT, page(rs));
    writeFileSync(JSON_OUT, feedJson(rs));
    console.log(`Wrote docs/changelog.html and docs/changelog.json: ${rs.length} releases.`);
  } else if (cmd === 'check') {
    const rs = releases(), v = version(), problems = [];
    if (!rs.length) problems.push('CHANGELOG.md has no releases');
    if (rs[0] && rs[0].version !== v) problems.push(`package.json is ${v}, but the newest section in CHANGELOG.md is ${rs[0].version}`);
    for (const r of rs) {
      if (!/^\d+\.\d+\.\d+$/.test(r.version)) problems.push(`"## ${r.version}" is not a version like 1.2.3`);
      if (!/^\d{1,2} [A-Z][a-z]+ \d{4}$/.test(r.date || '')) problems.push(`${r.version}: date "${r.date || ''}" should look like "9 December 2026"`);
      if (!r.body) problems.push(`${r.version}: the section is empty`);
    }
    for (let i = 1; i < rs.length; i++) if (!newer(rs[i - 1].version, rs[i].version)) problems.push(`${rs[i - 1].version} is listed above ${rs[i].version}; newest first`);
    if (!existsSync(OUT) || readFileSync(OUT, 'utf8') !== page(rs)) problems.push('docs/changelog.html does not match CHANGELOG.md; run: node .github/scripts/changelog.mjs build');
    if (!existsSync(JSON_OUT) || readFileSync(JSON_OUT, 'utf8') !== feedJson(rs, v)) problems.push('docs/changelog.json does not match CHANGELOG.md; run: node .github/scripts/changelog.mjs build');
    if (problems.length) die(`Changelog check failed:\n${problems.map(p => `  - ${p}`).join('\n')}`);
    console.log(`Changelog check passed: ${rs.length} releases, newest ${rs[0].version}.`);
  } else if (cmd === 'notes') {
    try { process.stdout.write(notes(releases(), arg || version(), process.argv[4])); } catch (err) { die(err.message); }
  } else if (cmd === 'bumped') {
    if (!arg) die('usage: changelog.mjs bumped <base ref>');
    const changed = execFileSync('git', ['diff', '--name-only', `${arg}...HEAD`], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
    const app = changed.filter(f => APP_FILES.some(a => (a.endsWith('/') ? f.startsWith(a) : f === a)));
    if (!app.length) { console.log('No app files changed; no new version needed.'); process.exit(0); }
    const before = JSON.parse(execFileSync('git', ['show', `${arg}:package.json`], { cwd: root, encoding: 'utf8' })).version;
    if (!newer(version(), before)) die(`These app files changed: ${app.join(', ')}.\nRaise the version in package.json (now ${before}) and add its section at the top of CHANGELOG.md, saying what people will notice.`);
    console.log(`Version ${before} -> ${version()}.`);
  } else if (cmd === 'deps') {
    if (!arg) die('usage: DEPS=<json> changelog.mjs deps <base ref>');
    const before = JSON.parse(execFileSync('git', ['show', `${arg}:package.json`], { cwd: root, encoding: 'utf8' })).version;
    if (newer(version(), before)) { console.log(`Version already raised: ${before} -> ${version()}.`); process.exit(0); }
    let deps;
    try { deps = JSON.parse(process.env.DEPS || '[]'); } catch { die('DEPS is not JSON'); }
    if (!Array.isArray(deps)) die('DEPS is not a list');
    const r = depsRelease(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), before, deps);
    const pkgFile = join(root, 'package.json'), pkg = readFileSync(pkgFile, 'utf8');
    writeFileSync(pkgFile, pkg.replace(/"version": "[^"]+"/, `"version": "${r.version}"`));
    writeFileSync(join(root, 'CHANGELOG.md'), r.md);
    // The upgrade note: only the image changes since the last release. If the version before was never released,
    // what it changed still stands against that release, so its note carries over under the new version.
    const { NOTE_FILE, imageOnlyNote, previousRelease } = await import('./upgrade-note.mjs');
    const noteFile = join(root, NOTE_FILE), note = JSON.parse(readFileSync(noteFile, 'utf8'));
    const released = (await previousRelease(`v${r.version}`)) === `v${before}`;
    writeFileSync(noteFile, released ? imageOnlyNote(`v${r.version}`, note.state.minFrom) : JSON.stringify({ ...note, version: `v${r.version}` }, null, 2) + '\n');
    const rs = releases(r.md);
    writeFileSync(OUT, page(rs));
    writeFileSync(JSON_OUT, feedJson(rs, r.version));
    console.log(`Version ${before} -> ${r.version}.`);
  } else {
    die('usage: changelog.mjs build | check | notes [version] [last published] | bumped <base ref> | deps <base ref>');
  }
}
