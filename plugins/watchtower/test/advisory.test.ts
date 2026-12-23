import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Queue } from 'effect'
import { decideAsk, DecideRefused } from '@notrecode/decide/contracts'
import { decidePlugin } from '@notrecode/decide'
import { readVerdict } from '@notrecode/decide'
import { catalog } from '../src/catalog.ts'
import type { Signal } from '../src/contracts.ts'
import { Extractors, type Judge } from '../src/extract.ts'
import { labeledSignals } from './fixtures/labeled-signals.ts'

/**
 * The advisory judge (`watchtower.advisory: 'decide'`): a weak detection is put to `decide.ask` and the verdict is
 * recorded beside the rule's status. The judges here answer through `plugins/decide/src/rules.ts`, the seam's own
 * parsing, so no model and no network are involved; `decidePlugin()` provides the seam they answer through.
 */

/** What the judges were asked, recorded where the call runs, so a count needs no scheduling to be exact. */
interface Asked {
  readonly calls: Array<string>
}

/** One verdict, read by the seam's own parser: an answer the seam could not read fails the fixture, never passes. */
const labeled = (answered: { readonly verdict: 'pass' | 'fail'; readonly reason: string }) => {
  const read = readVerdict(JSON.stringify(answered))
  if (read._tag !== 'Verdict') throw new Error(`the fixture answered outside the seam's shape: ${read._tag}`)
  return { verdict: read.verdict, reason: read.reason, decidedBy: 'fixture/rules', model: null, costMicros: 0 }
}

/** A rules judge: answers from a fixed rule, overriding the seam's model turn (`decide/judge-turn`). */
const rulesJudge = (asked: Asked, answered: (question: string) => { readonly verdict: 'pass' | 'fail'; readonly reason: string }) =>
  definePlugin({
    id: 'fixture-rules-judge',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(decideAsk).impl({
        name: 'rules',
        overrides: ['decide/judge-turn'],
        run: input => Effect.sync(() => asked.calls.push(input.question)).pipe(Effect.map(() => labeled(answered(input.question)))),
      }),
    ]),
  })

/** A judge that abstains, as an installation with no model would: the call fails, the rule's status stands. */
const refusingJudge = (asked: Asked) =>
  definePlugin({
    id: 'fixture-refusing-judge',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(decideAsk).impl({
        name: 'refusing',
        overrides: ['decide/judge-turn'],
        run: input =>
          Effect.sync(() => asked.calls.push(input.question)).pipe(
            Effect.andThen(
              Effect.fail(
                new DecideRefused({
                  answer: '',
                  reason: 'empty',
                  message: 'the fixture judge answers nothing',
                  hint: 'configure a judge, or leave watchtower.advisory off',
                }),
              ),
            ),
          ),
      }),
    ]),
  })

/** Reports every `decide.ask` that started through an observer, so an advisory that is off can be shown to ask nothing. */
const callCounter = (started: Queue.Queue<string>) =>
  definePlugin({
    id: 'fixture-judge-counter',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(decideAsk).observe({
        name: 'count',
        tap: event => (event._tag === 'Started' ? Queue.offer(started, event.input.question) : Effect.void),
      }),
    ]),
  })

const startedCalls = (started: Queue.Queue<string>) => Effect.map(Queue.takeAll(started), chunk => [...chunk])

/** A weak `yes` (two independent weak signals, no command or package) and a `partial`: the two detections a judge sees. */
const weakSignals: ReadonlyArray<Signal> = [
  { kind: 'heading', text: 'Skills', location: 'README.md' },
  { kind: 'changelog', text: 'New skills picker', location: 'CHANGELOG.md' },
  { kind: 'flag', text: '--plan Start in plan mode (restricted exploration and planning)', location: 'pi --help' },
]

const withJudge = <A>(input: {
  readonly judge: ReturnType<typeof rulesJudge> | ReturnType<typeof refusingJudge>
  readonly started: Queue.Queue<string>
  readonly use: (judge: Judge) => Effect.Effect<A>
}) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([decidePlugin(), input.judge, callCounter(input.started)])
    return yield* input.use(Extractors.kernelJudge(kernel))
  })

