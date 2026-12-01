---
name: wpt-release-notes
description: Generate developer-facing release notes (primarily Firefox, e.g. for MDN) by diffing web-platform-tests results between two browser builds on wpt.fyi and cross-checking Mozilla's Bugzilla changelog and pref defaults. Use when asked what changed between browser versions/channels, what features a browser newly supports, or to write release notes / "what's new for developers" from WPT data.
---

# WPT release notes

Turn wpt.fyi results into release notes that tell web developers what they can now do,
with every claim linked to its evidence. The scripts produce the data; you name the
*features* and write *accurate* examples.

**Developers care about features and fixed bugs, not pass rates.** "fetch improved 0.4%"
and "Compression Dictionary Transport now works" can be the same fact; only the second
is news.

**These notes feed MDN, so they must be primary-sourced.** Evidence is WPT results and
test source, Bugzilla, and Gecko source (searchfox). Never take claims, wording or
examples from MDN, browser-compat-data, blogs or other release notes: that is circular,
and it is exactly the content these notes exist to check.

Run everything from the repo root, passing the artifact directory (`tmp/<a>-vs-<b>`)
first; examples below omit it. Every script takes `--help`. Every view pages itself
(`!! PART n OF m` / `!! END`), so don't truncate output with shell filters.
[reading.md](reading.md) covers how to read rows, find causes, avoid traps and write
verdicts. Read it before step 2.

## Step 1: Collect

```bash
pnpm install                      # once
node scripts/wpt-runs.js          # what's on wpt.fyi, with ready-made collect commands
node scripts/wpt-collect.js --from firefox@beta@161 --to firefox@beta@162   # "Firefox 162" notes
node scripts/wpt-collect.js --from firefox@beta --to firefox@nightly        # what's coming
```

**Pin versions for release notes and keep the channel**: nightly runs outnumber stable
~50:1, so an unlabelled version search never reaches back far enough. Runs under 10,000
files are skipped as partial; if a diff claims nearly everything was added or removed,
suspect that. The collector needs `searchfox-cli` for pref gating (`cargo install
searchfox-cli`); without it, say in the notes that pref state is unverified.

## Step 2: Resolve the whole worksheet

`checklist.md` has a box for every question the diff raises. **There is no delta below
which a change is ignorable**, and no flag to exclude anything. Box kinds:

- `[ ] /dir`: directories with movement that no file box covers.
- `( ) /file`, `(?) /file`: every `*done*` file, and every forward-moving file whose evidence
  names nothing (`(?)`: read its source). A directory verdict doesn't cover these.
- `( ) reftests:/dir`: the passing reftests in one directory, listed under the box.
- `[ ] bug:<id>`: Firefox changelog bugs (step 3).
- `[ ] test262-feature:<flag>`: JS features with no test on either side (step 5).

Apply verdicts as data, never by editing `checklist.md`:

```bash
node scripts/wpt-resolve.js --list                  # open keys, exact
node scripts/wpt-resolve.js tmp/verdicts-<n>.json   # apply {"<key>": "<verdict>"}; any bad key or verdict writes nothing
node scripts/wpt-resolve.js tmp/fix.json --revise   # overturn a verdict later evidence contradicts
node scripts/wpt-inventory.js --verify              # the gate: exits 1 until every box has a real verdict
```

**Small inventories** (`wpt-inventory.js --dirs` reports ≤4 parts): read them inline with
`wpt-inventory.js --part N`.

**Larger ones: run the `wpt-read-inventory` workflow.** This skill opts you in to it.

```
Workflow({ name: 'wpt-read-inventory', args: { artifact: 'tmp/<a>-vs-<b>', parts: <N>, slug: '<version>' } })
```

It runs parallel readers (each following [reader.md](reader.md)), applies their verdict
files one at a time, mops up anything left open, and has independent agents try to refute
every finding. It returns findings with links and checked caveats, unsettled leads, and the
open `bug:`/`test262-feature:` keys. While it runs, do steps 3–5 and write those verdicts to
a file, but **apply it only after the workflow returns**: two writers on `checklist.md` race.
Treat a finding whose check came back `holds: false` as unresolved until you've looked.

