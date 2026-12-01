#!/usr/bin/env node
/**
 * Collect everything a release-notes pass needs, in one command.
 *
 * This is the ONLY script that touches the network. It resolves both runs,
 * downloads both summaries, streams both raw reports once, and fetches the source
 * of every changed test — then writes an artifact directory that every later step
 * reads locally. Analysis after this point is instant and offline.
 *
 * Usage:
 *   node wpt-collect.js --from <spec> --to <spec> [options]
 *
 *   node wpt-collect.js --from firefox@beta --to firefox@nightly
 *   node wpt-collect.js --from firefox@stable@152 --to firefox@stable@153
 *   node wpt-collect.js --from chrome@stable --to firefox@nightly
 *
 * A <spec> is "product[@channel][@version]", e.g.
 *   firefox@beta          latest Firefox beta run
 *   firefox@nightly       latest Firefox nightly (alias for experimental)
 *   chrome@stable         latest stable Chrome
 *   safari@experimental   latest Safari Technology Preview
 *   firefox@stable@152    newest complete Firefox 152.x stable run
 *
 * A numeric segment is a browser version. Use this for release notes between
 * shipped versions: once 153 is stable, "stable" no longer resolves to 152, so the
 * baseline has to be pinned. Keep the channel too — nightly runs outnumber stable
 * ones by ~50:1, so an unlabelled version search will not reach back far enough.
 *
 * Options:
 *   --out <dir>     where to write (default tmp/<from>-vs-<to>/)
 *   --aligned       require both runs to be on the same WPT revision, removing
 *                   test-suite churn from the diff. May select older runs, and
 *                   fails when no shared revision exists — common between release
 *                   channels. Incompatible with a version pin.
 *   --top <n>       rows per ranked section in report.txt (default 40). Does not
 *                   apply to the "Directory clusters" section, which always prints
 *                   in full, nor to anything in diff.json.
 *   --cluster-min <n>    min moved files for a directory to count as a cluster
 *                        (default 4, min 1). Lower it to sweep for smaller features.
 *   --cluster-ratio <r>  how one-sided a cluster must be, 0-1 (default 0.8).
 *   --no-sources    skip prefetching test source. Saves a few minutes, at the cost
 *                   of putting the network back in the middle of the drill-in.
 *   --force         overwrite an existing artifact directory, including any ticked
 *                   verdicts in its checklist.md.
 *
 * What it writes
 * --------------
 *   diff.json      every changed test file, with COMPLETE subtest evidence — every
 *                  name, status and assertion message that changed state. Nothing
 *                  is capped, which is what keeps wpt-subtests.js offline. Also
 *                  `jsHorizon`: which JavaScript features this comparison cannot
 *                  show at all, because WPT vendors test262 rather than tracking it
 *                  and the snapshot is months behind. See lib/test262.js.
 *   report.txt     the ranked view, plus the sections ranking would hide: directory
 *                  clusters, shared subtest vocabulary, and the JS coverage horizon.
 *   checklist.md   the coverage worksheet. Tick it in place; wpt-inventory.js
 *                  --verify fails while any box is open or carries no real verdict.
 *   boxes.json     the box list as generated, before anyone edits the worksheet.
 *                  checklist.md is the one file here that is meant to be modified,
 *                  and a whole-file rewrite can drop a line without changing the
 *                  count — which is exactly what happened on one pass, four lines
 *                  gone with the tally still reading 416. --verify compares the
 *                  worksheet against this by path, so a lost box is an exit code
 *                  rather than a silent pass.
 *   state.json.gz  both full summaries, all ~120k tests. A diff only shows what
 *                  moved, so this is what answers "does a test even exist?".
 *   sources/       each changed test's source at the revision its run was tested
 *                  at — not master, which is whatever the test says today.
 *
 * Costs, once: two ~20MB summaries, two ~330MB raw reports, one small GitHub fetch
 * per changed file, and seven tiny ones for the test262 horizon. Everything
 * downstream is a local read.
 */

const fs = require('fs');
const path = require('path');

// Node's built-in fetch ignores HTTP_PROXY/HTTPS_PROXY, so a proxy-only network
// looks like broken DNS. See scripts/lib/net.js.
const { netFetch } = require('./lib/net.js');
const { extractResults } = require('./lib/report.js');
const { fetchSummary, writeState } = require('./lib/summary.js');
const { subtestDelta, findClusters, findVocabulary } = require('./lib/analyse.js');
const { renderReport, renderChecklist, boxPaths } = require('./lib/render.js');
const { prefetchSources } = require('./lib/sources.js');
const { fetchCoverageHorizon } = require('./lib/test262.js');
const { whatShipped, sourceFor, majorVersion } = require('./lib/shipped.js');
const { fetchResults } = require('./lib/test262fyi.js');
const { fetchChangelog } = require('./lib/changelog.js');
const {
  analysePrefGating, matchPrefsToTests, fetchPrefLists, prefsForBugs,
} = require('./lib/prefs.js');
const artifact = require('./lib/artifact.js');
const { usage, num, unknownOption } = require('./lib/cli.js');
const { classify, statusDirection, areaOf, revisionResolver } = require('./lib/wpt.js');

const fail = (msg) => usage(__filename, msg);

const CHANNEL_ALIASES = { nightly: 'experimental', release: 'stable', tp: 'experimental' };
const CHANNELS = new Set(['stable', 'beta', 'experimental']);

