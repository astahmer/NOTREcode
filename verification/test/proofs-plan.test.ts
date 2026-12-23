import { describe, expect, it } from '@effect/vitest'
import type { Feature } from '../src/features/schema.ts'
import { type Catalog, type ProofInputs, ProofPlans } from '../src/proofs/plan.ts'

/**
 * `proofs:generate`'s plan as data: what it records, captures and derives for the surfaces that owe evidence, and the
 * index it writes over the files that exist. The runner only performs this plan, so the choices are proven here.
 */

const feature = (overrides: Partial<Feature>): Feature => ({
  id: 'board',
  title: 'The board',
  summary: 'A board.',
  surfaces: ['web', 'cli'],
  operations: ['backlog.list', 'backlog.move', 'backlog.get'],
  proof: [],
  ...overrides,
})

const operations = [
  { operation: 'backlog.list', kind: 'query', readOnly: true, inputSchema: { type: 'object', properties: {} } },
  { operation: 'backlog.get', kind: 'query', readOnly: true, inputSchema: { type: 'object', required: ['id'] } },
  { operation: 'backlog.move', kind: 'mutation', readOnly: false, inputSchema: { type: 'object', required: ['id', 'to'] } },
] as const

const paths = new Map([
  ['backlog.list', { path: ['backlog', 'list'], generated: true }],
  ['backlog.get', { path: ['backlog', 'get'], generated: true }],
  ['backlog.move', { path: ['backlog', 'move'], generated: true }],
])

const none: ProofInputs = { invoke: {}, skip: {}, captureSkip: {}, snapshotPrefix: {} }

const targets = [
  { kind: 'panel', plugin: 'backlog', id: 'backlog-board', title: 'Board', threadView: false },
  { kind: 'settings', plugin: 'backlog', id: 'backlog.settings', title: 'Backlog', threadView: false },
  { kind: 'panel', plugin: 'other', id: 'other', title: 'Other', threadView: false },
] as const

const plan = (catalogs: ReadonlyArray<Catalog>, inputs: ProofInputs = none, snapshots: ReadonlyArray<string> = []) =>
  ProofPlans.plan({ catalogs, operations, paths, targets, snapshots, snapshotDirectory: 'screens', inputs })