Two ranked views find cross-directory links the alphabetical inventory can't:
`wpt-report.js --section clusters` and `--section vocabulary`. Hints only.

## Step 3: The Firefox changelog

The collector pulls everything `FIXED` in the release's milestone and boxes bugs with
`dev-doc-needed`/`dev-doc-complete`, plus `Core/*` bugs whose title is an enablement
(`Ship`/`Enable`/`Let … ride the trains`/`by default`). This is the only route to things WPT
can't test (QUIC v2, WebAssembly proposals).

```bash
node scripts/wpt-bugs.js               # boxed bugs, gaps first, with each one's pref per train
node scripts/wpt-bugs.js --grep <word> # or --census, --component Layout
```

- **`FIXED` means landed, not enabled.** `Implement X` is routinely fixed releases before
  `Ship X`. Read the controlling pref on the box before verdicting.
- **A pref flip IS the shipping event.** Never discount one as "just a pref flip".
- **No tests never disqualifies an enablement bug.** `not a feature:` on one must cite the
  pref default or a source path; the gate enforces this.
- `in the diff (N files)` means the evidence is here: if it isn't in your notes, you missed it.
  `weak match only` is a lead. `NOT CHECKED` is not "absent".

## Step 4: Pref gating: nightly-only is not news

WPT force-enables prefs per directory, so **a passing test means implemented, not
available**. The collector resolves each pref in `StaticPrefList.yaml` across
mozilla-central/-beta/-release and marks the affected rows.

- `NIGHTLY-ONLY` / `OFF by default everywhere`: discount as `not a feature: nightly-only
  (<pref>)`, **after confirming the tests are about that pref**.
- **`mozilla-release` lags one version.** `central=true beta=true release=@IS_NIGHTLY_BUILD@`
  means **flipped this cycle, i.e. shipped**. The tool handles this; if checking by hand,
  read the repo that holds the target version.
- Nightly-only features go in the notes only when asked, in a labelled "Experimental
  features" section naming the pref.

```bash
node scripts/wpt-prefs.js [--gated]    # every pref, per train
node scripts/wpt-prefs.js --refresh    # re-resolve (needs searchfox-cli)
```

## Step 5: The test262 horizon

WPT vendors test262, so JS features newer than the snapshot have **no test in either
run** and reading can't find them. (Firefox 154 shipped three Iterator proposals into a
117-day-old snapshot; every tool correctly found nothing.) The collector boxes each missing
flag **with the answer already on it**, from Bugzilla's `cf_status_firefox<N>` and
test262.fyi. Transcribe it. **Don't re-check by searching Bugzilla for the flag name**:
`quicksearch=iterator-chunking` returns nothing for a shipped feature.

`SHIPPED in <N>` means write it up. `NOT FOUND, so UNKNOWN` is not a "no": weigh the `Ship …`
bug list and the test262.fyi numbers. Boxes marked `tests are NEW in the after run` are leads,
not churn. `wpt-js-gaps.js --stored` shows the answers and upstream sample tests.

## Step 6: Write the notes

**Gate first:** `wpt-inventory.js --verify` must pass. Then, for every item, find the cause
in the assertion messages (reading.md) if a reader hasn't already, and check what still fails.

Draft `release-notes/<browser>-<version>.src.md` using **short references, never typed URLs**:

