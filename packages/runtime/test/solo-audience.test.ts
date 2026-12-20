import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { notificationsAudience, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { Effect, Layer } from 'effect'
import { local, runtimeInfo } from '../src/index.ts'
import { soloAudience } from '../src/solo-audience.ts'
import { environment, platform, scratch } from './harness.ts'

const request = (audience: RouteRequest['audience']): RouteRequest => ({
  audience,
  kind: 'threads.mention',
  severity: 'blocking',
  subject: { kind: 'thread', id: 't1' },
})

/**
 * A solo home loads no roster plugin (multiplayer M34), yet its owner must still hear about a blocked run, a mention or
 * an approval: the runtime's `undecided` answer stands in for membership's owners there. Without it every notification
 * on a fresh home fails with `NotificationAudienceUnsupported` and the one person using it is never told.
 */
describe('solo notification audience', () => {
  it('answers the owners for Owner, Deciders and Thread, the named person and the caller as asked, and nobody for a team', () => {
    const owners = ['local', 'ada', 'local']
    const of = (audience: RouteRequest['audience']) => soloAudience({ request: request(audience), owners, caller: 'bot' })
    assert.deepStrictEqual(of({ _tag: 'Owner' }), ['ada', 'local'], 'owners once each, in a stable order')
    assert.deepStrictEqual(of({ _tag: 'Deciders', thread: 't1' }), ['ada', 'local'])
    assert.deepStrictEqual(of({ _tag: 'Thread', thread: 't1', except: 'ada' }), ['local'], 'the author is left out')
    assert.deepStrictEqual(of({ _tag: 'Participant', participant: 'zoe' }), ['zoe'])
    assert.deepStrictEqual(of({ _tag: 'Caller' }), ['bot'])
    assert.deepStrictEqual(of({ _tag: 'Team', team: 'core' }), [], 'a team needs the team plugin’s roster')
  })

  it.live('a fresh solo home routes an Owner notification to its owner, and still refuses a Team one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, { participant: { id: 'ada', kind: 'human' } })
      return yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const loaded = (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin
        assert.notInclude(loaded, 'members', 'the home is solo: no roster plugin answers')
        const caller = human('ada', { correlationId: 'corr-solo-audience' })
        const owners = yield* kernel.invoke(notificationsAudience, request({ _tag: 'Owner' })).pipe(withInvocation(caller))
        assert.deepStrictEqual(
          owners.map(owner => [owner.id, owner.kind]),
          [
            ['ada', 'human'],
            ['local', 'human'],
          ],
        )
        const team = yield* kernel.invoke(notificationsAudience, request({ _tag: 'Team', team: 'core' })).pipe(withInvocation(caller), Effect.flip)
        assert.strictEqual(team._tag, 'NotificationAudienceUnsupported')
      }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
    }).pipe(Effect.provide(platform)),
  )
})