// How many recent runs to consider when looking for a complete one.
// Kept >= MAX_SUMMARY_PROBES: widening this is one cheap /api/runs call, and a
// window narrower than the probe budget silently caps the probes. A retrigger
// burst put 5 partial runs at the top of the list (firefox 156.0a1, 2026-08-27),
// which exhausted a 5-run window before a single probe was spent.
const RUN_CANDIDATES = 15;
// A version-pinned spec has to look further back, since a shipped version may be
// weeks of runs behind the newest. Sized for the densest channel: Chrome's
// experimental line publishes ~18 runs/day, so a version that stopped building two
// weeks ago (chrome 153, last run 2026-08-19) sits ~250 runs back and was missed
// entirely at 200 — the error then reads "No runs found", i.e. indistinguishable
// from a version that never ran at all. Widening is one /api/runs call, not a
// summary download, so it is cheap; the per-probe cost is MAX_SUMMARY_PROBES below.
const VERSION_RUN_CANDIDATES = 600;
// Separate from the search window above: widening the search is one cheap
// /api/runs call, but every probe is a ~20MB summary download.
// Raised from 5: a nightly that has just merged to the next version attracts a
// burst of single-test retriggers, and 5 partial runs at the top of the list
// blocked an otherwise-collectable comparison (firefox 155.0a1, 2026-08-14).
const MAX_SUMMARY_PROBES = 12;
// A full WPT run is ~120k test files. Anything far below this is a partial run
// that would otherwise yield a diff claiming every test was removed.
const MIN_TESTS = 10000;

/** Parse "product[@channel][@version]" into {product, channel, version, label}. */
function parseSpec(spec) {
  const lower = spec.toLowerCase();
  if (!lower.includes('@') && (CHANNEL_ALIASES[lower] || CHANNELS.has(lower))) {
    // Bare "nightly"/"beta"/"stable" — assume firefox.
    spec = `firefox@${lower}`;
  }
  const parts = spec.split('@');
  const product = parts[0];
  if (!product || parts.length > 3) {
    throw new Error(`Invalid spec: "${spec}" (expected "product[@channel][@version]")`);
  }
  for (const p of parts.slice(1)) {
    if (!p) {
      throw new Error(
        `Invalid spec: "${spec}" — empty segment after "@". Drop the "@" to accept any channel.`,
      );
    }
  }

  const rest = parts.slice(1);
  const version = rest.find((p) => /^\d/.test(p)) || null;
  const rawChannel = rest.find((p) => !/^\d/.test(p)) || null;
  const channel = rawChannel
    ? CHANNEL_ALIASES[rawChannel.toLowerCase()] || rawChannel.toLowerCase()
    : null;

  let label = product;
  if (channel) label += `@${channel}`;
  if (version) label += ` ${version}`;
  return { product, channel, version, label };
}

function parseArgs(argv) {
  const opts = {
    from: 'firefox@beta',
    to: 'firefox@experimental',
    out: null,
    top: 40,
    clusterMin: 4,
    clusterRatio: 0.8,
    aligned: false,
    sources: true,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) fail(`missing value for ${arg}`);
      return v;
    };
    switch (arg) {
      case '--from': opts.from = next(); break;
      case '--to': opts.to = next(); break;
      case '--out': opts.out = next(); break;
      case '--top': opts.top = num(fail, arg, argv[++i]); break;
      case '--cluster-min':
        opts.clusterMin = num(fail, arg, argv[++i]);
        // 0 would disable both cluster filters and print every ancestor directory
        // of every changed file, in a section that never truncates.
        if (opts.clusterMin < 1) fail('--cluster-min must be at least 1');
        break;
      case '--cluster-ratio':
        opts.clusterRatio = num(fail, arg, argv[++i]);
        if (opts.clusterRatio <= 0 || opts.clusterRatio > 1) {
          fail('--cluster-ratio must be greater than 0 and at most 1');
        }
        break;
      case '--aligned': opts.aligned = true; break;
      case '--no-sources': opts.sources = false; break;
      case '--force': opts.force = true; break;
      case '-h': case '--help': usage(__filename); break;
      default: fail(unknownOption(__filename, arg));
    }
  }
  opts.fromSpec = parseSpec(opts.from);
  opts.toSpec = parseSpec(opts.to);
  opts.out = opts.out || artifact.defaultDir(opts.fromSpec.label, opts.toSpec.label);
  return opts;
}

async function getJSON(url) {
  const res = await netFetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
  return res.json();
}

/**
 * Recent runs for a spec, newest first.
 *
 * Fetch several candidates, not just one: partial/aborted runs do land on wpt.fyi
 * (a real nightly once published only 2 tests), and picking one silently produces
 * a diff where every test looks "removed".
 */
async function latestRuns(spec) {
  const wanted = spec.version ? VERSION_RUN_CANDIDATES : RUN_CANDIDATES;
  const params = new URLSearchParams({ product: spec.product, 'max-count': String(wanted) });
  if (spec.channel) params.set('label', spec.channel);
  let runs = await getJSON(`https://wpt.fyi/api/runs?${params}`);
  if (spec.version) {
    // Prefix match on a dot boundary so "152" means the 152 series (152.0.6), not
    // 1520, while "152.0.6" stays exact.
    const v = spec.version;
    runs = runs.filter((r) => {
      const bv = r.browser_version || '';
      return bv === v || bv.startsWith(`${v}.`);
    });
  }
  if (!runs.length) {
    if (spec.version && !spec.channel) {
      // The commonest way a version pin fails.
      throw new Error(
        `No runs found for "${spec.label}" in the last ${wanted} ${spec.product} runs.\n` +
          `Add the channel the version shipped on — "${spec.product}@stable@${spec.version}" ` +
          `rather than "${spec.product}@${spec.version}". Without a channel the search is ` +
          `dominated by nightlies and does not reach back far enough.`,
      );
    }
    throw new Error(`No runs found for "${spec.label}"`);
  }
  return runs;
}

