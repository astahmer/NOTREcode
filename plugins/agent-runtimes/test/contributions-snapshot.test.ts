import * as NodeServices from '@effect/platform-node/NodeServices'
import { EventBuses } from '@notrecode/events-bus'
import { assert, describe, it } from '@effect/vitest'
import type { Contribution, EachContribution } from '@notrecode/kernel/contribution'
import { defineOperation, type AnyOperation } from '@notrecode/kernel/operation'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { claudeCodeRuntime, codexRuntime } from '../src/index.ts'
import { runtimeContributionDomains } from '../src/plugin.ts'

/**
 * What one runtime registers, as the setup effect hands it to the kernel: ordered, with the phase and the name each
 * contribution registers under. The expected lists were captured on `main@origin` before `plugin.ts` was split into
 * `contributions/` (D2, research/lead-tools/refusal-2pct/briefs/conflicts-registry-split.md), so this test fails if the split
 * drops, adds, renames or reorders one row.
 *
 * An `each` row (a `whenLoaded` contribution) has no operation id of its own: it is built for whichever operation it
 * selects, so `build` is called with a probe operation, which `whenLoaded` ignores.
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
    Effect.provide(Layer.mergeAll(NodeServices.layer, EventBuses.layerInProcess())),
  )

describe('the registrations of agent-runtimes, unchanged by the split of plugin.ts into contributions/', () => {
  it.effect('a Claude Code runtime registers the same contributions, in the same order', () =>
    Effect.map(registrationsOf(claudeCodeRuntime({ binary: 'claude', args: [], claudeSessions: true, maxWarmIdleSessions: 1 }).setup), registered =>
      assert.deepStrictEqual(registered, [
        '(when loaded) finalize ui-agent-runtimes-claude-code',
        '(when loaded) finalize claude-code',
        '(when loaded) finalize claude-code',
        'runs.body impl agent.external.claude-code keys=agent.external.claude-code',
        'runs.kinds finalize agent.external.claude-code',
        'runs.body impl agent.external.claude-code.background keys=agent.external.claude-code.background',
        'runs.kinds finalize agent.external.claude-code.background',
        'agent.run impl claude-code strength=normal keys=claude-code',
        'agent.run admit claude-code-model',
        'runs.start admit claude-code-model',
        'agents.list finalize claude-code',
        'agents.get around claude-code band=policy',
        'agent.steer around claude-code band=default',
        'agent.steer.deliver around claude-code band=policy',
        '(when loaded) around claude-code band=policy',
        '(when loaded) around claude-code band=policy',
        'runs.retry around claude-code band=policy',
        'runs.stop around claude-code band=policy',
        'runs.release finalize claude-code',
        'runs.recover observe claude-code-keeper-wakes-after-recovery',
        'runs.recover observe claude-code-unread-input',
        'agent.interrupt around claude-code band=policy',
        '(when loaded) around claude-code band=policy',
        'agent.backgroundCommands around claude-code band=policy',
        'agent.stopBackgroundCommand around claude-code band=policy',
        'agent.external.sessions.unposted impl claude-code',
        'agent.external.cacheWarm.claim impl claude-code',
        'agent.external.sessions.wake impl claude-code',
        '(when loaded) finalize claude-code',
      ]),
    ),
  )

  it.effect('a Codex runtime registers the same contributions, in the same order', () =>
    Effect.map(registrationsOf(codexRuntime({ binary: 'codex', args: [] }).setup), registered =>
      assert.deepStrictEqual(registered, [
        '(when loaded) finalize ui-agent-runtimes-codex',
        '(when loaded) finalize codex',
        '(when loaded) finalize codex',
        'runs.body impl agent.external.codex keys=agent.external.codex',
        'runs.kinds finalize agent.external.codex',
        'runs.body impl agent.external.codex.background keys=agent.external.codex.background',
        'runs.kinds finalize agent.external.codex.background',
        'agent.run impl codex strength=normal keys=codex',
        'agent.run admit codex-model',
        'runs.start admit codex-model',
        'agents.list finalize codex',
        'agents.get around codex band=policy',
        'agent.steer around codex band=default',
        'agent.steer.deliver around codex band=policy',
        '(when loaded) around codex band=policy',
        '(when loaded) around codex band=policy',
        'runs.retry around codex band=policy',
        'runs.stop around codex band=policy',
        'runs.release finalize codex',
        'runs.recover observe codex-keeper-wakes-after-recovery',
        'runs.recover observe codex-unread-input',
        'agent.interrupt around codex band=policy',
        '(when loaded) around codex band=policy',
        'agent.backgroundCommands around codex band=policy',
        'agent.stopBackgroundCommand around codex band=policy',
        '(when loaded) finalize codex',
        'agent.codex.guardHook admit person-only',
        'agent.codex.guardHook impl codex',
      ]),
    ),
  )

  it.effect('every file of contributions/ is a domain the plugin composes, or one of its two shared helpers', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const directory = path.join(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '..', 'src', 'contributions')
      const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.ts')).toSorted()
      const composed = [...runtimeContributionDomains.map(domain => domain.file), 'run-common.ts', 'sources.ts'].toSorted()

      assert.deepStrictEqual(
        names,
        composed,
        'a contribution file nobody composes would never register: add its domain to runtimeContributionDomains in src/plugin.ts, or delete it',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
