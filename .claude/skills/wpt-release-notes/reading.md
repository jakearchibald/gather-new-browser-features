# Reading the evidence

Shared by the orchestrator and the inventory readers. Every command takes the artifact
directory (`tmp/<a>-vs-<b>`) as its first argument and runs from the repository root.

## What the rows mean

| Kind | Meaning |
| --- | --- |
| `newly-running` | Was `ERROR`/`CRASH`/`TIMEOUT`/`NOTRUN`, now runs. **Strongest ship signal**: the API was absent. |
| `improved` / `regressed` | More / fewer subtests pass |
| `newly-broken` | Now errors, crashes or times out |
| `added` / `removed` | Test exists on one side only: WPT churn |
| `status-changed` | Harness status flipped with no subtest change: mostly reftests, i.e. rendering |
| `subtests-changed` | Total changed, pass count didn't |

- **Subtest count is not importance.** A `+1` has been a shipped feature more than once
  (`-webkit-` pseudo-elements parsing, `SVGTextPathElement.side`). Read every row.
- `+`/`-` lines under a row are the subtest names that changed state: the feature
  vocabulary. Filenames often name a type rather than the behaviour.
- `*done*`: every remaining failure cleared. A file need not reach 100% to be a feature
  (`getAnimations.html` stopped at 33/34 because of `::part()`).
- `(NEW SUBTEST)` / `<- ALL NEW SUBTESTS, no flip`: the subtest didn't exist before, so
  passing on arrival is **not a fix**. The tell is the denominator rising with the
  numerator. (`newly-running` is exempt: every subtest is necessarily new there.)
- Reftests (`FAIL 0/0 -> PASS 0/0`) have no messages. Say what the directory covers.
- `third_party/test262` is where JavaScript and `Intl` features live. One assertion per
  file, so dozens of `0/1 -> 1/1` under one proposal directory is a clean ship signal.
- Pref markers (`[NIGHTLY-ONLY: pref]`, `[OFF by default everywhere: pref]`) mean WPT
  forced a pref on that release users may not have. **The pref→test match is a lead, not
  a verdict**: confirm the tests are about that pref. On one pass `position-visibility`,
  `background-clip: border-area` and `shape()` all shipped under a wrong nightly-only
  marker. `on by default on SOME platforms only` is not a discount: write it up and name
  the platforms. `channel-dependent` / `unclear` / `pref not found`: check by hand.

## Find the cause

```bash
node scripts/wpt-subtests.js <art> /path/a.html /path/b.html     # every changed subtest + message, batched
node scripts/wpt-subtests.js <art> --grep <stem>                  # ?query variants and globals together
node scripts/wpt-subtests.js <art> <path> --only newly-passing    # or newly-failing, still-failing
node scripts/wpt-fetch-tests.js <art> <path> --head 0             # the source, at the tested revision
node scripts/wpt-fetch-tests.js <art> <path> --blocks             # positional name -> test() block
node scripts/wpt-state.js <art> --grep <stem>                     # ANY test's state in both runs, changed or not
node scripts/wpt-state.js <art> --grep <feature> --only failing-after
node scripts/wpt-grep.js <art> <word>                             # subtest names, paths and cached source
```

All of these are local reads; the artifact holds both full runs. `wpt-subtests.js` opens
each file with its pinned `wpt.fyi :` and `source :` links, then a synopsis of the
dominant messages, then every changed subtest.

- **One message dominating the fixes is one bug.** `getComputedTiming()` 26/41 → 41/41 was
  one missing `startTime`, not 15 fixes. **One message dominating what still fails is one
  limitation**, and belongs in the notes.
- **Account for every changed subtest.** A file whose fixes fall into two groups is two
  findings (`supported-stats` was a new stats type *and* a property spreading to four).
- **A matching name is not evidence.** Ask whether the *assertion messages* describe the
  behaviour. When they describe something else, you've found a different change.
- **`"Foo 2"` is the third `test()` block.** Use `--blocks`.
- **Added + removed subtests at the same WPT revision are a behaviour change**: the
  expected value is in the name. At different revisions, a newly passing new subtest is churn.
- **Check the denominator held and the globals agree** (`wpt-state.js --grep <stem>`).
  Opposite movement across `.any.html` / `.any.worker.html` on the same subtest is flake.
- **Before calling something shipped, ask what still fails** (`--only failing-after`).
- Never shorten output with `head`/`tail`/`grep`/`sed`. Every view pages itself at block
  boundaries and says `!! PART n OF m` or `!! END`; narrow with `--part`, `--include`,
  `--grep`, `--only`, `--match`. Shell filters have silently dropped findings every time.

## Traps

- **A rising denominator can lower a rate while support improved** (`ERROR 0/0` → 205/325).
- **Uniform failure across a suite is infrastructure** (every `encrypted-media/drm-*`
  timing out). A cluster with no pref flip, no test change and no bug may be runner
  hardware (autodetected prefs like `dom.w3c_touch_events.enabled`). Say what moved, not
  that a feature arrived.
- **A dramatic rate can rest on a few files.** Count files.
- **`tentative` means the spec is unstable.** Say so.
- **One feature moves several areas.** Group by feature, not directory.

## Verdicts

A closed set, one per box key:

```
written up: <the feature, as it will be named in the notes>
regression: <what broke, in the assertion's terms>
explained: same feature as <another box's path or written-up text>
not a feature: <churn / flake / infrastructure / nightly-only (pref), and why>
```

`(?)` boxes have evidence that names nothing: read the source first. `[N variants]` takes
one verdict for the family. A `reftests:<dir>` box covers every passing reftest listed
under it; name any file that is a different feature in the verdict. Non-answers ("see
notes", "various") are rejected, and `explained:` must name something findable.
