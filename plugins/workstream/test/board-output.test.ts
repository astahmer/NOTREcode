import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre workstream board` and `notre workstream asks list` draw the answer, not their JSON (owner 2026-12-08): what the
 * person owes first, then one group per stage with the short id and the title, the next action on a row that waits for
 * them and the command that does it. The filters are the operation's own input, so every flag narrows the same answer
 * every channel reads, and the roadmap's `**NOT STARTED**` mark never reaches a title.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const workstream = ['---', 'work: workstream', 'id: ws000001', '---', '', '# Roadmap', ''].join('\n')

const asks = [
  '---',
  'work: workstream',
  'id: ws000002',
  '---',
  '',
  '# Asks',
  '',
  '- [ ] Fold the diff into the review pane ^aaaa0001 state:open seen:#1 owner:person',
  '- [ ] Compare two themes side by side ^bbbb0002 state:answered seen:#2 answer:#3 owner:agent',
  '- [ ] Sort the palette by recency ^cccc0003 state:open seen:#4 owner:person',
  '- [ ] Remove the sound when a run finishes ^dddd0004 state:declined seen:#5 reason:"not now" owner:agent',
  '',
  '## Items',
  '',
  '- [ ] **NOT STARTED** A minimap beside the scrollbar ^eeee0005',
  '- [ ] **IN FLIGHT** Sticky scroll headers ^ffff0006',
  '',
].join('\n')

const seed = Effect.gen(function* () {
  const dirs = yield* scratch
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const work = path.join(dirs.project, 'plans', 'work')
  yield* fs.makeDirectory(work, { recursive: true })
  yield* fs.writeFileString(path.join(work, 'open-work.md'), workstream)
  yield* fs.writeFileString(path.join(work, 'asks.md'), asks)

  return dirs
})

const linesOf = (stdout: string): ReadonlyArray<string> => stdout.replace(/\n$/u, '').split('\n')

const assertFits = (stdout: string) => {
  for (const line of linesOf(stdout)) assert.isAtMost(presentation.cellWidth(line), 80, `overflows 80 cells: ${line}`)
}

describe('the board and the asks listing draw a grouped screen, not their JSON', () => {
  live(
    'board puts what the person owes first, then one group per stage, with the command that does it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* seed
        const got = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['workstream', 'board'] })
        assert.isTrue(got.success, got.output)
        const lines = linesOf(got.stdout)
        assert.strictEqual(lines[0], 'Needs you · 2', 'the group a person acts on comes first')
        assert.match(got.stdout, /\n {2}aaaa0001 {2}Fold the diff into the review pane\s+decide$/mu, 'a short id, a clean title and the next action')
        assert.match(got.stdout, /notre workstream asks decide aaaa0001 --words/u, 'the command that decides it')
        assert.match(got.stdout, /^In progress · 1$/mu, 'then the stages that hold work: an `**IN FLIGHT**` item has started')
        assert.match(got.stdout, /^Queued · 2$/mu)
        assert.match(got.stdout, /Aa minimap beside the scrollbar|A minimap beside the scrollbar/u, 'the roadmap mark is gone from the title')
        assert.notInclude(got.stdout, '**NOT STARTED**', 'no raw markdown reaches the screen')
        assert.match(got.stdout, /\d+ needs you · \d+ queued/u, 'the stage counts stay readable without every group')
        assert.match(got.stdout, /narrow: --stage/u, 'the empty line names the flags that narrow it')
        assert.match(got.stdout, /^Checked .+/mu)
        assertFits(got.stdout)
      }),
    60_000,
  )

  live(
    '--needs-you is the same answer narrowed, and every flag narrows it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* seed
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const needs = yield* notre('workstream', 'board', '--needs-you')
        assert.isTrue(needs.success, needs.output)
        assert.match(needs.stdout, /^Needs you · 2$/mu)
        assert.notInclude(needs.stdout, 'In progress · 1', 'the narrow answer is one group')
        assert.isFalse(needs.stdout.includes('eeee0005'), 'an item that owes the person nothing is out')

        const built = yield* notre('workstream', 'board', '--stage', 'built')
        assert.isTrue(built.success, built.output)
        assert.notInclude(built.stdout, 'Needs you', 'no row the stage does not name')

        const ask = yield* notre('workstream', 'board', '--kind', 'ask', '--limit', '1')
        assert.isTrue(ask.success, ask.output)
        assert.include(ask.stdout, 'aaaa0001')
        assert.notInclude(ask.stdout, 'eeee0005', 'kind ask drops every item')

        const found = yield* notre('workstream', 'board', '--query', 'palette')
        assert.isTrue(found.success, found.output)
        assert.include(found.stdout, 'cccc0003')
        assert.notInclude(found.stdout, 'aaaa0001')
      }),
    60_000,
  )

  live(
    'the asks listing takes the same filters and the same groups',
    () =>
      Effect.gen(function* () {
        const dirs = yield* seed
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const listed = yield* notre('workstream', 'asks', 'list', '--needs-you')
        assert.isTrue(listed.success, listed.output)
        assert.match(listed.stdout, /^Needs you · 2$/mu)
        assert.include(listed.stdout, 'notre workstream asks decide cccc0003 --words')
        assert.notInclude(listed.stdout, 'eeee0005', 'the listing holds asks only')
        assertFits(listed.stdout)
      }),
    60_000,
  )
})
