import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const twoPanels = JSON.stringify({
  version: 2,
  layout: {
    root: {
      _tag: 'Branch',
      orientation: 'row',
      children: [
        { size: 0.5, node: { _tag: 'Leaf', group: 'g1' } },
        { size: 0.5, node: { _tag: 'Leaf', group: 'g3' } },
      ],
    },
    groups: { g1: { id: 'g1', panels: ['p0'], active: 'p0' }, g3: { id: 'g3', panels: ['p2'], active: 'p2' } },
    panels: { p0: { id: 'p0', kind: 'thread', params: { threadId: 't1' } }, p2: { id: 'p2', kind: 'backlog', params: {} } },
    floating: [],
    active: 'g1',
    maximized: null,
    seq: 4,
  },
  states: {},
})

describe('notre docklayout', () => {
  it.live(
    'saves, lists, reads and removes layout presets, reads a device layout and lists UI contributions from the generated commands',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const transcript: Array<string> = []
        const run = (...args: ReadonlyArray<string>) =>
          Effect.tap(notre(...args), result =>
            Effect.sync(() => {
              const shown = result.failure === undefined ? result.output.trim() : `error: ${result.failure.message}\n${result.failure.hint}`
              transcript.push(
                `$ notre ${args.map(arg => (arg.startsWith('{') ? '\'{"document":…}\'' : arg)).join(' ')}\n${shown.replace(/\b1\d{12}\b/gu, '<epoch>')}\n`,
              )
            }),
          )

        const saved = yield* run('docklayout', 'presets', 'save', 'Review', '--input', `{"document":${twoPanels}}`)
        assert.isTrue(saved.success, saved.output)
        const listed = yield* run('docklayout', 'presets', 'list')
        assert.isTrue(listed.success, listed.output)
        assert.match(listed.stdout, /Review\t2 panels\t/)
        const read = yield* run('docklayout', 'presets', 'get', 'Review', '--json')
        assert.include(read.stdout, '"kind": "backlog"')

        const broken = yield* run('docklayout', 'presets', 'save', 'Broken', '--input', `{"document":${twoPanels.replace('"active":"g1"', '"active":"g9"')}}`)
        assert.isFalse(broken.success, 'an invalid tree is refused at the boundary')

        const device = yield* run('docklayout', 'get', '--device', 'laptop')
        assert.isTrue(device.success, device.output)
        assert.include(device.stdout, 'null')

        const contributions = yield* run('ui', 'contributions')
        assert.isTrue(contributions.success, contributions.output)

        const refused = yield* run('docklayout', 'presets', 'remove', 'Review')
        assert.isFalse(refused.success)
        const removed = yield* run('docklayout', 'presets', 'remove', 'Review', '--yes')
        assert.isTrue(removed.success, removed.output)

        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'docklayout-presets',
          command: 'notre docklayout … (one home: save, list, get, refused save, device layout, ui contributions, remove)',
          text: transcript.join('\n'),
          replace: [[dirs.root, '<root>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Eight in-process boots of the CLI profile against one scratch home.
    60_000,
  )
})
