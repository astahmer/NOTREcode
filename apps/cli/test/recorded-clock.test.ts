import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const script = JSON.stringify([{ text: ['Counted.'], usage: { inputTokens: 40, outputTokens: 10 } }])

/**
 * A recording is compared line for line, so its clock cannot be the machine's: `runs timeline` printed the wall-clock
 * duration of each step, which differs every run and was the last churn left in `runs-inspector-session.txt`.
 */
describe('a recording boots on a fixed clock', () => {
  live(
    'the same turn records zero durations, however long the machine took',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scripted = yield* withScript(dirs, script)
        const notre = (args: ReadonlyArray<string>) =>
          runCliIn({ home: dirs.home, project: dirs.project, args, env: { ...scripted, NOTRECODE_SCREENSHOTS: '1' } })
        const chat = yield* notre(['chat', 'new', 'count the files'])
        assert.isTrue(chat.success, chat.output)
        const runId = /run ([\w-]+): completed/u.exec(chat.stderr)?.[1] ?? ''
        const timeline = yield* notre(['runs', 'timeline', runId])
        assert.isTrue(timeline.success, timeline.output)
        assert.match(timeline.stdout, /^run \S+ · agent\.turn · completed · 0ms$/mu)
        assert.deepStrictEqual(
          timeline.stdout.match(/\+\d+(?:\.\d)?m?s/gu)?.filter(offset => offset !== '+0ms'),
          [],
          'every offset is zero on a frozen clock',
        )
        // Every journal event shares the frozen instant: the timeline must keep the journal's order, not put the
        // run's `completed` state (the last event) before the activities it closed.
        const rows = timeline.stdout.split('\n').filter(row => /^\s+\+0ms\s/u.test(row))
        const completed = rows.findIndex(row => /state\s+completed/u.test(row))
        const firstActivity = rows.findIndex(row => /activity\s+step:1:model/u.test(row))
        assert.isAbove(firstActivity, -1, timeline.stdout)
        assert.isAbove(completed, firstActivity, 'the run completes after its activities')
      }),
    // Two in-process boots of the full CLI profile.
    40_000,
  )
})