/**
 * The most recent run whose summary looks complete. Candidates are tried
 * newest-first and downloaded lazily, so a complete latest run costs one fetch.
 */
async function firstUsableRun(spec, runs) {
  const errors = [];
  let probes = 0;
  for (const [i, run] of runs.entries()) {
    if (probes >= MAX_SUMMARY_PROBES) {
      errors.push(`stopped after ${probes} summary download(s); ${runs.length - i} candidate(s) untried`);
      break;
    }
    probes++;
    let summary;
    try {
      summary = await fetchSummary(run.results_url);
    } catch (err) {
      errors.push(`run ${run.id}: ${err.message}`);
      continue;
    }
    if (summary.size >= MIN_TESTS) {
      if (i > 0) {
        process.stderr.write(
          `note: skipped ${i} incomplete ${spec.label} run(s); using run ${run.id} (${summary.size} tests)\n`,
        );
      }
      return { run, summary };
    }
    errors.push(`run ${run.id} (${run.time_start}): only ${summary.size} tests — partial run`);
  }
  throw new Error(
    `No complete ${spec.label} run found among ${runs.length} candidate run(s) ` +
      `(expected >= ${MIN_TESTS} test files):\n  ${errors.join('\n  ')}`,
  );
}

/**
 * Runs of both specs on the same WPT revision, so the diff reflects browser
 * differences rather than test-suite churn.
 *
 * Note on the API: /api/runs rejects "product=firefox@beta" (400 invalid product
 * spec) — channels are selected via `label`, and a single `label` applies to every
 * requested product. So aligned=true cannot express "firefox beta vs firefox
 * nightly". Instead list recent revisions per spec via /api/shas and intersect.
 */
async function alignedRuns(fromSpec, toSpec, maxCount = 100) {
  for (const spec of [fromSpec, toSpec]) {
    if (spec.version) {
      throw new Error(
        `--aligned cannot be used with the version-pinned spec "${spec.label}": distinct ` +
          `browser versions are tested at distinct WPT revisions. Re-run without --aligned ` +
          `and treat small single-subtest deltas as possible test-suite churn.`,
      );
    }
  }
  const shaList = async (spec) => {
    const params = new URLSearchParams({ product: spec.product, 'max-count': String(maxCount) });
    if (spec.channel) params.set('label', spec.channel);
    return getJSON(`https://wpt.fyi/api/shas?${params}`);
  };

  const [fromShas, toShas] = await Promise.all([shaList(fromSpec), shaList(toSpec)]);
  const toSet = new Set(toShas);
  // fromShas is reverse-chronological, so the first match is the most recent.
  const shared = fromShas.find((s) => toSet.has(s));
  if (!shared) {
    throw new Error(
      `No shared WPT revision found between "${fromSpec.label}" and "${toSpec.label}" in the ` +
        `last ${maxCount} runs of each.\nRelease channels are often tested at different ` +
        `revisions, so an aligned comparison may not exist. Re-run without --aligned and ` +
        `treat small single-subtest deltas as possible test-suite churn.`,
    );
  }

  const runFor = async (spec) => {
    const params = new URLSearchParams({ product: spec.product, sha: shared });
    if (spec.channel) params.set('label', spec.channel);
    const runs = await getJSON(`https://wpt.fyi/api/runs?${params}`);
    if (!runs.length) throw new Error(`No ${spec.label} run at revision ${shared}`);
    return runs[0];
  };

  process.stderr.write(`Aligned on WPT revision ${shared}\n`);
  return Promise.all([runFor(fromSpec), runFor(toSpec)]);
}

/**
 * Per-test subtest maps from one run's raw report.
 *
 * A test path frequently cannot name the feature that shipped:
 * `SVGAnimatedEnumeration-SVGTextPathElement.html` going 2/3 -> 3/3 was the `side`
 * property landing, and `getAnimations.html` going 29/34 -> 33/34 was
 * `{ pseudoElement }` — whose subtest is literally named "Returns animations on
 * pseudo-element when it is specified". Both were missed. Subtest names are the
 * feature vocabulary, so load them for every changed file, up front.
 */
async function fetchSubtestMaps(run, wanted) {
  const url = run.raw_results_url;
  if (!url) throw new Error(`run ${run.id} has no raw_results_url`);
  const { results, malformed } = await extractResults(url, wanted, { label: `run ${run.id}` });
  if (malformed) {
    process.stderr.write(`note: ${malformed} unparseable result object(s) in ${run.id}\n`);
  }
  const out = new Map();
  for (const [test, obj] of results) {
    const map = new Map();
    for (const s of obj.subtests || []) {
      map.set(s.name, { status: s.status, message: s.message || null });
    }
    out.set(test, { status: obj.status, message: obj.message || null, subtests: map });
  }
  return out;
}

function summarise(summary) {
  let pass = 0;
  let total = 0;
  for (const r of summary.values()) {
    pass += r.pass;
    total += r.total;
  }
  return { tests: summary.size, pass, total, rate: total ? pass / total : 0 };
}

/** Write-then-rename, so a reader never sees a half-written artifact. */
function writeAtomic(file, contents) {
  const staging = `${file}.partial-${process.pid}`;
  try {
    fs.writeFileSync(staging, contents);
    fs.renameSync(staging, file);
  } catch (err) {
    try { fs.unlinkSync(staging); } catch { /* nothing to clean up */ }
    throw err;
  }
}

/**
 * Ask the vendor's own release source which of the untested JS features shipped.
 *
 * Dispatched per product, because this hole is not Firefox-specific and answering a Chrome
 * comparison out of Bugzilla would be nonsense. Safari has no machine-readable source at
 * all, which lib/shipped.js reports as a named limit rather than as a "no".
 */