describe('proofs plan', () => {
  it('records every owed operation’s help, and runs only a read-only query with no required input or declared argv', () => {
    const recorded = plan([{ plugin: 'backlog', features: [feature({})] }])
    expect(recorded.recordings.map(each => [each.operation, each.invoke])).toEqual([
      ['backlog.get', undefined],
      ['backlog.list', []],
      ['backlog.move', undefined],
    ])
    const declared = plan([{ plugin: 'backlog', features: [feature({})] }], {
      ...none,
      invoke: { 'backlog.get': { args: ['b-1'], why: 'a seeded item' } },
      skip: { 'backlog.list': 'its output varies per run' },
    })
    expect(declared.recordings.map(each => [each.operation, each.invoke])).toEqual([
      ['backlog.get', ['b-1']],
      ['backlog.list', undefined],
      ['backlog.move', undefined],
    ])
  })

  it('owes nothing for a surface with an evidence block or a migrated feature', () => {
    const block = { scenes: [], screenshots: [], recordings: ['apps/cli/artifacts/board.txt'] }
    expect(plan([{ plugin: 'backlog', features: [feature({ surfaces: ['cli'], evidence: { cli: block } })] }]).recordings).toEqual([])
    expect(plan([{ plugin: 'backlog', features: [feature({ evidenceVersion: 1 })] }]).captures).toEqual([])
  })

  it('captures the owing plugin’s panels and Settings sections, never another plugin’s or a declared skip', () => {
    const captured = plan([{ plugin: 'backlog', features: [feature({})] }], { ...none, captureSkip: { 'settings:backlog.settings': 'draws nothing yet' } })
    expect(captured.captures.map(each => [each.target.id, each.desktop, each.phone])).toEqual([
      ['backlog-board', 'apps/web/artifacts/generated/panel-backlog-board-desktop.webp', 'apps/web/artifacts/generated/panel-backlog-board-phone.webp'],
    ])
  })

  it('pairs a TUI surface with two snapshot sizes, and refuses two of one size', () => {
    const tuiFeature = feature({ surfaces: ['tui'] })
    const paired = plan([{ plugin: 'backlog', features: [tuiFeature] }], none, [
      'flow-backlog-wide-120x40.txt',
      'flow-backlog-80x24.txt',
      'flow-backlog-moved-80x24.txt',
    ])
    expect(paired.tui).toEqual({
      'backlog/board': {
        files: ['screens/flow-backlog-80x24.txt', 'screens/flow-backlog-wide-120x40.txt'],
        from: ['snapshot:flow-backlog-80x24', 'snapshot:flow-backlog-wide-120x40'],
      },
    })
    expect(plan([{ plugin: 'backlog', features: [tuiFeature] }], none, ['flow-backlog-80x24.txt', 'flow-backlog-moved-80x24.txt']).tui).toEqual({})
    expect(
      plan([{ plugin: 'reviews', features: [tuiFeature] }], { ...none, snapshotPrefix: { reviews: 'review' } }, [
        'flow-review-80x24.txt',
        'flow-review-120x40.txt',
      ]).tui,
    ).toHaveProperty('reviews/board')
  })

  it('indexes only the files that exist, a feature’s own operations and its plugin’s captures', () => {
    const catalogs = [{ plugin: 'backlog', features: [feature({}), feature({ id: 'list', operations: ['backlog.list'], surfaces: ['cli'] })] }]
    const made = plan(catalogs)
    const present = new Set([
      'plugins/backlog/artifacts/generated/backlog.list.txt',
      'apps/web/artifacts/generated/panel-backlog-board-desktop.png',
      'apps/web/artifacts/generated/panel-backlog-board-phone.png',
    ])
    present.add('apps/web/artifacts/generated/panel-backlog-board-desktop.webp')
    const index = ProofPlans.index({ catalogs, plan: made, targets, exists: file => present.has(file) })
    expect(index.features).toEqual({
      'backlog/board': {
        cli: { files: ['plugins/backlog/artifacts/generated/backlog.list.txt'], from: ['op:backlog.list'] },
        web: {
          files: ['apps/web/artifacts/generated/panel-backlog-board-desktop.webp', 'apps/web/artifacts/generated/panel-backlog-board-phone.png'],
          from: ['panel:backlog-board'],
        },
      },
      'backlog/list': { cli: { files: ['plugins/backlog/artifacts/generated/backlog.list.txt'], from: ['op:backlog.list'] } },
    })
    expect(index.targets.map(target => `${target.kind}:${target.id}`)).toEqual(['panel:backlog-board', 'panel:other', 'settings:backlog.settings'])
  })

  /**
   * `--group panel:<plugin>`, the group `captures:check` names: the run retakes that plugin's pictures and stamps that
   * plugin alone (the runner stamps the plugins of the captures it was given), and the index it writes keeps every other
   * plugin's targets and files as the last full run left them, even a target this instance no longer discovers.
   */
  it('a filtered run captures only its group, and leaves the rest of the index as it was', () => {
    const catalogs = [
      { plugin: 'backlog', features: [feature({ surfaces: ['web'] })] },
      { plugin: 'other', features: [feature({ id: 'other', surfaces: ['web', 'tui'], operations: [] })] },
    ]
    const groups = new Set(['panel:backlog'])
    const full = plan(catalogs)
    const filtered = ProofPlans.only({ plan: full, groups })
    expect(filtered.captures.map(each => each.desktop)).toEqual([
      'apps/web/artifacts/generated/panel-backlog-board-desktop.webp',
      'apps/web/artifacts/generated/settings-backlog-settings-desktop.webp',
    ])
    expect([...new Set(filtered.captures.map(each => each.target.plugin))]).toEqual(['backlog'])
    expect([filtered.recordings, filtered.tui]).toEqual([[], {}])

    const renamed = { kind: 'panel', plugin: 'backlog', id: 'backlog-board', title: 'The board', threadView: false } as const
    const kept = ProofPlans.targetsWith({ existing: targets, discovered: [renamed], groups })
    expect(kept).toEqual([renamed, targets[2]])
    const present = new Set(['apps/web/artifacts/generated/panel-other-desktop.png', 'apps/web/artifacts/generated/panel-other-phone.png'])
    const before = ProofPlans.index({ catalogs, plan: full, targets, exists: file => present.has(file) })
    const after = ProofPlans.index({ catalogs, plan: plan(catalogs), targets: kept, exists: file => present.has(file) })
    expect(after.features['other/other']).toEqual(before.features['other/other'])
    expect(after.targets.filter(target => target.plugin === 'other')).toEqual(before.targets.filter(target => target.plugin === 'other'))
  })

  /**
   * The group `captures:check` names after its panel left (removed, renamed, or given a param the generator cannot
   * fill): the run that names it drops its targets, pictures and stamp instead of refusing, so the check stops naming a
   * group nothing can retake. A group neither the index nor this instance knows is still a typo the run refuses.
   */
  it('a filtered run retires a group this instance no longer draws, and still refuses one nobody knows', () => {
    const groups = new Set(['panel:backlog', 'panel:missing'])
    const discovered = [targets[2]]
    expect(ProofPlans.undrawnGroups({ existing: targets, discovered, groups })).toEqual({ retired: ['panel:backlog'], unknown: ['panel:missing'] })
    expect(ProofPlans.targetsWith({ existing: targets, discovered, groups })).toEqual([targets[2]])

    const renamedInto = { kind: 'panel', plugin: 'review', id: 'backlog-board', title: 'Board', threadView: false } as const
    expect(ProofPlans.retiredCaptures({ existing: targets, discovered: [renamedInto], retired: ['panel:backlog'] })).toEqual([
      'apps/web/artifacts/generated/settings-backlog-settings-desktop.webp',
      'apps/web/artifacts/generated/settings-backlog-settings-desktop.png',
      'apps/web/artifacts/generated/settings-backlog-settings-phone.webp',
      'apps/web/artifacts/generated/settings-backlog-settings-phone.png',
    ])
  })
})
