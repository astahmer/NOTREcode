import { assert, describe, it } from '@effect/vitest'
import { desktop, phone, platform, servedSession, shootInto } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Deferred, Effect, Path, Schema } from 'effect'

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/**
 * Two people of one thread open its board: what one points at and selects shows on the other's screen, with their
 * name and colour, on a desktop and on a phone. A real `notre serve`, presence on with its default: people show where
 * they are. Pictures under `plugins/whiteboard/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const waitFor = (page: Page, selector: string, state: 'visible' | 'attached' = 'visible') =>
  Effect.promise(() => page.locator(selector).first().waitFor({ state, timeout: 60_000 }))

const openBoard = (page: Page, link: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.goto(link))
    // A phone draws the connection dot in the Search screen's App group, parked while that screen is shut: there, not visible.
    yield* waitFor(page, '#connection[data-status="connected"]', 'attached')
    yield* Effect.promise(() => page.goto(new URL('/?view=whiteboard', link).href))
    yield* waitFor(page, '[data-board-action="open"]')
    yield* Effect.promise(() => page.locator('[data-board-action="open"]').first().click())
    yield* waitFor(page, '[data-board-canvas] canvas')
  })

describe('web: the people on a shared board', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows where the other person points and what they selected, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            // Presence comes on once the installation has people; this scratch one is turned on by hand.
            plugins: {
              whiteboard: { enabled: true, config: {} },
              'shared-panels': { enabled: true, config: {} },
              presence: { enabled: true, config: {} },
            },
          })
          yield* call('owner', 'participants.set', { name: 'Sam' })
          yield* call('mate', 'participants.set', { name: 'Lee' })
          // The board belongs to a thread shared with Lee: both may draw on it.
          const thread = Schema.decodeUnknownSync(Created)(yield* call('owner', 'threads.create', { title: 'Login' })).id
          yield* call('owner', 'threads.share', { thread, with: 'mate' })
          yield* call('owner', 'whiteboard.create', {
            thread,
            title: 'Login flow',
            shapes: [
              { kind: 'rectangle', id: 'client', text: 'Client' },
              { kind: 'rectangle', id: 'server', text: 'Server' },
              { kind: 'arrow', from: 'client', to: 'server' },
            ],
          })

          const samDesktop = yield* open(desktop, 'sam desktop')
          yield* openBoard(samDesktop, yield* loginLink('owner'))

          const lee = yield* open(desktop, 'lee desktop')
          yield* openBoard(lee, yield* loginLink('mate'))
          // Lee selects the server box and rests the pointer next to it. The canvas draws its text, so it is found by
          // place: the board is fitted the same way on every 1280 px screen, the server box on the right.
          const at = { x: 1090, y: 460 }
          yield* Effect.promise(() => lee.mouse.click(at.x, at.y))
          yield* Effect.promise(() => lee.mouse.move(at.x + 60, at.y + 50, { steps: 8 }))

          // Sam's editor lists Lee among the people here: a face with the initial, the full name on the cursor.
          yield* waitFor(samDesktop, '.UserList__collaborator')
          assert.strictEqual(yield* Effect.promise(() => samDesktop.locator('.UserList .Avatar').first().innerText()), 'L')
          yield* shoot(samDesktop, 'wb-cursors-desktop.png')

          // A phone's editor has no list of faces: it is shot once the server told it where Lee is and it drew that.
          const samPhone = yield* open(phone, 'sam phone')
          const placed = yield* Deferred.make<void>()
          samPhone.on('websocket', socket =>
            socket.on('framereceived', frame => {
              const text = String(frame.payload)
              if (text.includes('"_tag":"People"') && text.includes('"point"')) Deferred.doneUnsafe(placed, Effect.void)
            }),
          )
          yield* openBoard(samPhone, yield* loginLink('owner'))
          yield* Deferred.await(placed).pipe(Effect.timeout('60 seconds'))
          yield* Effect.promise(() => samPhone.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))))
          yield* shoot(samPhone, 'wb-cursors-phone.png')

          assert.deepStrictEqual([...pageErrors], [])
        }),
      300_000,
    )
  })
})
