import * as NodeServices from '@effect/platform-node/NodeServices'
import { EventBuses } from '@notrecode/events-bus'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { assert, describe, it } from '@effect/vitest'
import type { Contribution, EachContribution } from '@notrecode/kernel/contribution'
import { defineOperation, type AnyOperation } from '@notrecode/kernel/operation'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { agentLoopPlugin, agentLoopContributionDomains } from '../src/plugin.ts'

/**
 * What the agent loop registers, as the setup effect hands it to the kernel: ordered, with the phase and the name each
 * contribution registers under. The expected list was captured on `main@origin` before `plugin.ts` was split into
 * `contributions/` (D2, research/lead-tools/refusal-2pct/briefs/conflicts-registry-split.md), so this test fails if the split
 * drops, adds, renames or reorders one row.
 *
 * An `each` row (a `whenLoaded` or `contributeEach` contribution) has no operation id of its own: it is built for
 * whichever operation it selects, so `build` is called with a probe operation, which those selectors ignore.
 */
const probe: AnyOperation = defineOperation({ id: 'probe', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({}) })

const describeContribution = (entry: Contribution | EachContribution): string => {
  const wrapped = 'operationId' in entry
  const spec = wrapped ? entry.spec : entry.build(probe)
  const band = 'band' in spec ? spec.band : undefined
  const strength = 'strength' in spec ? spec.strength : undefined
  const keys = 'match' in spec ? spec.match?.keys : undefined
  const parts = [
    wrapped ? entry.operationId : '(when loaded)',
    spec.phase,
    spec.name,
    band === undefined ? '' : `band=${band}`,
    strength === undefined ? '' : `strength=${strength}`,
    keys === undefined ? '' : `keys=${keys.join(',')}`,
  ]

  return parts.filter(part => part !== '').join(' ')
}

const registrationsOf = <E, R>(setup: Effect.Effect<ReadonlyArray<Contribution | EachContribution>, E, R>) =>
  Effect.scoped(setup).pipe(
    Effect.map(list => list.map(describeContribution)),
    Effect.provide(Layer.mergeAll(NodeServices.layer, EventBuses.layerInProcess(), SqlitePlatform.node({ filename: ':memory:' }))),
  )