describe('watchtower advisory', () => {
  it.effect('keeps a weak yes and records the judge’s no beside it', () => {
    const asked: Asked = { calls: [] }
    return Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>()
      const detections = Extractors.detect(catalog, weakSignals)
      const result = yield* withJudge({
        judge: rulesJudge(asked, () => ({ verdict: 'fail', reason: 'the evidence only mentions the feature' })),
        started,
        use: judge => Extractors.advise({ features: catalog, detections, mode: 'decide', judge }),
      })
      const skills = result.get('skills')
      assert.strictEqual(skills?.status, 'yes', 'the rule answered yes on two weak signals, and keeps that status')
      assert.deepStrictEqual(
        skills?.advice,
        { status: 'no', reason: 'the evidence only mentions the feature', decidedBy: 'fixture/rules' },
        'the verdict sits beside the status instead of replacing it',
      )
      assert.strictEqual(result.get('plan-mode')?.status, 'partial', 'a partial is not promoted by a no')
      assert.strictEqual(result.get('plan-mode')?.advice?.status, 'no')
      assert.lengthOf(asked.calls, 2, 'only the weak detections are judged')
      assert.lengthOf(yield* startedCalls(started), 2, 'the seam is observed on every call')
    })
  })

  it.effect('asks no judge at all when the advisory is off', () => {
    const asked: Asked = { calls: [] }
    return Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>()
      const detections = Extractors.detect(catalog, weakSignals)
      const result = yield* withJudge({
        judge: rulesJudge(asked, () => ({ verdict: 'fail', reason: 'unused' })),
        started,
        use: judge => Extractors.advise({ features: catalog, detections, mode: 'off', judge }),
      })
      assert.lengthOf(asked.calls, 0, 'off means no decide.ask call')
      assert.strictEqual(yield* Queue.size(started), 0, 'and nothing for the observer to see')
      assert.isUndefined(result.get('skills')?.advice)
      assert.strictEqual(result.get('skills')?.status, 'yes')
    })
  })

  it.effect('keeps the rule’s result when the judge abstains', () => {
    const asked: Asked = { calls: [] }
    return Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>()
      const detections = Extractors.detect(catalog, weakSignals)
      const result = yield* withJudge({
        judge: refusingJudge(asked),
        started,
        use: judge => Extractors.advise({ features: catalog, detections, mode: 'decide', judge }),
      })
      assert.lengthOf(asked.calls, 2, 'the calls were made and refused')
      assert.isUndefined(result.get('skills')?.advice, 'a refusal records no verdict')
      assert.strictEqual(result.get('skills')?.status, 'yes')
      assert.strictEqual(result.get('plan-mode')?.status, 'partial')
    })
  })

  it.effect('records a labeled corpus beside the rule’s status, never in place of it', () => {
    const asked: Asked = { calls: [] }
    const names = new Map(catalog.map(feature => [feature.id, feature.name]))
    const rows = labeledSignals.map(row => ({
      name: names.get(row.feature) ?? row.feature,
      verdict: row.labeled === 'yes' ? ('pass' as const) : ('fail' as const),
      note: row.note,
    }))
    return Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>()
      const judged = yield* withJudge({
        judge: rulesJudge(asked, question => {
          const row = rows.find(candidate => question.includes(candidate.name))
          return row === undefined ? { verdict: 'fail', reason: 'no label for this feature' } : { verdict: row.verdict, reason: row.note }
        }),
        started,
        use: judge =>
          Effect.forEach(labeledSignals, row =>
            Effect.gen(function* () {
              const detections = Extractors.detect(catalog, row.signals)
              const result = yield* Extractors.advise({ features: catalog, detections, mode: 'decide', judge })

              const detection = result.get(row.feature)
              if (detection === undefined) throw new Error(`no detection for ${row.feature}`)
              return { row, detection, rule: detections.get(row.feature) }
            }),
          ),
      })
      for (const { row, detection, rule } of judged) {
        assert.strictEqual(detection.status, rule?.status, `${row.feature}: the advisory never rewrites the rule's status`)
        if (rule?.status === 'partial' || (rule?.status === 'yes' && rule.strong === false)) {
          assert.strictEqual(detection.advice?.status, row.labeled, `${row.feature}: the label is recorded as advice`)
          assert.strictEqual(detection.advice?.reason, row.note)
        } else {
          assert.isUndefined(detection.advice, `${row.feature}: a strong or empty detection is not judged`)
        }
      }
      assert.lengthOf(asked.calls, 2, 'skills (a weak yes) and plan-mode (a partial) are judged; the mcp command is proof')
    })
  })
})