async function resolveGapsFromVendor(jsHorizon, afterRun) {
  const features = [...jsHorizon.missing, ...(jsHorizon.revendored || [])];
  if (!features.length) return null;
  const spec = sourceFor(afterRun.browser_name);
  if (spec && spec.kind === 'unsupported') {
    // Said out loud at collection time. A silent "not applicable" reads as a glitch; this
    // is a known gap with somewhere else to look.
    process.stderr.write(
      `  no release-attribution source for ${afterRun.browser_name}: ${spec.why}.\n` +
        '  "Which version" stays UNANSWERED for those flags, which is not the same as "no".\n',
    );
    return whatShipped(features, afterRun.browser_name, afterRun.browser_version);
  }
  process.stderr.write(
    `  asking ${spec ? spec.source : 'the vendor'} which of them shipped in ` +
      `${afterRun.browser_name} ${afterRun.browser_version}...\n`,
  );
  const result = await whatShipped(features, afterRun.browser_name, afterRun.browser_version);
  if (!result.ok) {
    process.stderr.write(`  note: release lookup failed (${result.error})\n`);
    return result;
  }
  const shipped = result.findings.filter((f) => f.outcome === 'shipped');
  const unknown = result.findings.filter((f) => f.outcome === 'unknown');
  process.stderr.write(
    `  ${shipped.length} of ${result.findings.length} shipped in ${result.version}` +
      `${unknown.length ? `, ${unknown.length} not found (UNKNOWN, not "no")` : ''}.\n`,
  );
  for (const f of shipped) {
    // Named as they are found: this is the one thing in a collection run that is already a
    // finished release-note finding rather than an input to one.
    process.stderr.write(`    ${f.feature.name} -> ${(f.evidence[0] || '').slice(0, 90)}\n`);
  }
  return result;
}

/**
 * Ask test262.fyi whether the untested JS features actually work, and whether they need
 * experimental options. Test evidence, to sit beside Bugzilla's release attribution.
 */
