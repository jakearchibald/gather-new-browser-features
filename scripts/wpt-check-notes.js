#!/usr/bin/env node
/**
 * Gate the finished notes: every finding links to its evidence, every link points at
 * something real, and everything the worksheet says was written up is actually in them.
 *
 * Why this exists
 * ---------------
 * The notes feed places like MDN, whose writers have to be able to check a claim
 * without re-running the pass. A finding with no link is unverifiable, and a finding
 * whose link was composed by hand is a new place to be wrong — a test path that does
 * not exist, or a wpt.fyi URL showing today's beta rather than the run the claim came
 * from. wpt-subtests.js prints the pinned links for every file; this checks they were
 * used.
 *
 * It also closes the gap between the worksheet and the prose. `--verify` proves every
 * box has a verdict; nothing proved a `written up:` verdict reached the notes. Two
 * features were lost in one release as checklist lines that never became prose, and
 * the `Cache.addAll()` caveat was recorded on the worksheet and dropped from the notes.
 * So every `written up:` / `regression:` box must be cited by a link at or under its
 * path, and every such `bug:` box by a link to that bug.
 *
 * Usage:
 *   node wpt-check-notes.js <notes.src.md | notes.md> [artifact-dir]
 *
 *   node wpt-check-notes.js release-notes/firefox-157.src.md
 *
 * Write the draft as `<name>.src.md` using short references, and this expands it to
 * `<name>.md` and checks the result. Links are generated from the artifact, never typed:
 *
 *   {L:/path/to/test.html}  `test.html`: [wpt.fyi](pinned to both runs), [source](tested revision)
 *   {L:/some/dir}           the same for a directory
 *   {B:123456}              [bug 123456](bugzilla)
 *   {P:some.pref.name}      [`some.pref.name`](searchfox StaticPrefList.yaml, the target's repo)
 *
 * A `{L:…}` naming a path in neither run is an error. A plain `.md` is checked as is.
 *
 * Errors (exit 1):
 *   - a feature section with no evidence link. A leaf section at ### or deeper, or a
 *     ## section with no sub-headings, needs one. In a catch-all section ("Other …",
 *     "… fixes", "Regressions", "Crash …") every top-level bullet needs its own,
 *     because each bullet is a separate claim.
 *   - a wpt.fyi or WPT GitHub link to a path that is in neither run
 *   - a written-up / regression box the notes never link to
 *
 * Warnings (reported, exit 0):
 *   - a wpt.fyi link not pinned with run_id, or a GitHub link to master/main
 *   - a Bugzilla bug not among those fixed in this release (fine for context, worth a look)
 *
 * Exempt sections, by heading: method, scope, contents, and anything struck through.
 */

const fs = require('fs');
const { usage, unknownOption } = require('./lib/cli.js');
const artifact = require('./lib/artifact.js');
const { readState } = require('./lib/summary.js');
const { toSourcePath } = require('./lib/wpt.js');
const { expandRefs } = require('./lib/links.js');

const fail = (msg) => usage(__filename, msg);

let notesPath = null;
let dirArg = null;
for (const a of process.argv.slice(2)) {
  if (a === '-h' || a === '--help') usage(__filename);
  else if (a.startsWith('-')) fail(unknownOption(__filename, a));
  else if (/\.md$/i.test(a)) notesPath = a;
  else if (!dirArg) dirArg = a;
  else fail(`unexpected argument ${a}`);
}
if (!notesPath) fail('name the notes file (a .md path)');
if (!fs.existsSync(notesPath)) fail(`no such file: ${notesPath}`);

const { paths, report } = artifact.load(dirArg, fail);
const { before, after } = readState(paths.state);
const tests = new Set([...before.keys(), ...after.keys()]);
const sourcePaths = new Set([...tests].map(toSourcePath));

// ---- expand a .src.md draft ----

if (/\.src\.md$/i.test(notesPath)) {
  const known = (p) => {
    const base = p.replace(/\/$/, '');
    return tests.has(p) || [...tests].some((t) => t.startsWith(`${base}/`));
  };
  const { text: expanded, errors: refErrors } = expandRefs(fs.readFileSync(notesPath, 'utf8'), report, known);
  if (refErrors.length) {
    console.log(`# Expanding ${notesPath}`);
    console.log('');
    console.log(`--- reference errors (${refErrors.length}) ---`);
    for (const e of refErrors) console.log(`  ${e}`);
    console.log('');
    console.log('NOTES NOT READY — fix the references above; nothing was written.');
    process.exit(1);
  }
  const outPath = notesPath.replace(/\.src\.md$/i, '.md');
  fs.writeFileSync(outPath, expanded);
  console.log(`# Expanded ${notesPath} -> ${outPath}`);
  notesPath = outPath;
}

