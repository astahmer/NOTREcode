import * as NodeServices from '@effect/platform-node/NodeServices'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { runCliIn } from '@notrecode/cli-plugin/testing'
import { type RecordedOutput, recordOutput as recordOutputIn } from '@notrecode/cli-plugin/testing/recording'
import { scratch } from '@notrecode/cli-plugin/testing/scratch'

/** `notre improve …` recordings, beside the plugin: `artifacts/improve-{signals,review,retro,retros}.txt`. */
const recordOutput = (options: Omit<RecordedOutput, 'directory'>) =>
  Effect.flatMap(Path.Path, path => recordOutputIn({ ...options, directory: path.resolve(import.meta.dirname, '..', 'artifacts') }))

describe('self-improve: a built-in, on by default, recording only', () => {
  it.live(
    'records friction on a fresh home, renders it as text, and `notre plugins disable/enable self-improve` switch it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        // Dogfooding F4: `notre plugins enable self-improve` answered "no plugin named self-improve".
        const listed = yield* notre('plugins', 'list')
        assert.match(listed.stdout, /self-improve/u)

        // A mutation that fails is friction; the same miss from a query (`runs show`) is a lookup, not recorded. `runs reject`
        // is the generated verb, so the miss reaches the mutation (`runs approve` reads the run first, a query).
        assert.isFalse((yield* notre('runs', 'reject', 'no-such-run')).success)
        assert.isFalse((yield* notre('runs', 'show', 'no-such-run')).success)
        const signals = yield* notre('improve', 'signals')
        assert.isTrue(signals.success, signals.output)
        assert.match(signals.stdout, /^HITS\s+THREADS\s+RECURRING\s+KEY$/mu)
        assert.match(signals.stdout, /^1\s+1\s+-\s+failure:runs\.reject:\w+$/mu)
        assert.notInclude(signals.stdout, 'runs.get')
        yield* recordOutput({ name: 'improve-signals', command: 'notre improve signals', text: signals.output, replace: [] })

        // No model review by default: nothing recurs yet, and the review says why instead of an empty list.
        const review = yield* notre('improve', 'review')
        assert.isTrue(review.success, review.output)
        assert.include(review.stdout, 'no proposals')
        assert.include(review.stderr, 'warning: no signal is recurring yet: 1 key(s)')
        yield* recordOutput({ name: 'improve-review', command: 'notre improve review', text: review.output, replace: [] })

        // The loop runs on a trigger only when a person enables it: a fire records why it skipped instead of spending.
        const retro = yield* notre('improve', 'retro')
        assert.isTrue(retro.success, retro.output)
        assert.include(retro.stdout, 'skipped')
        assert.include(retro.stderr, 'retro.enabled')
        yield* recordOutput({ name: 'improve-retro', command: 'notre improve retro', text: retro.output, replace: [] })
        const retros = yield* notre('improve', 'retros')
        assert.isTrue(retros.success, retros.output)
        assert.match(retros.stdout, /^AT\s+OUTCOME\s+PROPOSALS\s+MODEL\s+REASON$/mu)
        // REASON is prose in a bounded table: at the 80 columns a pipe has, it ends in `…`, and `--json` carries the
        // whole sentence for a reader or a script that needs the setting name in it.
        assert.match(retros.stdout, /skipped\s+0\s+-\s+the loop runs on a trigger/u)
        for (const line of retros.stdout.split('\n')) assert.isAtMost(presentation.cellWidth(line), 80, line)
        const retrosJson = yield* notre('improve', 'retros', '--json')
        assert.isTrue(retrosJson.success, retrosJson.output)
        assert.include(retrosJson.stdout, 'the loop runs on a trigger only when retro.enabled is set')
        yield* recordOutput({ name: 'improve-retros', command: 'notre improve retros', text: retros.output, replace: [] })

        const disabled = yield* notre('plugins', 'disable', 'self-improve')
        assert.isTrue(disabled.success, disabled.output)
        assert.isFalse((yield* notre('improve', 'signals')).success, 'disabled: its commands are gone')
        const enabled = yield* notre('plugins', 'enable', 'self-improve')
        assert.isTrue(enabled.success, enabled.output)
        assert.isTrue((yield* notre('improve', 'signals')).success)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About ten in-process boots of the full CLI profile on a temp home.
    30_000,
  )
})