async function resolveGapsFromTest262Fyi(jsHorizon, afterRun) {
  const features = [...jsHorizon.missing, ...(jsHorizon.revendored || [])];
  if (!features.length) return null;
  process.stderr.write('  asking test262.fyi whether they pass, and in which config...\n');
  const fyi = await fetchResults(features, afterRun.browser_name);
  if (!fyi.ok) {
    process.stderr.write(`  note: test262.fyi lookup failed (${fyi.error})\n`);
    return fyi;
  }
  const gated = Object.values(fyi.results).filter((r) => r.prefGated).length;
  const none = Object.values(fyi.results).filter((r) => r.noTests).length;
  process.stderr.write(
    `  ${fyi.tracked} tracked on ${fyi.engine} ${fyi.version} (NIGHTLY, not the release above)` +
      `${gated ? `, ${gated} pass only with experimental options` : ''}` +
      `${none ? `, ${none} have no tests upstream at all` : ''}.\n`,
  );
  return fyi;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  // A checklist with ticks in it is the only thing here that cannot be regenerated,
  // so refuse to clobber a directory rather than silently discarding verdicts.
  if (fs.existsSync(path.join(opts.out, 'diff.json')) && !opts.force) {
    const ticked = fs.existsSync(path.join(opts.out, 'checklist.md'))
      ? fs.readFileSync(path.join(opts.out, 'checklist.md'), 'utf8').split('\n')
          .filter((l) => /^(\[x\]|\(x\))/i.test(l)).length
      : 0;
    throw new Error(
      `${opts.out} already holds a collected comparison` +
        (ticked ? ` with ${ticked} ticked checklist line(s)` : '') +
        `.\nPass --force to overwrite it, --out <dir> to collect elsewhere, or just use it ` +
        `as it is:\n  node scripts/wpt-inventory.js ${opts.out} --dirs`,
    );
  }

  process.stderr.write(
    `Resolving runs (${opts.fromSpec.label} -> ${opts.toSpec.label})${opts.aligned ? ' [aligned]' : ''}...\n`,
  );

  let beforeRun, afterRun, beforeSummary, afterSummary;

  if (opts.aligned) {
    // An aligned comparison is pinned to one revision, so there is no alternative
    // run to fall back to — validate and report instead.
    [beforeRun, afterRun] = await alignedRuns(opts.fromSpec, opts.toSpec);
    process.stderr.write('Downloading summaries...\n');
    [beforeSummary, afterSummary] = await Promise.all([
      fetchSummary(beforeRun.results_url),
      fetchSummary(afterRun.results_url),
    ]);
    for (const [spec, run, summary] of [
      [opts.fromSpec, beforeRun, beforeSummary],
      [opts.toSpec, afterRun, afterSummary],
    ]) {
      if (summary.size < MIN_TESTS) {
        throw new Error(
          `The aligned ${spec.label} run ${run.id} at revision ${run.revision} is partial ` +
            `(${summary.size} test files, expected >= ${MIN_TESTS}). Re-run without --aligned.`,
        );
      }
    }
  } else {
    const [beforeCandidates, afterCandidates] = await Promise.all([
      latestRuns(opts.fromSpec),
      latestRuns(opts.toSpec),
    ]);
    process.stderr.write('Downloading summaries...\n');
    const [b, a] = await Promise.all([
      firstUsableRun(opts.fromSpec, beforeCandidates),
      firstUsableRun(opts.toSpec, afterCandidates),
    ]);
    ({ run: beforeRun, summary: beforeSummary } = b);
    ({ run: afterRun, summary: afterSummary } = a);
  }

  // ---- how stale is the vendored test262? ----
  // Done here, before the ~660MB of raw reports, because it changes how everything
  // after it should be read: WPT vendors test262 rather than tracking it, and on one
  // real comparison the snapshot was 117 days old — so three Iterator proposals
  // Firefox had shipped had no test in either run and were absent from the notes.
  // Seven small fetches, and best-effort: see lib/test262.js.
  process.stderr.write('Checking how stale the vendored test262 is...\n');
  const jsHorizon = await fetchCoverageHorizon({
    beforeRevision: beforeRun.revision,
    afterRevision: afterRun.revision,
  });
  if (!jsHorizon.ok) {
    process.stderr.write(`note: test262 horizon check failed (${jsHorizon.error})\n`);
    process.stderr.write('      JS coverage gaps are UNKNOWN for this artifact, not absent.\n');
  } else {
    const lag = jsHorizon.lagDays === null ? 'unknown age' : `${jsHorizon.lagDays} days old`;
    process.stderr.write(
      `  test262 snapshot ${jsHorizon.after.rev.slice(0, 10)} (${lag}); ` +
        `${jsHorizon.missing.length} upstream feature flag(s) have no tests here.\n`,
    );
    // Answer those gaps here, rather than leaving the reader to search for them.
    // Handing over a bare flag name and the words "check Bugzilla" produced a WORSE
    // outcome than saying nothing: `quicksearch=iterator-chunking` returns zero bugs,
    // so all three shipped Iterator proposals were surfaced, looked up, and then
    // actively ruled out as not shipping. See lib/bugzilla.js.
    jsHorizon.shipped = await resolveGapsFromVendor(jsHorizon, afterRun);
    jsHorizon.fyi = await resolveGapsFromTest262Fyi(jsHorizon, afterRun);
  }

  // ---- classify every test ----
  const rows = [];
  const buckets = {};
  const areas = new Map();

  for (const test of new Set([...beforeSummary.keys(), ...afterSummary.keys()])) {
    const before = beforeSummary.get(test) || null;
    const after = afterSummary.get(test) || null;
    const kind = classify(before, after);
    buckets[kind] = (buckets[kind] || 0) + 1;

    const beforePass = before ? before.pass : 0;
    const beforeTotal = before ? before.total : 0;
    const afterPass = after ? after.pass : 0;
    const afterTotal = after ? after.total : 0;

    const area = areaOf(test);
    if (!areas.has(area)) {
      areas.set(area, {
        area, beforePass: 0, beforeTotal: 0, afterPass: 0, afterTotal: 0,
        changed: 0, statusFixed: 0, statusBroken: 0,
      });
    }
    const a = areas.get(area);
    a.beforePass += beforePass;
    a.beforeTotal += beforeTotal;
    a.afterPass += afterPass;
    a.afterTotal += afterTotal;

    if (kind === 'unchanged') continue;
    a.changed++;

    // Only meaningful for a bare status flip; for improved/regressed rows the
    // subtest delta already carries the direction.
    const direction = kind === 'status-changed' ? statusDirection(before, after) : null;
    if (direction === 'fixed') a.statusFixed++;
    else if (direction === 'broken') a.statusBroken++;

    const beforeRate = beforeTotal ? beforePass / beforeTotal : null;
    const afterRate = afterTotal ? afterPass / afterTotal : null;

    rows.push({
      test,
      area,
      kind,
      statusDirection: direction,
      before: before && { status: before.status, pass: beforePass, total: beforeTotal, message: null },
      after: after && { status: after.status, pass: afterPass, total: afterTotal, message: null },
      deltaPass: afterPass - beforePass,
      deltaTotal: afterTotal - beforeTotal,
      beforeRate,
      afterRate,
      deltaRate: beforeRate !== null && afterRate !== null ? afterRate - beforeRate : null,
    });
  }

  // ---- complete subtest evidence for every changed file ----
  const wanted = new Set(rows.map((r) => r.test));
  process.stderr.write(
    `Streaming raw reports for subtest evidence (${wanted.size} changed files; ~330MB each)...\n`,
  );
  // Sequential, not Promise.all. Each report is ~330MB and the scan between chunks
  // is synchronous, so two at once starve each other's socket — behind a proxy that
  // shows up as a mid-transfer "aborted". Sequential also halves peak memory.
  const beforeSubtests = await fetchSubtestMaps(beforeRun, wanted);
  const afterSubtests = await fetchSubtestMaps(afterRun, wanted);

  let withNames = 0;
  let found = 0;
  for (const r of rows) {
    const b = beforeSubtests.get(r.test) || null;
    const a = afterSubtests.get(r.test) || null;
    if (!b && !a) continue;
    found++;
    if (b && r.before) r.before.message = b.message;
    if (a && r.after) r.after.message = a.message;
    r.subtests = subtestDelta(b, a);
    if (r.subtests.counts.newlyPassing || r.subtests.counts.newlyFailing) withNames++;
  }
  // A silent extraction failure would hand back a diff that looks complete and has
  // quietly lost the evidence, so say what was and wasn't found.
  process.stderr.write(
    `Subtest evidence: ${found}/${rows.length} changed files located, ${withNames} with a state change.\n`,
  );
  if (found < rows.length) {
    process.stderr.write(
      `note: ${rows.length - found} changed file(s) had no raw result — reftests and skipped ` +
        `tests legitimately have none.\n`,
    );
  }

  // ---- what the vendor says shipped, cross-referenced against what moved ----
  // The only source here that runs feature -> test rather than test -> feature, which is why
  // it catches both a reading miss (RTCIceTransport.getSelectedCandidatePair(), in the diff
  // and absent from the notes) and a coverage gap (:open for <select>, FAIL 0/0 in both runs
  // so no view here can show it). Firefox only; ~4 queries, ~570KB.
  // Fetched once and shared: the changelog needs them to resolve a bug to its controlling pref,
  // and the gating check needs them for the WPT-forced prefs.
  process.stderr.write('Reading pref defaults across the release trains (searchfox)...\n');
  const prefLists = await fetchPrefLists();
  if (!prefLists.ok) {
    process.stderr.write(`  note: ${prefLists.missingTool ? 'searchfox-cli is not installed' : prefLists.error}\n`);
  } else {
    process.stderr.write(`  trains: central=${prefLists.milestones['mozilla-central']} `
      + `beta=${prefLists.milestones['mozilla-beta']} release=${prefLists.milestones['mozilla-release']}\n`);
  }

  process.stderr.write('Fetching the vendor changelog for the release...\n');
  // Tests not fully passing in the "to" run, so a changelog entry whose feature is preffed
  // off can be identified as landed-but-not-enabled rather than as missing coverage.
  const stillFailing = [];
  for (const [test, after] of afterSummary) {
    if (!after || after.total === 0 || after.pass < after.total) {
      stillFailing.push({ test, pass: after ? after.pass : 0, total: after ? after.total : 0 });
    }
  }
  const changelog = await fetchChangelog(
    netFetch, afterRun.browser_name, majorVersion(afterRun.browser_version),
    rows.filter((r) => r.kind !== 'unchanged'), stillFailing,
  );
  if (changelog.ok && prefLists.ok) {
    // A WebAssembly proposal is a binary-format change with no JS API surface, so it has no WPT
    // coverage in either direction — permanently, by design. Every test-based signal here is
    // therefore silent about it, and one real pass read that silence as "cannot verify" and
    // dropped two shipped proposals. The controlling pref is the evidence, so put it on the box.
    const matches = prefsForBugs(prefLists.lists, changelog.curated, prefLists.milestones);
    let named = 0;
    for (const bug of changelog.curated) {
      if (matches[bug.id]) { bug.prefMatch = matches[bug.id]; named++; }
    }
    process.stderr.write(`  resolved a controlling pref for ${named} of ${changelog.curated.length} bug(s).\n`);
  }
  if (!changelog.ok) {
    process.stderr.write(`note: ${changelog.unsupported ? '' : 'changelog lookup failed — '}${changelog.error}\n`);
  } else {
    const gaps = changelog.curated.filter((b) => !b.hits.length);
    process.stderr.write(
      `  ${changelog.total} bug(s) fixed for ${changelog.milestone}; ${changelog.curated.length} flagged `
        + `developer-facing, ${gaps.length} with no matching diff evidence.\n`,
    );
  }

  // ---- which of these a shipped-channel user actually has ----
  // The most-suggested comparison is beta -> nightly, which is exactly where nightly-only
  // features flood the diff: on one real 155 pass 877 of 1585 forward-moving tests were gated,
  // and the notes led with three nightly-only features presented as shipped. WPT force-enables
  // prefs per directory, so a pass means "implemented", not "available".
  process.stderr.write('Checking which features are pref-gated (searchfox)...\n');
  let prefGating = await analysePrefGating(
    rows.filter((r) => r.kind !== 'unchanged' && (r.deltaPass > 0 || r.statusDirection === 'fixed'))
      .map((r) => r.test),
    {
      prefLists: prefLists.ok ? prefLists : null,
      // The version being written about, so a repo holding an OLDER version is not allowed to
      // veto. mozilla-release lags the beta train by one, and reading its gate as the answer
      // for the beta version is what made four shipped 155 features read as nightly-only.
      targetVersion: majorVersion(afterRun.browser_version),
      onProgress: (d, n) => process.stderr.write(`  ${d}/${n} directories\r`),
    },
  );
  if (prefGating.ok) {
    prefGating = matchPrefsToTests(
      prefGating,
      rows.filter((r) => r.kind !== 'unchanged'),
      // On a beta/stable run a nightly-only pref only gates what WPT forces it for.
      { afterChannel: opts.toSpec.channel },
    );
    const gated = prefGating.gatedTests.length;
    const nightly = Object.values(prefGating.prefs).filter((x) => x.verdict === 'nightly-only').length;
    process.stderr.write(
      `  ${gated} forward-moving test(s) are gated by a pref a shipped-channel user does not `
        + `have (${nightly} nightly-only pref(s)).\n`,
    );
  } else if (prefGating.missingTool) {
    process.stderr.write('  !! searchfox-cli NOT INSTALLED — nightly-only features cannot be identified.\n');
  } else {
    process.stderr.write(`  note: pref-gating check failed (${prefGating.error})\n`);
  }

  const report = {
    generated: new Date().toISOString(),
    aligned: opts.aligned,
    clusterMin: opts.clusterMin,
    clusterRatio: opts.clusterRatio,
    subtestCoverage: { changed: rows.length, found, withNames },
    // What this comparison structurally cannot show, for JavaScript. Every other
    // blind spot here is a reading failure; this one is a hole in the data.
    jsHorizon,
    // The vendor's own list of what shipped, matched against the diff. See lib/changelog.js.
    changelog,
    // Which changed tests only pass because WPT forced a pref on. See lib/prefs.js.
    prefGating,
    before: {
      spec: opts.fromSpec.label,
      product: beforeRun.browser_name,
      channel: opts.fromSpec.channel,
      run_id: beforeRun.id,
      browser_version: beforeRun.browser_version,
      os: `${beforeRun.os_name} ${beforeRun.os_version}`,
      wpt_revision: beforeRun.revision,
      time_start: beforeRun.time_start,
      results_url: beforeRun.results_url,
      stats: summarise(beforeSummary),
    },
    after: {
      spec: opts.toSpec.label,
      product: afterRun.browser_name,
      channel: opts.toSpec.channel,
      run_id: afterRun.id,
      browser_version: afterRun.browser_version,
      os: `${afterRun.os_name} ${afterRun.os_version}`,
      wpt_revision: afterRun.revision,
      time_start: afterRun.time_start,
      results_url: afterRun.results_url,
      stats: summarise(afterSummary),
    },
    buckets,
    areas: [...areas.values()]
      .map((a) => ({
        ...a,
        beforeRate: a.beforeTotal ? a.beforePass / a.beforeTotal : null,
        afterRate: a.afterTotal ? a.afterPass / a.afterTotal : null,
        deltaPass: a.afterPass - a.beforePass,
        deltaRate: a.beforeTotal && a.afterTotal
          ? a.afterPass / a.afterTotal - a.beforePass / a.beforeTotal
          : null,
      }))
      // Status flips are the tiebreak, so a reftest-only area (all deltas 0) still
      // sorts above areas that genuinely didn't move.
      .sort((x, y) =>
        Math.abs(y.deltaPass) - Math.abs(x.deltaPass) ||
        y.statusFixed + y.statusBroken - (x.statusFixed + x.statusBroken)),
    clusters: findClusters(rows, opts.clusterMin, opts.clusterRatio),
    vocabulary: findVocabulary(rows),
    tests: rows.sort(
      (x, y) => Math.abs(y.deltaPass) - Math.abs(x.deltaPass) || x.test.localeCompare(y.test),
    ),
  };

  // ---- write the artifact ----
  fs.mkdirSync(opts.out, { recursive: true });
  const changed = report.tests.filter((r) => r.kind !== 'unchanged');

  writeAtomic(path.join(opts.out, 'diff.json'), JSON.stringify(report, null, 2));
  writeAtomic(path.join(opts.out, 'report.txt'), `${renderReport(report, {
    top: opts.top, refresh: `${artifact.cmd('wpt-prefs.js', { dir: opts.out })} --refresh`,
  }).join('\n')}\n`);
  const checklistText = `${renderChecklist(report, changed, { dir: artifact.rel(opts.out) }).join('\n')}\n`;
  writeAtomic(path.join(opts.out, 'checklist.md'), checklistText);
  // The box list as generated. checklist.md is edited in place by whoever resolves
  // it, and a whole-file rewrite can drop a line without changing the count — so the
  // set of boxes that ought to be there is recorded separately, before anyone
  // touches it, and --verify compares against it by path.
  writeAtomic(path.join(opts.out, 'boxes.json'), `${JSON.stringify(boxPaths(checklistText), null, 1)}\n`);

  process.stderr.write('Writing full-summary state (both runs, all tests)...\n');
  const stateCount = writeState(path.join(opts.out, 'state.json.gz'), beforeSummary, afterSummary);

  let sourceStats = null;
  if (opts.sources) {
    const revisionFor = revisionResolver(report);
    process.stderr.write(`Fetching test source for ${changed.length} changed files...\n`);
    sourceStats = await prefetchSources(
      path.join(opts.out, 'sources'),
      changed.map((r) => r.test),
      (t) => revisionFor(t) || 'master',
      {
        onProgress: (done, total) => process.stderr.write(`  ${done}/${total}\r`),
      },
    );
    process.stderr.write(
      `  sources: ${sourceStats.fetched} fetched, ${sourceStats.cached} already present, ` +
        `${sourceStats.failed} unavailable (generated variants and renames)\n`,
    );
  }

  // ---- what to do next ----
  // Root-relative, not cwd-relative: the Bash tool's working directory persists between
  // calls, so one stray `cd` renders this as "../../../Users/..." — correct, unusable,
  // and worse, wrong if copied from a different directory later.
  const rel = artifact.rel(opts.out);
  console.log(`Collected ${changed.length} changed test files into ${rel}/`);
  console.log('');
  console.log(`  diff.json      ${(fs.statSync(path.join(opts.out, 'diff.json')).size / 1e6).toFixed(1)}MB, complete subtest evidence`);
  console.log(`  report.txt     ranked view, directory clusters, shared vocabulary`);
  console.log(`  checklist.md   ${changed.length ? 'coverage worksheet — tick it in place' : 'empty'}`);
  console.log(`  state.json.gz  ${stateCount} tests, both runs`);
  if (sourceStats) {
    const got = sourceStats.fetched + sourceStats.cached;
    console.log(`  sources/       ${got} of ${got + sourceStats.failed} test files`);
    // `failed` was computed and then dropped from this line, under a label that read
    // like a total. 124 misses went unreported that way, and surfaced only when an
    // agent mid-analysis noticed that no test262 source would load. Grouped by
    // filename suffix, because the failures that matter come in families — a whole
    // generated-wrapper type with no mapping — and one line about a family is
    // actionable where 124 individual paths are noise.
    if (sourceStats.failed) {
      const fams = new Map();
      for (const t of sourceStats.failedPaths || []) {
        const base = t.split('/').pop().replace(/\?.*$/, '');
        const key = (base.match(/\.[^.]+\.[^.]+$/) || [base.replace(/^[^.]*/, '')])[0] || base;
        fams.set(key, (fams.get(key) || 0) + 1);
      }
      console.log(`                 !! ${sourceStats.failed} had no source at the run's revision:`);
      for (const [suffix, n] of [...fams.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)) {
        console.log(`                    ${String(n).padStart(4)} x *${suffix}`);
      }
      console.log('                 A whole suffix family here means a missing source-path');
      console.log('                 mapping, not a missing test — see toSourcePath in lib/wpt.js.');
    }
  } else console.log('  sources/       not fetched (--no-sources)');
  console.log('');
  // No path in these, and no `export D=...` either. The analysis scripts default to
  // the only collected comparison, which keeps each command a bare script
  // invocation — the form the permission allowlist can actually match. A compound
  // `export D=... && node ...` matches no rule and prompts every time.
  // Naming the artifact even though a lone comparison would be found by default: the
  // moment tmp/ holds a second one, every command that omitted it fails with "name the
  // one you mean", and these lines are printed once and copied later.
  console.log('Everything from here is local. Next:');
  console.log('');
  console.log(`  node scripts/wpt-inventory.js ${rel} --dirs      # the map`);
  console.log(`  node scripts/wpt-inventory.js ${rel}             # every file + evidence`);
  console.log(`  node scripts/wpt-resolve.js ${rel} --list        # the box paths to verdict`);
  console.log(`  node scripts/wpt-inventory.js ${rel} --verify    # gate before writing`);
  console.log('');
  // Stated here because this is the last thing read before the analysis commands
  // start, and because a pipe is both lossy and the thing that turns each of those
  // commands into a permission prompt.
  console.log('Run each as its own bare command: no "| head", no "| grep", no chaining');
  console.log('with ";" or "&&", no "export D=", no "cd". Every view pages itself and');
  console.log('says "!! PART n OF m" or "!! END" — believe that rather than filtering.');
  if (artifact.discover().length > 1) {
    console.log('');
    console.log(`  (tmp/ holds more than one comparison, so pass ${rel} to each)`);
  }
  // Printed near the end, with the other "what this diff cannot tell you" notes,
  // because it is the same kind of fact and the easiest one to forget: the tooling's
  // silence about a JS feature is indistinguishable from the feature not shipping.
  if (!jsHorizon.ok) {
    console.log('');
    console.log('NOTE: could not check how stale WPT\'s vendored test262 is, so JS coverage');
    console.log(`      gaps are UNKNOWN rather than absent (${jsHorizon.error}).`);
    console.log('      Re-collect with network access, or check MDN/Bugzilla for JS features by hand.');
  } else if (jsHorizon.missing.length || jsHorizon.revendored.length) {
    const lag = jsHorizon.lagDays === null ? '' : `, ${jsHorizon.lagDays} days behind upstream`;
    console.log('');
    console.log(`NOTE: WPT vendors test262 rather than tracking it${lag}, so this comparison`);
    console.log(`      contains NO test for ${jsHorizon.missing.length} upstream feature flag(s) — a JS feature can`);
    console.log('      have shipped and be invisible in every view here, at every pass rate.');
    console.log('      They are boxed in checklist.md and gated by --verify. Read them with:');
    console.log(`        node scripts/wpt-report.js ${rel} --section javascript`);
  }
  if (prefGating && prefGating.missingTool) {
    // Deliberately the loudest thing this command prints. Without it, every nightly-only
    // feature reads as shipped — the failure that motivated the check — and the absence of the
    // tool is invisible unless it is said here, at the end, in these terms.
    console.log('');
    console.log('!! ==================================================================');
    console.log('!! searchfox-cli IS NOT INSTALLED, AND THESE NOTES WILL BE WRONG.');
    console.log('!! ==================================================================');
    console.log('!! It is the only way to tell a shipped feature from a nightly-only one.');
    console.log('!! WPT force-enables prefs per directory, so a test passing does NOT mean a');
    console.log('!! user has the feature. On one real beta->nightly diff, 877 of 1585');
    console.log('!! forward-moving tests were gated, and three headline "features" were');
    console.log('!! nightly-only. You cannot tell which, from this artifact, without it.');
    console.log('!!');
    console.log('!!   cargo install searchfox-cli      (cargo-binstall is a separate tool and');
    console.log('!!                                     is often not present — this always works)');
    console.log('!!   node scripts/wpt-prefs.js --refresh    then re-read the inventory');
    console.log('!!');
    console.log('!! Until then: say in the notes that pref state is UNVERIFIED, and do not');
    console.log('!! present anything as available to users.');
    console.log('');
  }
  if (report.before.wpt_revision !== report.after.wpt_revision) {
    // Quantified, because "some of this diff" is unactionable and the real figure is
    // large enough to change how the worksheet is read: on one release-to-release
    // comparison it was 342 of 909 changed files, 38%.
    const churnFiles = changed.filter((r) => r.kind === 'added' || r.kind === 'removed').length;
    const pct = changed.length ? Math.round((churnFiles / changed.length) * 100) : 0;
    console.log('');
    console.log(`NOTE: the runs are on different WPT revisions (${report.before.wpt_revision} -> `
      + `${report.after.wpt_revision}),`);
    console.log(`      so ${churnFiles} of ${changed.length} changed files (${pct}%) exist in only one run —`);
    console.log('      test-suite churn, not browser change.');
    console.log('      These are already kept out of the file checklist, and directories made');
    console.log('      up entirely of them arrive pre-resolved. What is left still needs reading:');
    console.log('      a mixed directory can hold both churn and a real fix.');
    if (report.before.product === report.after.product
      && (report.before.browser_version || '') !== (report.after.browser_version || '')) {
      // Worth saying plainly, because --aligned looks like the answer and is not.
      console.log('      --aligned CANNOT help here: two browser versions are never tested at the');
      console.log('      same WPT revision, so no aligned pair exists for a version comparison.');
    } else {
      console.log('      --aligned removes it, where both sides are current channels.');
    }
  }
}

main().catch((err) => {
  console.error(String(err && err.stack ? err.stack : err));
  process.exit(1);
});
