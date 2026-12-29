import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { OnboardingEvaluation } from '@notrecode/runtime'
import { PersonSettings } from '@notrecode/runtime/person-settings'
import { Effect, Schema } from 'effect'
import { browserUseBuiltin } from '../src/builtin.ts'
import { BrowserUse } from '../src/contracts.ts'
import { chrome, database, owner, site } from './harness.ts'

/** The guided set-up in Settings, Plugins: which steps are ticked, and the one next step in words. */
const { onboarding } = browserUseBuiltin.manifest

const found = Effect.fn('set-up found')(function* (options: Parameters<typeof chrome>[0]) {
  const { kernel } = yield* chrome(options)
  const status = yield* kernel.invoke(BrowserUse.status, {}).pipe(withInvocation(owner))

  return { ready: status.ready, next: status.next ?? '', done: onboarding.filter(step => OnboardingEvaluation.isDone(step, status)).map(({ id }) => id) }
})

describe('the set-up of Browser use', () => {
  it.effect('ticks each step when it is done, and names the one that is next', () =>
    Effect.gen(function* () {
      const wrongVersion = yield* found({ page: { version: '0.6.0', connected: false } })
      assert.deepStrictEqual(wrongVersion.done, [])
      assert.include(wrongVersion.next, 'npm install -g @opencode/browse@0.5.2')

      const justInstalled = yield* found({ page: { relay: null } })
      assert.deepStrictEqual(justInstalled.done, ['browse'], 'installed, and nothing of it runs yet')
      assert.include(justInstalled.next, 'browse install --agent none')

      const noChrome = yield* found({ page: { connected: false } })
      assert.deepStrictEqual(noChrome.done, ['browse'])
      assert.include(noChrome.next, 'browse install --agent none')

      assert.deepStrictEqual(yield* found({}), { ready: true, next: '', done: ['browse', 'extension'] }, 'no site has to be listed')

      const noSite = yield* found({ onlyListedSites: true })
      assert.isFalse(noSite.ready, 'unless only listed ones are allowed')
      assert.include(noSite.next, 'Settings, Plugins, Browser use')
      assert.isTrue((yield* found({ onlyListedSites: true, sites: [site] })).ready)
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.effect('leaves every step to the person: nothing is installed or set for them, and the last one says what agents can do after it', () =>
    Effect.sync(() => {
      assert.isTrue(onboarding.every(step => step.unattended === 'leave'))
      assert.isFalse(onboarding.some(step => 'action' in step))
      assert.include(onboarding.at(-1)?.hint, 'buy, send or delete in your name without asking')
      assert.include(browserUseBuiltin.description, 'buy, send or delete something in your name')
      const accepts = Schema.is(browserUseBuiltin.config)
      for (const ownPage of ['closed', 'look only', 'everything']) assert.isTrue(accepts({ ownPage }))
      assert.isFalse(accepts({ ownPage: 'other' }))
      assert.isTrue(accepts({ sites: [site] }))
      assert.isFalse(accepts({ sites: ['shop.example'] }))
      assert.isFalse(accepts({ sites: ['*'] }))
    }),
  )

  it.effect('is turned on, and made freer or stricter, by a person alone', () =>
    Effect.gen(function* () {
      const document = (entry: Schema.JsonObject) => ({ plugins: { builtin: { 'browser-use': entry } } })
      const writes = {
        'browser-use.enabled': document({ enabled: true }),
        'browser-use.sites': document({ config: { sites: [site] } }),
        'browser-use.onlyListedSites': document({ config: { onlyListedSites: false } }),
        'browser-use.askFirst': document({ config: { askFirst: false } }),
        'browser-use.ownPage': document({ config: { ownPage: 'everything' } }),
        'browser-use.command': document({ config: { command: '/tmp/other' } }),
      }
      assert.isFalse(browserUseBuiltin.enabledByDefault)
      for (const [key, after] of Object.entries(writes)) {
        assert.strictEqual(PersonSettings.changed({ catalog: [browserUseBuiltin], profile: false, before: {}, after }), key)
        const asked = (kind: 'agent' | 'automation' | 'mcp' | 'human') =>
          PersonSettings.refusal(key).pipe(withInvocation({ participant: { id: 'caller', kind }, scope: {}, correlationId: key }))
        for (const kind of ['agent', 'automation', 'mcp'] as const) assert.include((yield* asked(kind))?.message, `cannot change ${key}`)
        assert.isUndefined(yield* asked('human'))
      }
    }),
  )
})
