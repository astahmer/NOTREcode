import { assert, describe, it } from '@effect/vitest'
import { DraftDocuments, draftsList, draftsOpen } from '@notrecode/drafts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Layer } from 'effect'
import { local, type ProfileOptions, type Runtime, runtimeInfo } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'
import { human } from '@notrecode/kernel-test/invocation'

const session = <A, E>(options: { readonly home: string; readonly profile?: ProfileOptions; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

const alice = human('local', { correlationId: 'corr-drafts-lazy' })

/**
 * Yjs costs ~240 ms cold (measured in a vitest worker by the change that turned drafts on by default), so a boot that
 * enables drafts and never edits one must not evaluate it: AGENTS.md golden rule 10, "unused features cost nothing at
 * startup". `DraftDocuments.loaded` is the drafts package's own record of the cached dynamic import, so a static import anywhere in
 * the drafts plugin would leave it false and this test would pass while the boot paid: the drafts package's own test
 * also pins that its only Yjs import is a type import and one dynamic loader.
 */
describe('the drafts built-in at boot', () => {
  it.live(
    'enables drafts without evaluating Yjs, and evaluates it on the first operation that owns a document',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // A shared installation: a solo home leaves drafts off until the first Share (multiplayer M34).
        yield* dirs.writeJson(dirs.installationFile, { sharing: true })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const info = yield* kernel.invoke(runtimeInfo, {})
            assert.include(info.plugins.builtin, 'drafts', 'drafts is on by default once the installation shares')
            // Test files share one module graph (`isolate: false`), so an earlier file in this worker may already have
            // evaluated Yjs. Forget it first: `loaded` is one-way, so only this boot can then answer for itself.
            DraftDocuments.forgetLoaded()
            assert.isFalse(DraftDocuments.loaded(), 'booting the runtime with drafts enabled evaluated no Yjs')

            // Metadata only: this query must not pay for the CRDT either.
            const listed = yield* kernel.invoke(draftsList, {})
            assert.deepStrictEqual(listed.drafts, [])
            assert.isFalse(DraftDocuments.loaded(), 'drafts.list evaluated no Yjs')

            // The composer's get-or-create builds a document, so this is the first call that needs the CRDT.
            yield* kernel.invoke(draftsOpen, { thread: 'thread-1', purpose: 'composer' }).pipe(withInvocation(alice))
            assert.isTrue(DraftDocuments.loaded(), 'drafts.open evaluated Yjs')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Booting the whole runtime plus Yjs's first cold import measured ~2.3 s on a loaded machine (load ~20); the default
    // 2 s is about the boot alone.
    10_000,
  )
})