describe('the registrations of agent-loop, unchanged by the split of plugin.ts into contributions/', () => {
  it.effect('the loop registers the same contributions, in the same order', () =>
    Effect.map(registrationsOf(agentLoopPlugin().setup), registered =>
      assert.deepStrictEqual(registered, [
        'turns.summary impl messages strength=default',
        'turns.timing impl journal strength=default',
        '(when loaded) finalize expose-turn-summary',
        '(when loaded) finalize ui-agent-loop-turn-summary',
        '(when loaded) finalize ui-agent-loop-timeline',
        '(when loaded) finalize ui-agent-loop-tools',
        '(when loaded) finalize ui-agent-loop-composer',
        '(when loaded) finalize ui-agent-loop-status',
        '(when loaded) finalize ui-agent-loop-run-control',
        '(when loaded) finalize ui-agent-loop-review',
        '(when loaded) finalize answers-by-question',
        'questions.ask impl sqlite strength=default',
        'questions.answer impl sqlite strength=default',
        'questions.answerMany impl sqlite strength=default',
        'questions.proposeAnswer impl sqlite strength=default',
        'questions.withdraw impl sqlite strength=default',
        'questions.link impl sqlite strength=default',
        'questions.unlink impl sqlite strength=default',
        'questions.get impl sqlite strength=default',
        'questions.batch impl sqlite strength=default',
        'questions.pending impl sqlite strength=default',
        'questions.answerSubagent impl sqlite strength=default',
        'questions.escalate impl sqlite strength=default',
        'questions.watch impl pubsub',
        'questions.list impl sqlite strength=default',
        'questions.waiting impl sqlite strength=default',
        'questions.board impl sqlite strength=default',
        '(when loaded) finalize readable-threads band=policy',
        'questions.reviewed impl sqlite strength=default',
        'questions.mark impl sqlite strength=default',
        'questions.sendReview impl sqlite strength=default',
        'questions.replacePicture impl sqlite strength=default',
        'questions.markMockup impl sqlite strength=default',
        'questions.sendMockup impl sqlite strength=default',
        '(when loaded) finalize questions-pending',
        '(when loaded) finalize decision-callers-agent-loop',
        '(when loaded) finalize ui-agent-loop-questions',
        '(when loaded) finalize expose-questions',
        'agent.steer around agent-queue-left-behind band=outermost',
        'agent.turn.ending impl native strength=default',
        'agent.turn.room impl native strength=default',
        'agent.queue.list impl native strength=default',
        'agent.queue.find impl native strength=default',
        'agent.queue.add impl native strength=default',
        'agent.queue.remove impl native strength=default',
        'agent.queue.move impl native strength=default',
        'agent.queue.send impl native strength=default',
        'agent.queue.sendAll impl native strength=default',
        'agent.queue.pause impl native strength=default',
        'agent.queue.resume impl native strength=default',
        'agent.queue.transfer impl native strength=default',
        '(when loaded) finalize agent-loop-failed-turn',
        '(when loaded) finalize agent-loop-mention-snapshots',
        '(when loaded) finalize agent-loop-state',
        '(when loaded) finalize agent-loop-attention',
        '(when loaded) finalize agent-loop-running',
        '(when loaded) around agent-loop-runs',
        '(when loaded) finalize agent-loop-used',
        '(when loaded) finalize agent-loop-state',
        '(when loaded) finalize ui-agent-loop-commands',
        'runs.body impl agent.turn keys=agent.turn',
        'runs.forkInput impl agent.turn keys=agent.turn',
        'runs.kinds finalize agent.turn',
        'agent.run impl native strength=default',
        'agent.cliFallback impl native strength=default',
        'agent.steer impl native strength=default',
        'agent.interrupt admit person-forces',
        'agent.interrupt impl native strength=default',
        'runs.stop around agent-loop-background-commands band=policy',
        'agent.backgroundCommands admit own-person-or-agent',
        'agent.backgroundCommands impl native strength=default',
        'agent.stopBackgroundCommand admit own-person-or-agent',
        'agent.stopBackgroundCommand impl native strength=default',
        'agent.steer.deliver impl native strength=default',
        'agents.list impl configured strength=default',
        'agent.context.inject admit running-step-only',
        'agent.context.inject impl snapshot strength=default',
        '(when loaded) prepare preset-role',
        'agent.stopCheck impl stop strength=default',
        'agent.turn.admits impl everyone strength=default',
        'agent.turn.person impl thread-turn strength=default',
        'agents.get impl configured strength=default',
        'agents.ofThread impl configured strength=default',
        'agent.context impl native strength=default',
        'agent.tools impl native strength=default',
        'context.compact impl summarize strength=default',
        'agent.compactAndContinue impl compact-and-retry strength=default',
        'agent.startNewThread impl new-thread strength=default',
        'agent.mode impl thread-setting strength=default',
        '(when loaded) around remember-folder-mode',
        '(when loaded) around remembered-folder-mode',
        'agent.plan.approve impl native strength=default',
        '(when loaded) finalize expose-agent-loop',
        '(when loaded) finalize expose-agent-loop-catalog',
        'agent.events impl live',
        'agent.threadRoute impl native strength=default',
        '(when loaded) around last-answered',
        'agent.prompt impl native strength=default',
        'agent.writers impl none strength=default',
        'agent.onlyReads impl report strength=default',
        'agent.steer around agent-own-turn band=policy',
        'agent.run around agent-own-turn band=policy',
      ]),
    ),
  )

  it.effect('every file of contributions/ is a domain the plugin composes, or one of its two shared helpers', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const directory = path.join(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '..', 'src', 'contributions')
      const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.ts')).toSorted()
      const composed = [...agentLoopContributionDomains.map(domain => domain.file), 'run-common.ts', 'sources.ts'].toSorted()

      assert.deepStrictEqual(
        names,
        composed,
        'a contribution file nobody composes would never register: add its domain to agentLoopContributionDomains in src/plugin.ts, or delete it',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
