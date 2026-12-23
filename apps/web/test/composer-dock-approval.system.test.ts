import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openSession, pageCaller, platform, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * The stack above the composer scrolls inside a fifth of the window (owner round 17), but a row waiting on a person —
 * a subagent parked on an approval — may take up to two fifths, so its question stays readable without scrolling the
 * stack (lead decision 2026-12-04). The child here is a real delegated run whose first call (`demo_write`) asks for
 * approval. Screenshots under `apps/web/artifacts/composer-dock/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify([{ match: 'Write the note', text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'hello' } }] }])

const Created = Schema.Struct({ id: Schema.String })
const Delegated = Schema.Struct({ children: Schema.Array(Schema.Struct({ threadId: Schema.String, runId: Schema.String })) })

describe('web: the stack above the composer makes room for a row waiting on a person', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a subagent parked on an approval lifts the stack’s cap from 20 % to 40 % of the window',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(script)
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            yield* fs.makeDirectory(path.join(paths.artifacts, 'composer-dock'), { recursive: true })
          }
          const setup = yield* open(viewports[0]!)
          const call = yield* pageCaller(setup)
          const created = yield* call('threads.create', { title: 'Dock approval scratch thread' })
          const thread = Schema.decodeUnknownSync(Created)(created.body).id
          const delegated = yield* call('agent.delegate', { threadId: thread, tasks: [{ task: 'Write the note to the file.', title: 'Write the note' }] })
          const child = Schema.decodeUnknownSync(Delegated)(delegated.body).children[0]
          assert.isDefined(child, 'agent.delegate started one child')
          yield* Effect.promise(() => setup.close())

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread)}`))
            const row = `[data-thread-panel="${thread}"] [data-dock-approval]:has([data-subagent-link])`
            yield* seeVisible(page, row, 30_000)
            const cap = yield* Effect.promise(() =>
              page.evaluate(selector => {
                const dock = document.querySelector(selector)?.closest<HTMLElement>('[data-part="thread-status"]')
                return dock === null || dock === undefined ? Number.NaN : Number.parseFloat(globalThis.getComputedStyle(dock).maxHeight)
              }, row),
            )
            assert.isAbove(cap, viewport.height * 0.2 + 1, `a row waiting on a person lifts the 20 % cap (${cap} of ${viewport.height})`)
            assert.isAtMost(cap, viewport.height * 0.4 + 1, `the stack still takes at most 40 % (${cap} of ${viewport.height})`)
            yield* paths.shoot(page, `composer-dock/${viewport.name}-01-subagent-approval.png`)
          }
          yield* call('runs.cancel', { runId: child?.runId ?? '' }).pipe(Effect.ignore)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, a delegated child run, two viewports.
      120_000,
    )
  })
})
