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
is news. A count is a way to find the story, never the story.

**These notes feed MDN, so they must be primary-sourced.** Evidence is WPT results and
test source, Bugzilla, and Gecko source (searchfox). Never take claims, wording or
examples from MDN, browser-compat-data, blogs or other release notes — that is circular,
and it is exactly the content these notes exist to check.

## Ground rules

- **Run from the repo root and pass the artifact directory first** (`tmp/<a>-vs-<b>`).
  Scripts default to the only artifact in `tmp/` and refuse to guess when there are
  several. Examples below omit it.
- **Never shorten script output with `head`, `tail`, `grep`, `sed` or a line-ranged read
  of a redirect.** Every view pages at block boundaries and says `!! PART n OF m` or
  `!! END — all N shown`; narrow by meaning with `--part`, `--include` (path prefix),
  `--grep` (path substring, additive, reaches `?query` variants), `--only`, `--match`,
  `--section`. Every shell filter used on a real pass silently lost a finding: `tail -35`
  hid 12 of 24 new `RTCTransportStats` subtests; `grep 'FAIL -> PASS'` missed `NOTRUN`
  and `(new)` transitions.
- **Batch and parallelise.** Issue independent commands in one turn; `wpt-subtests.js`
  takes many paths. Use subagents for large inventories (step 2).
- **`--verify` exiting 1 is the gate working**, not a crash.
- **Don't edit this skill mid-pass.** Note what a run suggests; apply it afterwards.

## Step 1: Collect

```bash
pnpm install                         # once; undici gives proxy-aware fetch
node scripts/wpt-runs.js             # what's on wpt.fyi; prints collect commands
node scripts/wpt-runs.js firefox --channel stable --max-count 40   # reach further back
```

Then one command does all the network work (a minute or two):

```bash
node scripts/wpt-collect.js --from firefox@beta@156 --to firefox@beta@157    # "Firefox 157" notes
node scripts/wpt-collect.js --from firefox@stable@156 --to firefox@stable@157
node scripts/wpt-collect.js --from firefox@beta --to firefox@nightly         # what's coming
```

Specs are `product[@channel][@version]` (`stable`/`beta`/`experimental`, aliases
`release`/`nightly`). **Pin versions for release notes**, keeping the channel — nightly
runs outnumber stable ~50:1, so an unlabelled version search never reaches back far
enough. `--aligned` forces one WPT revision (not with pinned versions). Runs with under
10,000 files are skipped as partial; if a diff claims nearly everything was added or
removed, suspect that.

The collector prints any JavaScript features WPT cannot see (step 2d). `tmp/` and
`release-notes/` are gitignored; never commit artifacts.

| In `tmp/<a>-vs-<b>/` | |
| --- | --- |
| `diff.json` | every changed test with complete subtest evidence, changelog, pref gating, JS horizon |
| `checklist.md` | the worksheet — resolve with `wpt-resolve.js`, never by hand-editing or rewriting |
| `state.json.gz` | both full summaries (~120k tests), for `wpt-state.js` |
| `sources/` | each changed test's source at the revision its run tested |
| `report.txt` / `boxes.json` | ranked view / box list for `--verify` |

| Kind | Meaning |
| --- | --- |
| `newly-running` | Was `ERROR`/`CRASH`/`TIMEOUT`/`NOTRUN`, now runs. **Strongest ship signal** — the API was absent. |
| `improved` / `regressed` | More / fewer subtests pass |
| `newly-broken` | Now errors, crashes or times out |
| `added` / `removed` | Test exists on one side only — WPT churn |
| `status-changed` | Harness status flipped, no subtest change — mostly reftests, i.e. rendering |
| `subtests-changed` | Total changed, pass count didn't |

## Step 2: Resolve the whole worksheet

**There is no delta below which a change is ignorable.** `webkit-pseudo-element.html`
`+1` and `select-parsing.html` `+7` were both shipped features dismissed next to a `+664`.
So the inventory lists every changed file alphabetically, unranked, and `checklist.md`
has a box for every directory and every file worth a question. Nothing is excluded and
there is no flag to exclude anything (a `/third_party` default once hid the whole
`Intl.Locale` info proposal).

```bash
node scripts/wpt-inventory.js --dirs          # the map, and the part count
node scripts/wpt-inventory.js --part 1        # ...through the last part
node scripts/wpt-inventory.js --include /css/css-ui
```

**If the inventory is more than ~4 parts, fan out** (below). Otherwise read it inline.

The worksheet has four kinds of box; all must be resolved:

