/**
 * Evidence URLs, built in one place so the notes can cite what they claim.
 *
 * Release notes written from this toolkit feed places like MDN, where a reader has to
 * be able to check a claim without re-running anything. So every finding links to its
 * evidence — and a link written by hand is a new place to be wrong: an unpinned
 * `?product=firefox@beta` shows whatever beta is *today*, not the run the claim came
 * from, and a `master` source link can be a rewritten test that never produced the
 * result being described (see wpt-fetch-tests.js). These pin both.
 *
 *   wptFyi   the two runs side by side, by run ID
 *   source   the test file at the WPT revision its run was tested at
 *   bug      a Bugzilla bug
 */

const { toSourcePath } = require('./wpt.js');

const BUG = 'https://bugzilla.mozilla.org/show_bug.cgi?id=';
const WPT_FYI = 'https://wpt.fyi/results';
const GITHUB = 'https://github.com/web-platform-tests/wpt/blob';

/**
 * The full WPT SHA a run was tested at. The summary URL carries all 40 characters;
 * `wpt_revision` is the 10-character prefix, which GitHub also resolves.
 */
function revisionOf(run) {
  const m = String((run && run.results_url) || '').match(/\/([0-9a-f]{40})\//);
  return m ? m[1] : (run && run.wpt_revision) || 'master';
}

/**
 * A test path as wpt.fyi spells it. A `?query` variant is part of the test's name
 * there, so its `?` has to be escaped or it would start the page's own query string.
 */
function encodeTestPath(testPath) {
  const [base, ...rest] = String(testPath).split('?');
  const query = rest.join('?');
  const encoded = base.split('/').map(encodeURIComponent).join('/');
  return query ? `${encoded}${encodeURIComponent(`?${query}`)}` : encoded;
}

/** The test (or directory) on wpt.fyi, pinned to the two runs this comparison used. */
function wptFyi(report, testPath) {
  const ids = [report.before, report.after].map((r) => r && r.run_id).filter(Boolean);
  const q = ids.map((id) => `run_id=${id}`).join('&');
  return `${WPT_FYI}${encodeTestPath(testPath)}${q ? `?${q}` : ''}`;
}

/**
 * The source file behind a test, at the revision the given side was tested at.
 * `.any.worker.html` and friends resolve to the generator that holds the code.
 */
function source(report, testPath, side = 'after') {
  return `${GITHUB}/${revisionOf(report[side])}/${toSourcePath(testPath)}`;
}

function bug(id) {
  return `${BUG}${id}`;
}

module.exports = { BUG, WPT_FYI, GITHUB, revisionOf, encodeTestPath, wptFyi, source, bug };