| Write | Expands to |
| --- | --- |
| `{L:/css/foo/bar.html}` | `` `bar.html`: [wpt.fyi](…pinned to both runs), [source](…at the tested revision) `` |
| `{L:/css/foo}` | the same, for a directory |
| `{B:2088945}` | `[bug 2088945](https://bugzilla.mozilla.org/…)` |
| `{P:dom.foo.enabled}` | `` [`dom.foo.enabled`](searchfox StaticPrefList.yaml, the target version's repo) `` |

```bash
node scripts/wpt-check-notes.js release-notes/firefox-162.src.md   # writes firefox-162.md, then checks it
```

It fails on a reference to a path in neither run, a feature section or catch-all bullet with
no evidence link, and any `written up:`/`regression:` box the notes never link to. Fix every
error.

Structure like MDN's Firefox release notes, omitting empty sections:

> HTML · CSS · JavaScript · SVG · MathML · HTTP · Security · APIs (DOM, Media/WebRTC, …) ·
> WebAssembly · WebDriver conformance · Developer tools · WebExtensions · Regressions ·
> Experimental features (only if asked) · Not verifiable here · Method and scope

Within each section, biggest developer impact first:

- **A heading per feature**, named as developers know it, with what it enables.
- **A code example copied from the tests** (`wpt-fetch-tests.js <path> --head 80`) for
  anything developers can now use. Never invent syntax. For `test262-feature:` boxes, use the
  upstream sample from `wpt-js-gaps.js --stored` and say it is upstream-derived.
- **What works and what doesn't**: methods, values and keywords from the subtest names, and the
  still-failing limitation.
- **Fixes** in the assertion's terms ("`getComputedTiming().startTime` returned `undefined`").
- **Regressions** by developer impact, security first; probable infrastructure separately.
- **Fractions ("28/45 → 44/45") as supporting evidence only.** Quote variants together.
- **Carry every verdict's caveat into the prose.** Name a feature for every entry; "+1
  `some-file.html`" is an unresolved box copied into prose.
- In catch-all lists (other fixes, crash fixes, regressions), every bullet needs its own reference.

**State the scope.** The notes cover what WPT tests plus what the changelog surfaces. Name
what falls outside both. The method section gives both runs (versions, run IDs, WPT
revisions) and the churn caveat.

## Checking a specific claim

"Is *this* in the release?" Search subtest names, paths and cached source, then confirm via
the messages. `wpt-state.js` answers for any test in either run, changed or not.

```bash
node scripts/wpt-grep.js pseudoElement [--include /css/selectors]
node scripts/wpt-state.js --grep sound-state      # does a test exist at all? what state in each run?
```

| Finding | Report |
| --- | --- |
| Tests moved, messages describe the claim | Confirmed: quote the message and link. |
| Tests moved, messages describe something else | A *different* change; report both. |
| Test exists, unchanged in both runs | Not in this diff; give its state before saying "not shipped". |
| No test, JS/`Intl` feature | Check `wpt-js-gaps.js`: past the snapshot ≠ untested. |
| No test at all | No WPT coverage; check `wpt-bugs.js --grep` before "didn't ship". |

When someone says a change is missing, assume they're right until the data says otherwise.

## No WPT coverage, by design

WebAssembly proposals, engine internals, network-protocol defaults (QUIC/HTTP3), DevTools,
WebExtensions, rendering fixes with no reftest, and anything past the test262 snapshot.
Here absence of tests is evidence of nothing; the pref and source are the evidence:

```bash
searchfox-cli -q <feature words> -p StaticPrefList.yaml
searchfox-cli --get-file js/src/wasm/WasmFeatures.h
searchfox-cli -q <feature> -p js/moz.configure        # --disable-X means on by default
```

`js/src/jit-test/tests/wasm/spec/<proposal>/` existing means implemented. Say "no
coverage", never "didn't ship".

## Changing this skill

Change it only for fundamental errors (a step skipped, a signal never looked at, something
reported as verified that wasn't), not for a judgment call that went the other way, and not
mid-pass. **A miss a tool can guard belongs in `scripts/selftest.js`, not here**; every line
here costs every run. Run `node scripts/selftest.js` after changing any script.

## Reference

- wpt.fyi API: https://github.com/web-platform-tests/wpt.fyi/blob/main/api/README.md.
  `/api/runs` takes channels via `label`, not `product=firefox@beta`.
- Firefox shipped-in-release query: `/rest/bug?f1=cf_status_firefox<N>&o1=equals&v1=fixed&f2=short_desc&o2=substring&v2=Ship`
- test262: vendored revision in `third_party/test262/vendored.toml`; feature flags in tc39/test262
  `features.txt`; per-engine results at `data.test262.fyi`.