// ---- markdown ----

// Code blocks hold examples, not citations, and a `#` comment in one is not a heading.
const text = fs.readFileSync(notesPath, 'utf8').replace(/^```[\s\S]*?^```/gm, '');

const EXEMPT = /method|scope|contents|how (?:this|these) (?:was|were) made/i;
const CATCH_ALL = /\bother\b|fixes|regressions?|crash|misc|also|unattributed|everything else/i;

const sections = [];
let current = { level: 1, heading: '(preamble)', body: [] };
for (const line of text.split('\n')) {
  const m = line.match(/^(#{1,6})\s+(.*)$/);
  if (m) {
    sections.push(current);
    current = { level: m[1].length, heading: m[2].trim(), body: [] };
  } else current.body.push(line);
}
sections.push(current);

// An exemption covers everything under the exempt heading, not just its own body.
let exemptBelow = Infinity;
for (const s of sections) {
  if (s.level <= exemptBelow) exemptBelow = Infinity;
  if (EXEMPT.test(s.heading) || /^~~/.test(s.heading)) exemptBelow = Math.min(exemptBelow, s.level);
  s.exempt = exemptBelow !== Infinity;
}
sections.forEach((s, i) => {
  const next = sections[i + 1];
  s.leaf = !next || next.level <= s.level;
});

const URL_RE = /https?:\/\/[^\s)<>\]"'`]+/g;
const EVIDENCE_HOST = /^https?:\/\/(?:wpt\.fyi|github\.com\/(?:web-platform-tests\/wpt|tc39\/test262)|bugzilla\.mozilla\.org|searchfox\.org|hg\.mozilla\.org|hg-edge\.mozilla\.org|phabricator\.services\.mozilla\.com|chromestatus\.com|issues\.chromium\.org|crbug\.com|bugs\.webkit\.org|test262\.fyi)/;
const urlsIn = (s) => (String(s).match(URL_RE) || []).map((u) => u.replace(/[.,;:]+$/, ''));
const evidenceIn = (s) => urlsIn(s).filter((u) => EVIDENCE_HOST.test(u));

const errors = [];
const warnings = [];

for (const s of sections) {
  if (s.exempt || s.level < 2 || !s.leaf) continue;
  const body = s.body.join('\n');
  if (!body.trim()) continue;
  if (!evidenceIn(body).length) {
    errors.push(`no evidence link in section "${s.heading}"`);
    continue;
  }
  if (!CATCH_ALL.test(s.heading)) continue;
  // Top-level bullets, each with its continuation lines.
  const bullets = [];
  for (const line of s.body) {
    if (/^[-*+] /.test(line)) bullets.push([line]);
    else if (bullets.length && /^\s+\S/.test(line)) bullets[bullets.length - 1].push(line);
    else if (!line.trim()) { /* blank lines end nothing; lists are often loose */ } else bullets.push(null);
  }
  for (const b of bullets.filter(Boolean)) {
    if (!evidenceIn(b.join('\n')).length) {
      errors.push(`no evidence link on a bullet in "${s.heading}": ${b[0].slice(0, 100)}`);
    }
  }
}

// ---- links ----

const all = urlsIn(text);
const cited = { tests: [], sources: [], bugs: new Set() };

for (const u of new Set(all)) {
  let url;
  try { url = new URL(u); } catch { continue; }
  if (url.hostname === 'wpt.fyi' && url.pathname.startsWith('/results')) {
    const p = decodeURIComponent(url.pathname.slice('/results'.length)) || '/';
    const exists = tests.has(p) || [...tests].some((t) => under(t, p.replace(/\/$/, '')));
    if (!exists) errors.push(`wpt.fyi link to a path in neither run: ${p}\n      ${u}`);
    else cited.tests.push(p);
    if (!url.searchParams.getAll('run_id').length) {
      warnings.push(`wpt.fyi link not pinned to this comparison's runs (use the run_id link wpt-subtests.js prints): ${u}`);
    }
  } else if (url.hostname === 'github.com' && url.pathname.startsWith('/web-platform-tests/wpt/')) {
    const m = url.pathname.match(/^\/web-platform-tests\/wpt\/(?:blob|tree)\/([^/]+)\/(.+)$/);
    if (!m) continue;
    const [, rev, p] = m;
    const exists = sourcePaths.has(p) || [...sourcePaths].some((t) => t.startsWith(`${p.replace(/\/$/, '')}/`));
    if (!exists) errors.push(`WPT source link to a path in neither run: ${p}\n      ${u}`);
    else cited.sources.push(p);
    if (/^(master|main|HEAD)$/.test(rev)) {
      warnings.push(`WPT source link on ${rev}, not the tested revision (use the source link wpt-subtests.js prints): ${u}`);
    }
  } else if (url.hostname === 'bugzilla.mozilla.org') {
    const id = url.searchParams.get('id') || (url.pathname.match(/^\/(\d+)$/) || [])[1];
    if (id) cited.bugs.add(String(Number(id)));
  }
}

// Bugs fixed in this release, as far as the stored changelog knows.
const cl = report.changelog;
if (cl && cl.ok) {
  const known = new Set([
    ...(cl.curated || []).map((b) => String(b.id)),
    ...(cl.enablementLeads || []).map((b) => String(b.id)),
    ...(cl.census || []).flatMap((c) => (c.bugs || []).map((b) => String(b.id))),
  ]);
  for (const id of cited.bugs) {
    if (!known.has(id)) warnings.push(`bug ${id} is not among the bugs fixed in ${cl.milestone || cl.version}`);
  }
}

// ---- worksheet coverage ----

function under(p, box) {
  if (box === '/' || box === '') return true;
  return p === box || p.startsWith(`${box}/`) || p.startsWith(`${box}?`);
}

let checkedBoxes = 0;
if (fs.existsSync(paths.checklist)) {
  for (const line of fs.readFileSync(paths.checklist, 'utf8').split('\n')) {
    const m = line.match(/^(?:\[x\]|\(x\))\s+(\S+).*?\s(?:—|–|--)\s+(written[ -]up|regression)\b/i);
    if (!m) continue;
    const box = m[1];
    checkedBoxes++;
    if (box.startsWith('bug:')) {
      const id = String(Number(box.slice(4)));
      if (!cited.bugs.has(id)) errors.push(`${box} is "${m[2]}" on the worksheet but the notes never link bug ${id}`);
    } else if (box.startsWith('test262-feature:')) {
      const id = (line.match(/\bbug (\d+)/) || [])[1];
      if (id && !cited.bugs.has(id)) errors.push(`${box} is "${m[2]}" on the worksheet but the notes never link bug ${id}`);
    } else {
      // A grouped reftest box is keyed `reftests:<dir>`; any link under the directory cites it.
      const path = box.replace(/^reftests:/, '');
      const src = toSourcePath(path);
      const hit = cited.tests.some((p) => under(p, path))
        || cited.sources.some((p) => p === src || p.startsWith(`${src}/`));
      if (!hit) errors.push(`${box} is "${m[2]}" on the worksheet but no link in the notes points at or under it`);
    }
  }
}

// ---- report ----

console.log(`# Notes check: ${notesPath} against ${artifact.rel(paths.dir)}`);
console.log(`# ${all.length} links (${cited.tests.length} wpt.fyi tests, ${cited.sources.length} sources, ${cited.bugs.size} bugs); `
  + `${checkedBoxes} written-up/regression boxes checked`);
const show = (label, list) => {
  if (!list.length) return;
  console.log('');
  console.log(`--- ${label} (${list.length}) ---`);
  for (const e of list) console.log(`  ${e}`);
};
show('errors', errors);
show('warnings', warnings);
console.log('');
if (errors.length) {
  console.log(`NOTES NOT READY — ${errors.length} error(s). Every finding needs a link to its evidence:`);
  console.log('  in a .src.md draft, {L:/test/path}, {B:bug-id} and {P:pref.name} generate them.');
  process.exit(1);
}
console.log(`NOTES PASSED${warnings.length ? ` with ${warnings.length} warning(s)` : ''}.`);