1. `[ ]` directories (churn-only ones arrive resolved). **Ticking a directory does not
   tick the files in it** — a directory verdict once absorbed `SVGTextPathElement.side`.
2. `( )` / `(?)` files: every `*done*` file, and every forward-moving file whose evidence
   names nothing. `(?)` means read the source (`wpt-fetch-tests.js <path> --head 0`).
   `[N variants]` folds `?class=` variants and `.any.*` globals into one question;
   variants that moved *differently* stay separate, because that is a flake signal.
3. `[ ] bug:<id>` — Firefox changelog bugs (step 2b).
4. `[ ] test262-feature:<flag>` — JS features with no test on either side (step 2d).

**Verdicts are a closed set**, applied as data:

```
written up: <the feature, as named in the notes>
regression: <what broke>
explained: same feature as <another box's path or written-up text>
not a feature: <churn / flake / infra / nightly-only (pref) — and why>
```

```bash
node scripts/wpt-resolve.js --list                 # open keys, exact
# write {"<key>": "<verdict>", ...} to tmp/verdicts-<n>.json with the Write tool
node scripts/wpt-resolve.js tmp/verdicts-<n>.json  # apply; an unmatched key writes nothing
node scripts/wpt-resolve.js tmp/fix.json --revise  # replace verdicts later evidence overturned
node scripts/wpt-inventory.js --verify             # exit 1 until every box has a real verdict
```

`--verify` rejects non-answers ("see notes"), `explained:` that names nothing findable,
missing boxes, and `not a feature:` on an enablement bug unless it cites a pref default or
source path. `written up:` boxes are later checked against the notes' links (step 6), so
use `explained:` when another box carries the evidence.

**Verdict every line before writing prose.** "Worth a look" is not resolved.

### Fanning out large inventories

A beta-vs-nightly inventory runs to 10+ parts (~70k+ tokens); reading it in one context
is slow and crowds out the drill-in. Split it across parallel subagents instead:

1. Get the part count from `--dirs`. Give each subagent 2–4 consecutive parts.
2. Launch them **in one message** (general-purpose agents). Each prompt: "Follow
   `.claude/skills/wpt-release-notes/reader.md`. Artifact `<art>`, parts `<a>`–`<b>`,
   write verdicts to `tmp/verdicts-<slug>-p<a>.json`." The brief covers reading, causes,
   verdicts, `--dry-run` validation and the report format. `--part N --keys` gives each
   reader exactly its keys, and the parts tile the worksheet with no overlap.
3. While they run, do steps 2b–2d yourself: the `bug:` and `test262-feature:` boxes are
   not in any part.
