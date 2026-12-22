import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { FeatureMap } from '../src/scratch/feature-map.ts'

const map = `# Feature map

## Map

| Feature | Defined in | Operations | CLI | Evidence |
| ------- | ---------- | ---------- | --- | -------- |
| threads | \`plugins/threads\` | \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
| usage | \`plugins/usage\` | \`usage.report\` | \`notre usage\` | none |

## After
| not | a | row | of | the map |
`

describe('feature map', () => {
  it('parses the rows under ## Map only, with every backticked id', () => {
    const parsed = FeatureMap.parse(map)
    expect(parsed.findings).toEqual([])
    expect(parsed.rows.map(row => [row.feature, row.operations])).toEqual([
      ['threads', ['threads.create', 'threads.list']],
      ['usage', ['usage.report']],
    ])
  })

  it('agrees with a registry that lists exactly its operations', () => {
    const rows = FeatureMap.parse(map).rows
    expect(FeatureMap.compare({ rows, operations: ['threads.create', 'threads.list', 'usage.report'] })).toEqual([])
  })

  it('fails on an operation added to the registry but not to the map, naming the row to edit', () => {
    const rows = FeatureMap.parse(map).rows
    const findings = FeatureMap.compare({ rows, operations: ['threads.create', 'threads.list', 'threads.pin', 'usage.report', 'lanterns.light'] })
    expect(findings.map(finding => [finding.kind, finding.message])).toEqual([
      ['unmapped', '`lanterns.light` is registered but the feature map does not list it'],
      ['unmapped', '`threads.pin` is registered but the feature map does not list it'],
    ])
    expect(findings[0]?.fix).toContain('Add a `lanterns` row')
    expect(findings[1]?.fix).toContain('Add it to the `threads` row (line 7)')
  })

  it('groups the unmapped operations of one namespace into one finding', () => {
    const rows = FeatureMap.parse(map).rows
    const findings = FeatureMap.compare({ rows, operations: ['threads.create', 'threads.list', 'usage.report', 'goals.create', 'goals.list'] })
    expect(findings.map(finding => finding.message)).toEqual(['`goals.create` `goals.list` are registered but the feature map does not list them'])
  })

  it('fails on a removed operation and on an id listed twice', () => {
    const twice = map.replace('`usage.report` |', '`usage.report` `threads.list` |')
    const findings = FeatureMap.compare({ rows: FeatureMap.parse(twice).rows, operations: ['threads.list', 'usage.report'] })
    expect(findings.map(finding => finding.kind).sort()).toEqual(['duplicate', 'stale'])
  })

  it('fails on the TODO cells the fix leaves for a person, naming the row', () => {
    const findings = FeatureMap.todo(map.replace('| `notre usage` | none |', '| TODO | TODO |'))
    expect(findings.map(finding => [finding.kind, finding.message])).toEqual([
      ['todo', '`TODO` in row usage (line 8) is still a stub: the fix writes the registry columns, a person writes the rest'],
    ])
  })

  it.effect('resolves files, directories and prefix globs; reports what does not resolve', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const repoRoot = path.resolve(import.meta.dirname, '..', '..')
      const broken = map.replace('`apps/cli/artifacts/threads-*`', '`apps/cli/artifacts/threads-*` `apps/cli/artifacts/no-such-prefix-*` `verification/test/`')
      const findings = yield* FeatureMap.evidence({ rows: FeatureMap.parse(broken).rows, repoRoot })
      expect(findings.map(finding => finding.message)).toEqual(['`apps/cli/artifacts/no-such-prefix-*` (row threads, line 7) does not resolve to a file'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the committed map parses, lists no id twice, and every path in it resolves', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repoRoot = path.resolve(import.meta.dirname, '..', '..')
      const committed = yield* fs.readFileString(path.join(repoRoot, '.agents', 'skills', 'verify-notrecode', 'references', 'feature-map.md'))
      const parsed = FeatureMap.parse(committed)
      expect(parsed.findings).toEqual([])
      const ids = parsed.rows.flatMap(row => row.operations)
      expect(new Set(ids).size).toBe(ids.length)
      expect(yield* FeatureMap.evidence({ rows: parsed.rows, repoRoot })).toEqual([])
      // The fix rewrites cells in place: the committed table (114 ragged rows) is already what it writes back.
      expect(FeatureMap.fix({ text: committed, operations: ids.slice().sort() }).text).toBe(committed)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

/**
 * `map --fix` resolves a feature map two stacks both edited, the way `pnpm install --lockfile-only` resolves its
 * lockfile: the operations cell is registry data, so it is written from the registry instead of merged by hand.
 * `jjConflict` is the exact bytes jj 0.46 writes for a 2-sided conflict of this table in its `diff` style (a `+++++++`
 * snapshot next to a `%%%%%%%` section whose lines carry `+`/`-`/` ` prefixes and a `\\\\\\` continuation line).
 */
const jjConflict = `# Feature map

## Map

| Feature | Defined in | Operations | CLI | Evidence |
| ------- | ---------- | ---------- | --- | -------- |
| goals | \`plugins/goals\` | \`goals.create\` | \`notre goals\` | none |
<<<<<<< conflict 1 of 1
+++++++ tnxzlrut 82266c2f
| threads | \`plugins/threads\` | \`threads.archive\` \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
| usage | \`plugins/usage\` | \`usage.report\` | \`notre usage\` | none |
%%%%%%% diff from: smwlsxrm 3b85d051 "base"
\\\\\\\\\\\\\\        to: squuplzo f6fd6a1a
+| lanterns | TODO | TODO | TODO | TODO |
 | threads | \`plugins/threads\` | \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
-| usage | \`plugins/usage\` | \`usage.report\` | \`notre usage\` | none |
+| usage | \`plugins/usage\` | \`usage.report\` \`usage.record\` | \`notre usage\` | none |
>>>>>>> conflict 1 of 1 ends
`

const conflictRegistry = ['goals.create', 'lanterns.light', 'threads.archive', 'threads.create', 'threads.list', 'usage.record', 'usage.report']

describe('feature map fix', () => {
  it('rewrites the operations cell of a row whose namespace gained an operation, in the padding the file uses', () => {
    const drifted = map.replace('| `threads.create` `threads.list` |', '| `threads.create` |')
    const fixed = FeatureMap.fix({ text: drifted, operations: ['threads.create', 'threads.list', 'usage.report'] })
    expect(fixed.text).toBe(map)
    expect(fixed).toMatchObject({ rewritten: ['threads'], appended: [] })
  })

  it('stages a TODO row, at its sorted position, for a namespace no row claims', () => {
    const fixed = FeatureMap.fix({ text: map, operations: ['goals.create', 'threads.create', 'threads.list', 'usage.report'] })
    expect(fixed.text).toBe(map.replace('| threads |', '| goals | TODO | `goals.create` | TODO | TODO |\n| threads |'))
    expect(fixed.appended).toEqual(['goals'])
  })

  it('resolves a jj conflict: both sides survive, the operations cells come from the registry, no marker stays', () => {
    const fixed = FeatureMap.fix({ text: jjConflict, operations: conflictRegistry })
    expect(fixed.text).toBe(
      `# Feature map

## Map

| Feature | Defined in | Operations | CLI | Evidence |
| ------- | ---------- | ---------- | --- | -------- |
| goals | \`plugins/goals\` | \`goals.create\` | \`notre goals\` | none |
| threads | \`plugins/threads\` | \`threads.archive\` \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
| usage | \`plugins/usage\` | \`usage.record\` \`usage.report\` | \`notre usage\` | none |
| lanterns | TODO | \`lanterns.light\` | TODO | TODO |
`,
    )
    expect(fixed.appended).toEqual([])
    expect(fixed.text).not.toMatch(/^(?:<{7,}|={7,}|>{7,}|\|{7,}|%{7,}|\+{7,}|-{7,}|\\{7,})/mu)
    expect(FeatureMap.todo(fixed.text).map(finding => finding.message)).toEqual([
      '`TODO` in row lanterns (line 10) is still a stub: the fix writes the registry columns, a person writes the rest',
    ])
  })

  it('resolves a git diff3 conflict the same way, dropping the base section', () => {
    const gitConflict = map.replace(
      '| usage | `plugins/usage` | `usage.report` | `notre usage` | none |',
      `<<<<<<< stack a
| threads | \`plugins/threads\` | \`threads.archive\` \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
| usage | \`plugins/usage\` | \`usage.report\` | \`notre usage\` | none |
||||||| base
| threads | \`plugins/threads\` | \`threads.create\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
=======
| threads | \`plugins/threads\` | \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
| usage | \`plugins/usage\` | \`usage.record\` \`usage.report\` | \`notre usage\` | none |
>>>>>>> stack b`,
    )
    expect(FeatureMap.fix({ text: gitConflict, operations: conflictRegistry }).text).toBe(`# Feature map

## Map

| Feature | Defined in | Operations | CLI | Evidence |
| ------- | ---------- | ---------- | --- | -------- |
| goals | TODO | \`goals.create\` | TODO | TODO |
| lanterns | TODO | \`lanterns.light\` | TODO | TODO |
| threads | \`plugins/threads\` | \`threads.archive\` \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
| usage | \`plugins/usage\` | \`usage.record\` \`usage.report\` | \`notre usage\` | none |

## After
| not | a | row | of | the map |
`)
  })

  it('keeps one header and one separator when a whole-table conflict carried both sides copy', () => {
    const wholeTable = `# Feature map

## Map

<<<<<<< HEAD
| Feature | Defined in | Operations | CLI | Evidence |
| ------- | ---------- | ---------- | --- | -------- |
| goals | \`plugins/goals\` | \`goals.create\` | \`notre goals\` | none |
| threads | \`plugins/threads\` | \`threads.archive\` \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
=======
| Feature | Defined in | Operations | CLI | Evidence |
| ------- | ---------- | ---------- | --- | -------- |
| threads | \`plugins/threads\` | \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
| usage | \`plugins/usage\` | \`usage.record\` \`usage.report\` | \`notre usage\` | none |
>>>>>>> stack b

## After
| not | a | row | of | the map |
`
    const fixed = FeatureMap.fix({ text: wholeTable, operations: conflictRegistry })
    expect(fixed.text).toBe(`# Feature map

## Map

| Feature | Defined in | Operations | CLI | Evidence |
| ------- | ---------- | ---------- | --- | -------- |
| goals | \`plugins/goals\` | \`goals.create\` | \`notre goals\` | none |
| lanterns | TODO | \`lanterns.light\` | TODO | TODO |
| threads | \`plugins/threads\` | \`threads.archive\` \`threads.create\` \`threads.list\` | \`notre threads new\` | \`apps/cli/artifacts/threads-*\` |
| usage | \`plugins/usage\` | \`usage.record\` \`usage.report\` | \`notre usage\` | none |

## After
| not | a | row | of | the map |
`)
  })

  it('leaves a map that already agrees with the registry byte for byte, and is idempotent on a conflict', () => {
    expect(FeatureMap.fix({ text: map, operations: ['threads.create', 'threads.list', 'usage.report'] })).toEqual({
      text: map,
      appended: [],
      rewritten: [],
    })
    const once = FeatureMap.fix({ text: jjConflict, operations: conflictRegistry }).text
    expect(FeatureMap.fix({ text: once, operations: conflictRegistry })).toEqual({ text: once, appended: [], rewritten: [] })
  })
})
