# Reader brief: resolve part of a WPT release-notes worksheet

You are one of several readers splitting a collected comparison's inventory. You read
your parts, verdict every box in them, and report findings. You do **not** write notes
and you do **not** apply verdicts — the orchestrator does both.

Your prompt gives you: the artifact directory `<art>`, your part numbers, and the path
to write verdicts to. Run every command from the repository root, with `<art>` as the
first argument. Run independent commands in parallel; `wpt-subtests.js` takes many paths.

## 1. Read your parts in full

```bash
node scripts/wpt-inventory.js <art> --part <n>
node scripts/wpt-inventory.js <art> --part <n> --keys    # the exact keys you must verdict
```

Read every row. **Subtest count is not importance** — a `+1 *done*` has been a shipped
feature (`-webkit-` pseudo-elements parsing) more than once. Never shorten output with
`head`/`tail`/`grep`/`sed`; the views page themselves and say when they are complete.

What the rows mean:

- `+`/`-` lines are the subtest names that changed state: the feature vocabulary.
  Filenames often name a *type*, not the behaviour (`SVGAnimatedEnumeration-SVGTextPathElement.html`
  was `SVGTextPathElement.side` shipping).
- `*done*`: every remaining failure cleared. The strongest ship signal, independent of size.
  A file need not reach 100% to be a feature (`getAnimations.html` stopped at 33/34).
- `newly-running` (`ERROR 0/0 -> OK n/m`): the API went from absent to present.
- `(NEW SUBTEST)` / `<- ALL NEW SUBTESTS, no flip`: the subtest did not exist before.
  Passing on arrival is **not a fix** — the behaviour already worked. The tell is the
  denominator rising with the numerator.
- `FAIL 0/0 -> PASS 0/0`: a reftest, i.e. a rendering fix. It has no messages; say what
  the directory covers.
- `<- all test-suite churn`: only added/removed tests. Arrives pre-resolved.
- `[NIGHTLY-ONLY: pref]` / `[OFF by default everywhere: pref]`: off for release users.
  Verdict `not a feature: nightly-only (<pref>)` — but the pref→directory match is a
  lead, so glance at the names to confirm it fits. `on by default on SOME platforms only`
  is **not** a discount: write it up and name the platforms. `pref not found` /
  `unclear` / `channel-dependent`: a lead to check, not a discount.
- `third_party/test262`: JavaScript and `Intl` features. One assertion per file, so
  dozens of `0/1 -> 1/1` under one proposal directory is a clean ship signal.

## 2. Find the cause before verdicting anything that looks real

```bash
node scripts/wpt-subtests.js <art> /path/a.html /path/b.html      # every changed subtest + message
node scripts/wpt-subtests.js <art> --grep fragment                 # ?query variants and siblings
node scripts/wpt-subtests.js <art> <path> --only newly-passing     # bounded by meaning
node scripts/wpt-fetch-tests.js <art> <path> --head 0              # source, for (?) boxes
node scripts/wpt-fetch-tests.js <art> <path> --blocks              # positional-name -> block map
node scripts/wpt-state.js <art> --grep <feature> --only failing-after   # what still fails
```

- **The synopsis rollup is the answer.** One dominant fix message = one bug (15 timing
  subtests were one missing `startTime`). One dominant still-failing message = one
  limitation worth a sentence.
- **Account for every changed subtest.** A file whose fixes fall into two groups is two findings.
- **`"Foo 2"` is the third `test()` block**, not the second. Use `--blocks`.
- **Added + removed subtests at the same WPT revision** are a behaviour change (the
  expected value is in the name), not churn.
- **A matching name is not evidence.** Ask whether the *assertion messages* describe the
  behaviour, not whether the directory or method name matches.
- **Opposite movement across globals** (`.any.html` up, `.any.worker.html` down) on the
  same subtest is flake.
- **A uniform failure across a suite** (every `encrypted-media/drm-*` timing out) is
  infrastructure. Say so.
- **`tentative`** in a path means the spec is unstable.

## 3. Write verdicts

Every key from `--keys` gets exactly one verdict, from this closed set:

```
written up: <feature name, as it should appear in the notes>
regression: <what broke, in the assertion's terms>
explained: same feature as <another box's path or written-up text>
not a feature: <churn / flake / infrastructure / nightly-only (pref) — and why>
```

A `(?)` box means the evidence names nothing: read its source before verdicting. Boxes
marked `[N variants]` take one verdict for the family. Vague verdicts ("see notes",
"various") are rejected.

Write `{"<key>": "<verdict>", …}` to the path you were given, then validate it — this
writes nothing:

```bash
node scripts/wpt-resolve.js <art> <your-verdicts.json> --dry-run
```

Fix any key it reports as unmatched or verdict it rejects. **Never run it without
`--dry-run`**: several readers share one checklist and the orchestrator applies the files
one at a time.

## 4. Report

Return only this, no preamble. For each `written up:` or `regression:` verdict:

```
### <feature name>
kind: feature | fix | regression | infra | needs-pref-check
cause: <one sentence, in the terms the assertion messages use>
evidence:
  - <path> <before>/<total> -> <after>/<total>  <wpt.fyi link>  <source link>
caveats: <still failing, globals disagree, tentative, NEW SUBTESTs excluded, platform split — or none>
example source: <test path whose code shows the usage, if any>
```

Copy the `wpt.fyi :` and `source   :` lines from `wpt-subtests.js` verbatim — never
compose a link. For reftests with no subtests, run `wpt-subtests.js` on them anyway; the
header still prints both links.

Then one line per lead you could not settle (a pref to check, a cross-directory match),
and finally: `verdicts: <path>, <n> keys, dry-run clean`.