4. Apply the readers' files **one at a time** with `wpt-resolve.js`, then `--verify`.
   Their findings, with links, are your raw material for steps 3–6. Re-check anything
   headed for a headline yourself (step 5's last trap).

### Signals while reading

- **`*done*`** — every remaining failure cleared: the strongest ship signal, regardless
  of delta. Not a filter, though: `getAnimations.html` stopped at 33/34 (`::part()`).
- **`(NEW SUBTEST)` / `<- ALL NEW SUBTESTS, no flip`** — passing on arrival is not a fix.
  `releaseActions` keyup ordering was written up from a `1/1 -> 2/2` that was pure churn.
  `newly-running` is exempt: every subtest is necessarily new there.
- **Reftests** (`FAIL 0/0 -> PASS 0/0`) are invisible to any subtest ranking. One stable→beta
  diff had 140 newly passing and a `css-transforms` regression cluster. Group them by
  directory and say what the directory covers.
- **`third_party/test262`** is where JS and `Intl` features live. Scan it for
  proposal-shaped directories (`intl402/Locale/prototype/getTimeZones`).
- Two ranked sections find cross-directory links the alphabetical view can't:
  `wpt-report.js --section clusters` (the `<select>` work also moved 28 files in
  `/html/syntax/parsing`) and `--section vocabulary` (`field-sizing` across four areas).
  Hints only; the inventory is the coverage guarantee.

## Step 2b: Firefox changelog (feature → test)

The collector pulls everything `FIXED` in the release's milestone and boxes: bugs with
`dev-doc-needed`/`dev-doc-complete`, and **`Core/*` bugs whose title is an enablement**
(`Ship`/`Enable`/`Set`/`Let …`, `by default`, `for all users`, `on release`, `ride the
trains`) — the only route to things WPT can never test (QUIC v2, Happy Eyeballs v3,
WebAssembly proposals).

```bash
node scripts/wpt-bugs.js               # boxed bugs, gaps first
node scripts/wpt-bugs.js --census      # every component
node scripts/wpt-bugs.js --component Layout
node scripts/wpt-bugs.js --grep <word>
```

| On the box | Means |
| --- | --- |
| `in the diff (N file(s))` | Evidence is here. If it isn't in your notes, you missed it. |
| `in the diff, but behind pref / for nightly` | Landed, not on for users. |
| `not in the diff` | Preffed off, no WPT coverage, or vocabulary missed — the box lists all three. |
| `weak match only (N)` | A generic word matched. A lead, not evidence. |
| `NOT CHECKED` | No usable token in the summary. Not "absent". |

**`FIXED` means landed, not enabled.** `Implement X` is routinely fixed releases before
`Ship X`. Each box carries its controlling pref per train; read that before verdicting,
including its train note — when mozilla-beta is still on the previous version, its value
describes that version, not this one.
**A pref flip IS the shipping event** — never discount `Let X ride the trains` as "just
a pref flip". **No tests never disqualifies** an enablement box; `not a feature: no tests`
once lost two shipped wasm proposals.

## Step 2c: Pref gating — nightly-only is not news

WPT force-enables prefs (`testing/web-platform/meta/<dir>/__dir__.ini`), so **a passing
test means implemented, not available**. The collector resolves each pref in
`StaticPrefList.yaml` across mozilla-central/-beta/-release (via `searchfox-cli`) and
marks the directory:

| Marker | Do |
| --- | --- |
| *(none)* | Write it up normally. |
| `NIGHTLY-ONLY` / `OFF by default everywhere` | Discount: `not a feature: nightly-only (<pref>)`. These rows arrive folded; `--gated-detail` unfolds them. |
| `on by default on SOME platforms only` | **Not a discount.** Write it up, name the platforms, check sibling prefs. |
| `channel-dependent` / `unclear` / `pref not found` | A lead. Check by hand; don't present as available. |

The pref→directory match is a lead (whole-segment path matching). On a beta or stable run it
also requires WPT to force the pref above the test. Confirm it fits before discounting
something that looks real. `mozilla-release` lags one version, so
`central=true beta=true release=@IS_NIGHTLY_BUILD@` means **flipped this cycle, i.e.
shipped** — the tool handles this; if checking by hand, read `mozilla-beta`.

Nightly-only features go in the notes only when asked, in a clearly labelled
"Experimental features" section naming the pref. And **gated ≠ invisible**: a feature
with no WPT files has no gated files either; no tests is a reason to find the pref.

```bash
node scripts/wpt-prefs.js              # every pref, per train
node scripts/wpt-prefs.js --gated
cargo install searchfox-cli && node scripts/wpt-prefs.js --refresh   # if missing or outdated
```

Without `searchfox-cli`, say in the notes that pref state is unverified.

## Step 2d: The test262 horizon

WPT vendors test262, so JS features newer than the snapshot have **no test in either
run** — reading cannot find them (Firefox 154 shipped Iterator Chunking, Includes and Join
into a 117-day-old snapshot; every tool correctly found nothing). The collector measures
the gap and boxes each flag **with the answer already on it**, from Bugzilla's
`cf_status_firefox<N>` and test262.fyi. Transcribe it. **Never re-check by searching a
bug tracker for the flag name** — `quicksearch=iterator-chunking` returns nothing for a
shipped feature, and a pass that did this ruled out all three.

| On the box | Means |
| --- | --- |
| `SHIPPED in <N>` | Write it up. |
| `shipped before <N>` / `shipped, but not in <N>` | Not news / check attribution. |
| `not on by default in <N>` / `changed in <N>, not enabled` / `not shipped` | Not available. |
| `test262 needs experimental options` | Flag-gated even in nightly. |
| `NOT FOUND, so UNKNOWN` | Wording missed. **Not a "no"** — weigh the `Ship …` list and test262.fyi numbers. |
| `no test262 tests exist yet` | Nothing can measure it. |

A snapshot that changed *between* the runs makes new proposal tests `added`; boxes saying
`tests are NEW in the after run` are leads, not churn. `node scripts/wpt-js-gaps.js
--stored` shows the answers and upstream sample tests offline (Chrome uses Chrome
Platform Status; Safari has no machine-readable source, so its boxes are UNKNOWN).

## Step 3: Find the cause — read the subtest messages

Mandatory for every item in the notes. Local and cheap.

```bash
node scripts/wpt-subtests.js /path/one.html /path/two.html     # batch
node scripts/wpt-subtests.js --grep supported-stats            # ?query variants
node scripts/wpt-subtests.js <path> --only newly-passing       # or newly-failing, still-failing
node scripts/wpt-subtests.js <path> --match 0%                 # filter names+messages
```

Each file opens with its **evidence links** (`wpt.fyi :` pinned to both runs, `source :`
at the tested revision), then a **synopsis** of the dominant messages with an unabridged
example, then every changed subtest with the message from the failing side.

- **One message dominating the fixes = one bug.** `getComputedTiming()` 26/41 → 41/41 was
  one missing `startTime`, not 15 fixes. Say so, with the example.
- **One message dominating what still fails = one limitation** — the other half of an
  honest note (`color-mix` 0%-sum mixes parse but still compute to transparent).
- **Account for every changed subtest.** `supported-stats` was a new stats type *and* a
  property spreading to four types; reporting one understated it.
- **The messages are your vocabulary**: real property names, methods, values.
- **`"Foo 2"` is the third `test()` block.** `wpt-fetch-tests.js <path> --blocks` maps names
  to blocks (`SVGTextPathElement 2` was `side`, not `spacing`).
- **Count subtests, not IDL members.** The IDL says what exists; only subtests say what is reported.
- **Added + removed subtests at the *same* WPT revision are a behaviour change** — the
  expected value is in the name (`text-decoration-inset: auto` computing to `NaN`). At
  *different* revisions, a newly-passing new subtest is churn.
- **A matching name is not evidence** — at directory, file, interface or method level. The
  question is whether the *assertion messages* describe this behaviour (`perform_actions`
  moving was an inline-block coordinate fix, not the changelog's action finalization).
  When they describe something else, you've found a different change; report it under its
  own name.

## Step 4: Examples come from the tests

**Never invent API syntax.** Copy from the cached source, pinned to the tested revision:

```bash
node scripts/wpt-fetch-tests.js /css/css-values/progress-computed.html --head 80
node scripts/wpt-fetch-tests.js --area /webtransport --top 3
```

`.any.*.html` resolves to its `.any.js` generator. For `test262-feature:` boxes (no local
test), copy from the upstream sample in `wpt-js-gaps.js --stored` and say it is
upstream-derived.

## Step 5: Traps

- **N subtests ≠ N fixes** (step 3).
- **A rising denominator can lower an area's rate while support improved** (`ERROR 0/0` →
  205/325). Use absolute deltas.
- **Uniform failure across a suite is infrastructure** (all `encrypted-media/drm-*` timing
  out). Label it suspect.
- **A dramatic rate can rest on a few files** (`jpegxl` is mostly reftests). Count files.
- **Different WPT revisions mean churn**; single-subtest deltas need `--aligned` to trust.
- **The machine can differ.** Autodetect prefs (`dom.w3c_touch_events.enabled`) make results
  depend on runner hardware. A cluster with no pref flip, no test change and no bug is
  suspect — say what moved, not that a feature arrived.
- **One feature moves several areas** — group by feature, not directory.
- **`tentative` means the spec is unstable.** Say so.
- **Before writing any fix up, confirm the denominator held and the globals agree:**
  `wpt-state.js --grep <file-stem>` shows every variant in both runs. `Cache.addAll()` with
  `Vary` was written up from the window global while the worker global moved the other
  way; the worksheet recorded the caveat and the prose dropped it.
- **Before writing up a feature as shipped, ask what still fails:**
  `wpt-state.js --grep <feature> --only failing-after`. `text-box-trim` passed 132/143, and
  six of the 11 failures were `-line-clamp-*` — a caveat developers need.

## Step 6: Write the notes

**Gate first:** `node scripts/wpt-inventory.js --verify` must pass.

Write to `release-notes/<browser>-<version>.md` (or `firefox-nightly-vs-beta.md`).
Structure like MDN's Firefox release notes, omitting empty sections:

> HTML · CSS · JavaScript · SVG · MathML · HTTP · Security · APIs (DOM, Media/WebRTC, …) ·
> WebAssembly · WebDriver conformance · Developer tools · WebExtensions · Regressions ·
> Experimental features (only if asked) · Not verifiable here · Method and scope

Within each, biggest developer impact first:

- **A heading per feature**, named as developers know it ("Scroll-driven animations"), with
  a plain description of what it enables.
- **A code example** copied from the tests, for anything developers can now use.
- **What specifically works and what doesn't** — methods, values, keywords from the subtest
  names; the still-failing limitation from step 5.
- **Fixes**: what was broken, in the assertion's terms ("`getComputedTiming().startTime`
  returned `undefined`"), and what works now.
- **Regressions** by developer impact, security first; probable infrastructure separately.
- **Quote both sides of every fraction** ("28/45 → 44/45"), as supporting evidence only.
  Quote variants together, or check they agree.
- **Carry every verdict's caveat into the prose.**
- **Name a feature for every entry.** "+1 `some-file.html`" is an unresolved box copied
  into prose, not a finding; two features were lost that way in one release.

**Every finding links to its evidence** — that is what makes the notes usable by MDN
writers:

- **Tests:** the `wpt.fyi :` and `source :` links from `wpt-subtests.js`, copied verbatim
  (pinned to the two runs and the tested revision; never `?product=…` or `master`).
- **Bugs:** `https://bugzilla.mozilla.org/show_bug.cgi?id=<id>` (`wpt-bugs.js` prints them).
- **Pref flips and no-WPT features:** the bug, plus a searchfox link to the pref or source
  (`https://searchfox.org/mozilla-beta/search?q=<pref>&path=StaticPrefList.yaml`).
- In catch-all lists (other fixes, crash fixes, regressions), every bullet needs its own link.

Then gate the notes:

```bash
node scripts/wpt-check-notes.js release-notes/firefox-157.md
```

It fails on a feature section or catch-all bullet with no evidence link, a wpt.fyi or WPT
source link to a path in neither run, and any `written up:`/`regression:` box the notes
never link to (by test path at or under the box, or by bug). It warns on unpinned links
and on bugs outside the release's milestone. Fix every error.

**State the scope.** The notes cover what WPT tests plus what the changelog surfaces
(dev-doc bugs and enablement titles). Name what falls outside both: features that shipped
with no flip, untitled internals changes, and the no-coverage categories below. The
method section gives both runs (versions, run IDs, WPT revisions) and the churn caveat.

## Checking a specific claim

"Is *this* in the release?" Search subtest names, paths and cached source, then confirm
via the messages:

```bash
node scripts/wpt-grep.js pseudoElement
node scripts/wpt-grep.js :muted --include /css/selectors
node scripts/wpt-state.js --grep sound-state          # does a test exist at all?
node scripts/wpt-state.js /css/selectors/media/sound-state.html
```

| Finding | Report |
| --- | --- |
| Tests moved, messages describe the claim | Confirmed — quote message and link. |
| Tests moved, messages describe something else | A *different* change; report both. |
| Test exists, unchanged in both runs | Not in this diff; check absolute state before "not shipped". |
| No test, JS/`Intl` feature | Check `wpt-js-gaps.js` — past the snapshot ≠ untested. |
| No test at all | No WPT coverage; check `wpt-bugs.js --grep` before "didn't ship". |

When someone says a change is missing, assume they're right until the data says otherwise.

## No WPT coverage, by design

**WebAssembly proposals** (binary format, no JS API), engine internals below the JS API,
network-protocol defaults (QUIC/HTTP3), DevTools, WebExtensions, rendering fixes with no
reftest, and anything newer than the test262 snapshot. Here absence of tests is evidence of
nothing; the pref and source are the evidence:

```bash
searchfox-cli -q <feature words> -p StaticPrefList.yaml
searchfox-cli --get-file js/src/wasm/WasmFeatures.h
searchfox-cli -q <feature> -p js/moz.configure        # --disable-X means on by default
```

`js/src/jit-test/tests/wasm/spec/<proposal>/` existing means implemented. Say "no
coverage", never "didn't ship".

## Changing this skill

Change it rarely, and only for fundamental errors (a step skipped, a signal never looked
at, something reported as verified that wasn't) — not for a judgment call that went the
other way. **A miss a tool can guard belongs in `scripts/selftest.js`, not here**; every
line here is charged against every run. Run `node scripts/selftest.js` after changing any
script.

## Reference

- wpt.fyi API: https://github.com/web-platform-tests/wpt.fyi/blob/main/api/README.md —
  `/api/runs` takes channels via `label`, not `product=firefox@beta`.
- Results for two runs: `https://wpt.fyi/results/<path>?run_id=<a>&run_id=<b>` (a `?query`
  variant is encoded into the path as `%3F…`; `lib/links.js` does this).
- Firefox shipped-in-release query: `/rest/bug?f1=cf_status_firefox<N>&o1=equals&v1=fixed&f2=short_desc&o2=substring&v2=Ship`
- test262: vendored revision in `third_party/test262/vendored.toml` at the WPT revision;
  feature flags in tc39/test262 `features.txt`; per-engine results at `data.test262.fyi`.
