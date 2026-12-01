# WPT browser diff → release notes

Ask Claude what changed in a browser release, and get developer-facing release notes where
every claim links to its evidence.

It works from [wpt.fyi](https://wpt.fyi) web-platform-tests results for two browser builds,
cross-checked against Mozilla's Bugzilla changelog and Gecko pref defaults. It's built for
Firefox notes that feed MDN, but any two builds wpt.fyi knows about can be compared
(Firefox nightly vs beta, Chrome stable vs Firefox nightly, …).

## Setup

- Node 18+, then `pnpm install`. The one dependency, `undici`, makes `fetch` respect
  `HTTP_PROXY`/`HTTPS_PROXY`.
- [Claude Code](https://claude.com/claude-code), run from this directory.
- `cargo install searchfox-cli`. Without it, Claude can't tell which passing features are
  still nightly-only, and the notes will say pref state is unverified.

A run makes a few hundred tool calls, so start Claude Code in **auto mode** (or with a
permissive mode of your choice). Otherwise you'll be approving commands all afternoon.

## Running it

Ask in plain language. The [wpt-release-notes skill](.claude/skills/wpt-release-notes/SKILL.md)
picks it up:

```text
Write Firefox 163 release notes from WPT.
What's coming in Firefox nightly that isn't in beta yet?
Compare Chrome stable against Firefox beta — what is Firefox missing?
Did Firefox 162 ship :open?
```

For release notes Claude collects the two pinned builds (here, 162 beta vs 163 beta) and
works through every changed test, the changelog, pref defaults and the JavaScript features
WPT can't see. Larger comparisons fan out to parallel readers through the
`wpt-read-inventory` workflow, and you can watch progress with `/workflows`. Expect a long
run: collection takes a minute or two, but reading a beta-to-beta diff properly takes far
longer.

The result lands in `release-notes/<browser>-<version>.md`. The `.src.md` beside it is the
draft before links were expanded.

### Reviewing the output

- **Every entry links to evidence**: a wpt.fyi comparison pinned to the two runs, the test
  source at the WPT revision that was run, a Bugzilla bug, or a searchfox pref. Spot-check
  the ones you care about; that's what the links are for.
- **Read "Method and scope"** at the end. It names the two runs and what the notes can't see
  (WebAssembly proposals, network defaults, DevTools, rendering fixes with no reftest).
- **Push back.** "You missed X" or "is Y really shipped?" gets a targeted check against the
  same data. Claude is told to assume you're right until the data says otherwise.

### Re-running

Each pass re-derives everything from fresh runs. Nothing carries over between releases,
because wpt.fyi results change as new runs land and an earlier verdict can be wrong.
`tmp/` (collected data) and `release-notes/` are gitignored; publish notes by copying them
elsewhere.

## How it stays accurate

Claude does the judgement; scripts do the counting and enforce the checks a model is
likely to skip:

- **Nothing is filtered by size.** Every changed test is listed and lands on a worksheet
  (`tmp/<a>-vs-<b>/checklist.md`). A one-subtest change has been a shipped feature more than
  once. `wpt-inventory.js --verify` won't pass until every box has a real verdict.
- **Nightly-only features are caught.** WPT force-enables prefs per test directory, so a
  passing test can mean "implemented" rather than "a user has it". On one beta-vs-nightly run
  919 of 1,585 improving tests were pref-gated.
- **Features WPT can't see are boxed too.** Bugzilla enablement bugs ("Ship X", "Let X ride
  the trains") and JavaScript proposals newer than WPT's vendored test262 snapshot each get
  a box, with their shipping status looked up.
- **Links are generated, not typed.** The draft uses short references (`{L:/path}`,
  `{B:id}`, `{P:pref}`), and `wpt-check-notes.js` expands them from the collected runs. It
  then fails the notes if any finding lacks evidence, links to a test in neither run, or
  drops something the worksheet says was written up.
- **Findings are double-checked.** In the workflow, separate agents try to refute each
  finding by re-reading the subtest messages before it reaches the notes.

## Scripts

Claude drives these. You can also run them yourself; each takes `--help`. Only
`wpt-runs.js`, `wpt-collect.js`, `wpt-js-gaps.js` and `wpt-prefs.js --refresh` use the
network; everything else is a local read of `tmp/`.

| Script | Purpose |
| --- | --- |
| [wpt-runs.js](scripts/wpt-runs.js) | What's on wpt.fyi, per channel, with ready-made collect commands. |
| [wpt-collect.js](scripts/wpt-collect.js) | Diff two runs (`--from firefox@beta@162 --to firefox@beta@163`) into `tmp/<a>-vs-<b>/`: every changed subtest with its message, both full summaries, test sources, changelog, pref gating, JS horizon, and the worksheet. |
| [wpt-inventory.js](scripts/wpt-inventory.js) | Every changed file with its subtest names, alphabetical. `--verify` is the worksheet gate; `--part N --keys` lists one part's open boxes. |
| [wpt-report.js](scripts/wpt-report.js) | Ranked views: per-kind sections, directory clusters, vocabulary shared across directories. |
| [wpt-subtests.js](scripts/wpt-subtests.js) | Every changed subtest of a file with its assertion message, grouped by message, plus pinned links. |
| [wpt-fetch-tests.js](scripts/wpt-fetch-tests.js) | Test source at the tested revision, for accurate code examples. |
| [wpt-grep.js](scripts/wpt-grep.js) | Search subtest names, messages, paths and test source. |
| [wpt-state.js](scripts/wpt-state.js) | Any test's state in both runs, including the ~120k unchanged ones. |
| [wpt-prefs.js](scripts/wpt-prefs.js) | Pref defaults across mozilla-central/-beta/-release, and what they gate. |
| [wpt-bugs.js](scripts/wpt-bugs.js) | The release's Bugzilla changelog, cross-referenced against the diff. |
| [wpt-js-gaps.js](scripts/wpt-js-gaps.js) | JavaScript features newer than WPT's test262 snapshot, and whether they shipped. |
| [wpt-resolve.js](scripts/wpt-resolve.js) | Apply a `{"box": "verdict"}` file to the worksheet. Exact keys only; `--revise` overturns. |
| [wpt-check-notes.js](scripts/wpt-check-notes.js) | Expand a `.src.md` draft's references and gate the notes. |
| [selftest.js](scripts/selftest.js) | Regression checks for past misses, and a check that analysis stays offline. |

Shared logic is in [scripts/lib/](scripts/lib/).

## Maintaining it

- Run `pnpm selftest` after changing any script. It needs two collected fixtures; its
  `--help` gives the commands (`tmp/selftest/151-152` and `152-153`). It exits 2, not 0, if
  they're missing.
- When a pass misses something, prefer a guard in a script plus a case in `selftest.js` over
  a new line in the skill. Every line of the skill is read on every run.
- The skill is [SKILL.md](.claude/skills/wpt-release-notes/SKILL.md) (the workflow),
  [reading.md](.claude/skills/wpt-release-notes/reading.md) (how to read evidence) and
  [reader.md](.claude/skills/wpt-release-notes/reader.md) (the parallel reader's brief). The
  fan-out is [.claude/workflows/wpt-read-inventory.js](.claude/workflows/wpt-read-inventory.js).

## Reference

- [wpt.fyi API](https://github.com/web-platform-tests/wpt.fyi/blob/main/api/README.md)
- Summary blobs are gzipped `summary_v2` JSON: `{"/test.html": {"s": "O", "c": [pass, total]}}`
