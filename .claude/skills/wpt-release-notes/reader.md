# Reader brief: resolve part of a WPT release-notes worksheet

You are one of several readers splitting a collected comparison's inventory. Read your
parts, verdict every open box in them, and report what you found. You don't write notes
and you don't apply verdicts; the orchestrator does both.

[reading.md](reading.md) explains the rows, how to find a cause, the traps and the
verdict set. Read it first.

1. **Read your parts in full.**

   ```bash
   node scripts/wpt-inventory.js <art> --part <n>
   node scripts/wpt-inventory.js <art> --part <n> --keys    # the exact keys you must verdict
   ```

2. **Find the cause of anything that looks real** with `wpt-subtests.js` (batch the paths)
   before verdicting it. Most boxes need this, not just the big ones.

3. **Write verdicts** as `{"<key>": "<verdict>", …}` to the path you were given, then
   validate. This writes nothing:

   ```bash
   node scripts/wpt-resolve.js <art> <your-verdicts.json> --dry-run
   ```

   Fix anything it reports. **Never run it without `--dry-run`**: several readers share one
   checklist.

4. **Report** every `written up:` and `regression:` verdict as a finding, plus the leads you
   couldn't settle. Use the `wpt.fyi` and `source` links `wpt-subtests.js` printed; never
   compose a link. Reftests with no subtests still get both links from `wpt-subtests.js`.
