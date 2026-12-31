import { assert, describe, it } from '@effect/vitest'
import type { HostToolStep, ToolReading } from '../src/contracts.ts'
import { HostTools } from '../src/host-tools.ts'

/** What a fleet machine's tools are called, from what it answered. The versions are those of a real machine that was refused work. */

const reading = (tool: string, version: string | null, state: ToolReading['state'] = 'installed'): ToolReading => ({ tool, version, state })
const here = [
  reading('node', '24.22.3'),
  reading('pnpm', '12.23.0'),
  reading('git', '2.56.0'),
  reading('jj', '0.48.0'),
  reading('flock', null),
  reading('perl', null),
  reading('chromium', '1255'),
  reading('bun', '1.4.2'),
]
const hereName = 'the Mac'
const steps: ReadonlyArray<HostToolStep> = [
  {
    tool: 'jj',
    command: 'cargo install --locked jj-cli@0.48.0',
    by: 'notrecode',
    manager: 'cargo',
    to: '0.48.0',
    undo: 'cargo install --locked jj-cli@0.47.1',
    needsBytes: 1,
    note: '',
  },
]
const judgedWith = (
  changes: ReadonlyArray<ToolReading>,
  input: { readonly here?: ReadonlyArray<ToolReading>; readonly freeDiskBytes?: number | null } = {},
) => {
  const readings = here.map(each => changes.find(change => change.tool === each.tool) ?? each)
  const rows = HostTools.judged({
    readings,
    here: input.here ?? here,
    hereName,
    steps,
    freeDiskBytes: input.freeDiskBytes === undefined ? 90e9 : input.freeDiskBytes,
  })
  return (tool: string) => {
    const row = rows.find(each => each.tool === tool)
    if (row === undefined) throw new Error(`no row for ${tool}`)
    return row
  }
}

describe('fleet: what a machine’s tools are called', () => {
  it('a machine with the same tools has no problem', () => {
    const rows = HostTools.judged({ readings: here, here, hereName, steps: [], freeDiskBytes: 90e9 })
    assert.deepStrictEqual(
      rows.map(row => [row.tool, row.finding]),
      [...HostTools.catalog.map(tool => [tool.tool, 'ok']), ['free disk', 'ok']],
    )
    assert.isTrue(rows.every(row => row.sentence === '' && row.next === null && row.command === null))
  })

  it('jj above its floor but older than here is its own finding, and stops work', () => {
    const jj = judgedWith([reading('jj', '0.47.1')])('jj')
    assert.strictEqual(jj.finding, 'older-than-here')
    assert.strictEqual(jj.severity, 'blocking')
    assert.include(jj.sentence, 'jj 0.47.1 is older than the 0.48.0 on the Mac')
    assert.strictEqual(jj.command, 'cargo install --locked jj-cli@0.48.0')
    assert.isTrue(jj.updates)
  })

  it('jj newer than here is a problem to fix here; another tool may be newer', () => {
    const rows = judgedWith([reading('jj', '0.49.0'), reading('git', '2.57.0'), reading('chromium', '1260')])
    assert.strictEqual(rows('jj').finding, 'newer-than-here')
    assert.include(rows('jj').next ?? '', 'Update jj on the Mac to 0.49.0')
    assert.strictEqual(rows('git').finding, 'ok')
    assert.strictEqual(rows('chromium').finding, 'ok')
  })

  it('below the oldest that works comes before older than here', () => {
    const rows = judgedWith([reading('git', '2.43.0')])
    assert.strictEqual(rows('git').finding, 'below-minimum')
    assert.strictEqual(judgedWith([reading('git', '2.50.0')])('git').finding, 'older-than-here')
    assert.strictEqual(judgedWith([reading('git', '2.50.0')])('git').severity, 'warning')
  })

  it('missing is said only of what is missing, and an optional tool nobody misses is no problem', () => {
    const rows = judgedWith([
      reading('flock', null, 'missing'),
      reading('bun', null, 'missing'),
      reading('chromium', null, 'missing'),
      reading('perl', null, 'unreadable'),
    ])
    assert.deepStrictEqual([rows('flock').finding, rows('flock').severity], ['missing', 'blocking'])
    assert.deepStrictEqual([rows('bun').finding, rows('bun').severity], ['not-needed', 'none'])
    assert.deepStrictEqual([rows('chromium').finding, rows('chromium').severity], ['missing', 'warning'])
    assert.strictEqual(rows('perl').finding, 'unknown')
  })

  it('what an older worker did not read is unknown, and nothing is older when this machine could not be read', () => {
    const [node] = HostTools.judged({ readings: [], here, hereName, steps: [], freeDiskBytes: null })
    assert.strictEqual(node?.finding, 'unknown')
    assert.strictEqual(judgedWith([reading('jj', '0.47.1')], { here: [] })('jj').finding, 'unknown')
    assert.strictEqual(judgedWith([reading('pnpm', '12.23.0')], { here: [] })('pnpm').finding, 'ok')
  })

  it('free disk is low under what a test run needs, and unknown when nobody measured it', () => {
    assert.strictEqual(judgedWith([], { freeDiskBytes: 9e9 })('free disk').finding, 'low')
    assert.strictEqual(judgedWith([], { freeDiskBytes: null })('free disk').finding, 'unknown')
  })

  it('a next step speaks of that machine, names one version, and holds no code marks a page would print', () => {
    const rows = HostTools.judged({
      readings: [reading('git', '2.43.0'), reading('jj', '0.47.1'), reading('pnpm', null, 'missing')],
      here,
      hereName,
      steps: [],
      freeDiskBytes: 90e9,
    })
    const next = (tool: string) => rows.find(row => row.tool === tool)?.next
    assert.strictEqual(next('git'), 'Update git to 2.45.0 or newer on that machine with its package manager.')
    assert.strictEqual(next('jj'), 'Update jj to 0.48.0 on that machine with its package manager.')
    assert.strictEqual(next('pnpm'), 'Install pnpm 12.23.0 or newer on that machine with its package manager.')
    for (const row of rows) assert.notInclude(`${row.why} ${row.sentence} ${row.next}`, '`', row.tool)
  })

  it('every problem names a next step', () => {
    const missing = HostTools.catalog.map(tool => reading(tool.tool, null, 'missing'))
    const old = HostTools.catalog.map(tool => reading(tool.tool, tool.tool === 'chromium' ? '1' : '0.0.1'))
    for (const readings of [missing, old])
      for (const row of HostTools.judged({ readings, here, hereName, steps: [], freeDiskBytes: 1 }))
        if (row.severity !== 'none') assert.isNotNull(row.next, row.tool)
  })
})
