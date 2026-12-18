import { assert, describe, it } from '@effect/vitest'
import { bothViewports, desktop, openThreads, platform, servedSession, shootInto, waitStep } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M17 on the real app: "Here now" under the thread list names who else is where. One real `notre serve`
 * (a scratch home, the run's shared bundle) with presence on and a one-second heartbeat. The teammate reads a thread the
 * owner shared with her; the owner's sidebar, at 1280 and 390 px, lists her with the thread's title, and nothing of a
 * thread nobody else reads. A press on the title only opens the thread; a press on her opens it and follows her. Once she
 * closes her page, the section goes quiet.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/here-now-{desktop,phone}-01-mate-here.webp`.
 */

const CreatedThread = Schema.Struct({ id: Schema.String })

/** The page is signed in and live. */
const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

/** A thread nothing was sent in yet waits in the closed "Empty drafts" group: one press opens the group. */
const showRow = (page: Page, threadId: string) =>
  Effect.promise(async () => {
    const row = page.locator(`#threads li[data-thread="${threadId}"]`)
    const folded = page.locator('#threads [data-extra-group="drafts"] button[aria-expanded="false"]')
    await row.or(folded).first().waitFor({ state: 'attached', timeout: 30_000 })
    if ((await row.count()) === 0) await folded.click()
    await row.waitFor({ state: 'attached', timeout: 30_000 })
  })

const section = '[data-here-now="shown"]'
const entryOf = (follow: string) => `${section} li[data-here="${follow}"]`

describe('web: "Here now" in the sidebar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the owner sees where the teammate is, opens her thread from its title and follows her from her name, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            // Off in the shipped profile (fdd717fa76f6); a one-second heartbeat, so the section hears a reader arrive and leave within the waits.
            plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000 } } },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
          const shared = decode(yield* call('owner', 'threads.create', { title: 'Pairing notes' }))
          decode(yield* call('owner', 'threads.create', { title: 'Nobody here' }))
          yield* call('owner', 'threads.share', { thread: shared.id, with: 'mate' })

          // The teammate reads the shared thread: her header heartbeats a lease there.
          const mate = yield* open(desktop, 'mate')
          yield* Effect.promise(async () => mate.goto(await Effect.runPromise(loginLink('mate'))))
          yield* connected(mate)
          yield* showRow(mate, shared.id)
          yield* Effect.promise(() => mate.locator(`#threads li[data-thread="${shared.id}"] button`).first().click())
          yield* waitStep({ page: mate, step: 'the shared thread', locator: mate.locator(`[data-thread-panel="${shared.id}"]`), state: 'attached' })

          for (const viewport of bothViewports) {
            const owner = yield* open(viewport, `owner ${viewport.name}`)
            yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
            yield* connected(owner)
            if (viewport.touch === true) yield* openThreads(owner, viewport)
            const entry = owner.locator(entryOf('mate'))
            yield* waitStep({ page: owner, step: `the teammate in "Here now" (${viewport.name})`, locator: entry, state: 'visible' })
            assert.strictEqual(yield* Effect.promise(() => entry.locator('[data-part="here-thread"]').innerText()), 'Pairing notes', 'her thread is named')
            assert.include(
              yield* Effect.promise(() => entry.locator('[data-part="here-who"]').getAttribute('aria-label')),
              'Pairing notes',
              'a screen reader hears where she is',
            )
            assert.strictEqual(yield* Effect.promise(() => owner.locator(`${section} li`).count()), 1, 'nobody else is listed, the owner least of all')
            assert.notInclude(yield* Effect.promise(() => owner.locator(section).innerText()), 'Nobody here', 'a thread nobody else reads is not named')
            const box = yield* Effect.promise(() => entry.locator('[data-part="here-who"]').boundingBox())
            if (viewport.touch === true) {
              assert.isAtLeast(box?.height ?? 0, 44, 'a phone press lands on a 44 px target')
              const overflow = yield* Effect.promise(() =>
                owner.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
            }
            yield* shoot(owner, `here-now-${viewport.name}-01-mate-here.png`)

            // The title only opens her thread: nobody is followed.
            yield* Effect.promise(() => entry.locator('[data-part="here-thread"]').click())
            yield* waitStep({ page: owner, step: 'her thread, opened', locator: owner.locator(`[data-thread-panel="${shared.id}"]`), state: 'attached' })
            assert.strictEqual(yield* Effect.promise(() => owner.locator('#follow-frame').count()), 0, 'a press on the title follows no one')

            // Her name opens her thread and follows her.
            if (viewport.touch === true) yield* openThreads(owner, viewport)
            yield* Effect.promise(() => owner.locator(entryOf('mate')).locator('[data-part="here-who"]').click())
            yield* waitStep({ page: owner, step: 'following the teammate', locator: owner.locator('#follow-frame'), state: 'attached' })
            assert.include(yield* Effect.promise(() => owner.locator('#follow-frame').innerText()), 'Following', 'the follow frame names who is followed')
            yield* Effect.promise(() => owner.close())
          }

          // She closes her page: the section lets her go and draws nothing.
          yield* Effect.promise(() => mate.close({ runBeforeUnload: true }))
          const owner = yield* open(desktop, 'owner after')
          yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(owner)
          yield* waitStep({ page: owner, step: '"Here now" quiet again', locator: owner.locator(section), state: 'detached', timeout: 30_000 })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, four Chromium contexts: cross-process, on a loaded machine.
      240_000,
    )
  })
})
