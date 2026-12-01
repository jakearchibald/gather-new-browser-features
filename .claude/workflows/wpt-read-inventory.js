export const meta = {
  name: 'wpt-read-inventory',
  description: 'Resolve a WPT release-notes worksheet with parallel readers, apply their verdicts, and re-check the headline findings',
  whenToUse: 'Step 2 of the wpt-release-notes skill, when the inventory is more than a few parts. Args: {artifact, parts, slug, perReader?}.',
  phases: [
    { title: 'Read', detail: 'one reader per range of inventory parts' },
    { title: 'Apply', detail: 'apply verdict files one at a time, then --verify' },
    { title: 'Mop up', detail: 'read any path boxes still open' },
    { title: 'Check', detail: 'independent re-check of every finding' },
  ],
}

// args: { artifact: 'tmp/<a>-vs-<b>', parts: <inventory part count>, slug: '<short name>', perReader: 3 }
const { artifact, parts, slug } = args || {}
if (!artifact || !parts || !slug) throw new Error('args must be {artifact, parts, slug, perReader?}')
const perReader = args.perReader || 3

const EVIDENCE = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    fraction: { type: 'string', description: 'before/total -> after/total, or the status flip' },
    wptFyi: { type: 'string', description: 'copied verbatim from wpt-subtests.js' },
    source: { type: 'string', description: 'copied verbatim from wpt-subtests.js' },
  },
  required: ['path', 'fraction', 'wptFyi', 'source'],
}
const FINDING = {
  type: 'object',
  properties: {
    feature: { type: 'string', description: 'as it should be named in the notes' },
    kind: { type: 'string', enum: ['feature', 'fix', 'regression', 'infra', 'needs-pref-check'] },
    keys: { type: 'array', items: { type: 'string' }, description: 'the worksheet keys this covers' },
    cause: { type: 'string', description: 'one sentence, in the terms the assertion messages use' },
    evidence: { type: 'array', items: EVIDENCE },
    caveats: { type: 'string', description: 'still failing, globals disagree, tentative, new subtests excluded, platform split, or none' },
    exampleSource: { type: 'string', description: 'test path whose code shows the usage, or empty' },
  },
  required: ['feature', 'kind', 'keys', 'cause', 'evidence', 'caveats'],
}
const READER = {
  type: 'object',
  properties: {
    verdictsFile: { type: 'string' },
    keyCount: { type: 'number' },
    dryRunClean: { type: 'boolean' },
    findings: { type: 'array', items: FINDING },
    leads: { type: 'array', items: { type: 'string' }, description: 'things you could not settle: a pref to check, a cross-directory match' },
  },
  required: ['verdictsFile', 'keyCount', 'dryRunClean', 'findings', 'leads'],
}

const readerPrompt = (scope, file) => `Follow .claude/skills/wpt-release-notes/reader.md (and the reading.md it points to).
Artifact: ${artifact}
Your scope: ${scope}
Write verdicts to: ${file}
Verdict every open key in your scope, validate with --dry-run, and return the structured report.`

// ---- Read ----
phase('Read')
const ranges = []
for (let a = 1; a <= parts; a += perReader) ranges.push([a, Math.min(parts, a + perReader - 1)])
log(`${ranges.length} reader(s) over ${parts} part(s)`)

const reads = (await parallel(ranges.map(([a, b]) => () => agent(
  readerPrompt(`inventory parts ${a}-${b} (use --part N --keys for each)`, `tmp/verdicts-${slug}-p${a}.json`),
  { label: `read parts ${a}-${b}`, phase: 'Read', schema: READER },
)))).filter(Boolean)
if (reads.length < ranges.length) log(`${ranges.length - reads.length} reader(s) failed; their boxes will show up as open in Mop up`)

