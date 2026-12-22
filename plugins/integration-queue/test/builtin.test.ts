import { assert, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { integrationQueueBuiltin } from '../src/builtin.ts'
import { integrationExposureEntries } from '../src/exposures.ts'

/**
 * The entry ships on by default (the orchestrator's decision, `plans/work/one-landing-path.md` Q1; the owner may veto it):
 * every Land reaches its base through `landing.enqueue`, which this plugin implements, so an installation that boots
 * without the queue cannot land anything at all. The off switch stays the ordinary one — `notre plugins disable
 * integration-queue`, or `plugins.builtin.integration-queue.enabled: false` — and `packages/runtime/test/config.test.ts`
 * proves a profile that takes it still boots everything else (golden rule 1). Its own defaults need nothing configured,
 * so an empty settings block has to load it: a fresh home has no `integration-queue` entry to read.
 */
it.effect('ships on by default and loads from an empty config, so a fresh installation can land a thread', () =>
  Effect.gen(function* () {
    assert.strictEqual(integrationQueueBuiltin.id, 'integration-queue')
    assert.isTrue(integrationQueueBuiltin.enabledByDefault, 'a fresh install loads the queue: Land arrives through landing.enqueue')
    // The closure a fresh boot resolves: `workspace` brings `tools` and `threads`, which is what a landing rebases onto.
    assert.deepStrictEqual(integrationQueueBuiltin.manifest.requires.plugins, ['runs', 'workspace'])
    const config = yield* Schema.decodeUnknownEffect(integrationQueueBuiltin.config)({})
    const [plugin] = yield* Effect.promise(() => integrationQueueBuiltin.load(config))
    assert.strictEqual(plugin?.id, 'integration-queue')
    assert.isTrue(
      integrationExposureEntries.some(entry => 'operation' in entry && entry.operation === 'landing.enqueue'),
      'the queue exposes landing.enqueue, the operation a Land arrives on',
    )
  }),
)