// ---- Apply ----
// One agent, files in order: wpt-resolve.js rewrites checklist.md, so applies must not overlap.
const APPLY = {
  type: 'object',
  properties: {
    applied: { type: 'array', items: { type: 'string' } },
    errors: { type: 'array', items: { type: 'string' } },
    openPathKeys: { type: 'array', items: { type: 'string' }, description: 'open keys starting with / or reftests:' },
    openOtherKeys: { type: 'array', items: { type: 'string' }, description: 'open bug: and test262-feature: keys' },
  },
  required: ['applied', 'errors', 'openPathKeys', 'openOtherKeys'],
}
const apply = (files) => agent(`From the repository root, apply these verdict files to ${artifact} ONE AT A TIME, in order:
${files.map((f) => `  node scripts/wpt-resolve.js ${artifact} ${f}`).join('\n')}
If one is refused, report its error and continue with the next. Do not edit any verdicts yourself.
Then run: node scripts/wpt-resolve.js ${artifact} --list --all
and return the open keys, split into path keys (starting with / or reftests:) and the rest.`,
{ label: 'apply verdicts', phase: 'Apply', schema: APPLY, effort: 'low' })

phase('Apply')
let state = await apply(reads.map((r) => r.verdictsFile))

// ---- Mop up ----
// Anything a reader missed or had refused. Bug and test262 boxes belong to the orchestrator.
phase('Mop up')
const extra = []
for (let round = 1; round <= 2 && state && state.openPathKeys.length; round++) {
  log(`round ${round}: ${state.openPathKeys.length} path box(es) still open`)
  const file = `tmp/verdicts-${slug}-mop${round}.json`
  const r = await agent(
    readerPrompt(`exactly these open keys (they are not in one part, so skip step 1's part reading and use wpt-subtests.js / wpt-inventory.js --include on each):\n${state.openPathKeys.join('\n')}`, file),
    { label: `mop up round ${round}`, phase: 'Mop up', schema: READER },
  )
  if (!r) break
  extra.push(r)
  state = await apply([r.verdictsFile])
}

// ---- Check ----
// Readers anchor on their own reading. An independent re-check of every finding, batched,
// catches new-subtest churn, globals that disagree and caveats that would be dropped.
phase('Check')
const findings = [...reads, ...extra].flatMap((r) => r.findings)
const CHECKED = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          feature: { type: 'string' },
          holds: { type: 'boolean', description: 'false if the evidence does not support the finding as stated' },
          correction: { type: 'string', description: 'what is actually true, or empty' },
          caveats: { type: 'string', description: 'the full caveat list after checking' },
        },
        required: ['feature', 'holds', 'correction', 'caveats'],
      },
    },
  },
  required: ['results'],
}
const BATCH = 8
const batches = []
for (let i = 0; i < findings.length; i += BATCH) batches.push(findings.slice(i, i + BATCH))
const checks = (await parallel(batches.map((batch, i) => () => agent(`You are checking another reader's findings from ${artifact}, not trusting them.
.claude/skills/wpt-release-notes/reading.md describes the evidence and the traps. For EACH finding below, try to show it is wrong:
- run wpt-subtests.js on its paths: do the assertion messages describe this behaviour, and is every changed subtest accounted for?
- are the newly passing subtests real flips, or NEW SUBTESTs passing on arrival?
- wpt-state.js --grep <stem>: did the denominator hold, do the globals and variants agree?
- wpt-state.js --grep <feature> --only failing-after: what still fails?
Return one result per finding.

${JSON.stringify(batch, null, 1)}`,
{ label: `check findings ${i * BATCH + 1}-${i * BATCH + batch.length}`, phase: 'Check', schema: CHECKED })))).filter(Boolean)

const byFeature = new Map(checks.flatMap((c) => c.results).map((r) => [r.feature, r]))
return {
  findings: findings.map((f) => ({ ...f, check: byFeature.get(f.feature) || null })),
  leads: [...reads, ...extra].flatMap((r) => r.leads),
  readersFailed: ranges.length - reads.length,
  applyErrors: state ? state.errors : ['apply agent failed'],
  stillOpenPathKeys: state ? state.openPathKeys : null,
  openOtherKeys: state ? state.openOtherKeys : null,
}
