import { assert, describe, it } from '@effect/vitest'
import { bothViewports, desktop, letGuestIn, openThreads, phone, platform, servedSession, shootInto, type Viewport } from '@notrecode/web-testing'
import type { SerializedTurn } from '@notrecode/models/settings'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'
import { scriptedTurns } from './scripted.ts'

/**
 * Multiplayer M1 and M2 on the real app: one real `notre serve` (a scratch home, the run's shared bundle), the owner's
 * page and a viewer invitation's page on one thread. The viewer's tab heartbeats where it reads; the owner's watching
 * chip names the viewer and the message it is on, offers Hide where I am, and a press on the viewer's row follows it:
 * the frame in her colour says so, and a second press on her avatar (or the owner's own key) stops it. Drawn at 1280 and 390 px.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/multiplayer-{desktop,phone}-0{1-where,2-following,3-stopped}.png`.
 */

/**
 * The page is signed in and live. Bounded, and a miss says what the page drew instead: an unbounded wait here ran into the
 * test's own 240 s deadline on CI and named no step.
 */
const connected = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('#connection[data-status="connected"]')
      .waitFor({ state: 'attached', timeout: 60_000 })
      .catch(async (cause: unknown) => {
        const status = await page
          .locator('#connection')
          .getAttribute('data-status', { timeout: 1_000 })
          .catch(() => 'no dot')
        const drew = await page
          .locator('body')
          .innerText({ timeout: 1_000 })
          .catch(() => 'unreadable')
        throw new Error(
          `waiting for a connected page: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — at ${page.url()}, dot ${status}, page drew: ${drew.replaceAll('\n', ' | ').slice(0, 600)}`,
        )
      }),
  )

const CreatedThread = Schema.Struct({ id: Schema.String })
const MintedLink = Schema.Struct({ link: Schema.String })

/**
 * Opens the thread the fixture names. The panel, not the header title, is the signal: a wide screen clips the title to
 * one pixel for screen readers, so its `innerText` is empty whatever the thread is.
 */
const openThread = (page: Page, viewport: Viewport, title: string, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: title })
      // Nothing was sent in it yet, so the list files it in the closed "Empty drafts" group: one press opens the group.
      const folded = page.locator('#threads [data-extra-group="drafts"] button[aria-expanded="false"]')
      await row.or(folded).first().waitFor({ state: 'attached', timeout: 30_000 })
      if ((await row.count()) === 0) await folded.click()
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
      await page.locator(`[data-thread-panel="${threadId}"]`).waitFor({ state: 'attached', timeout: 30_000 })
    })
  })

/**
 * The suite's fixture: one real `notre serve` on a scratch home (`servedSession`: an owner token, and a teammate's when
 * asked), a scripted turn and a one-second presence heartbeat. `shoot` writes `apps/web/artifacts/<name>` under
 * `NOTRECODE_SCREENSHOTS=1`; `call` invokes an operation as one of the people.
 */
const bootServe = (options: { readonly turns: ReadonlyArray<SerializedTurn>; readonly mate?: boolean }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const session = yield* servedSession({
      guests: options.mate === true ? ['mate'] : [],
      script: scriptedTurns(options.turns),
      plugins: {
        // Off in the shipped profile (fdd717fa76f6); a one-second heartbeat, so a chip hears a watcher arrive and move within the test's waits.
        presence: { enabled: true, config: { heartbeatMillis: 1_000 } },
        'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default' }] } },
      },
    })
    const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })

    return { ...session, shoot }
  })

describe('web: multiplayer presence and follow', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the owner sees where the viewer reads, follows it, and stops on its own key, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { call, loginLink, pageErrors, shoot, open } = yield* bootServe({
            turns: [{ text: ['Noted: the pairing plan is in the thread.'] }],
          })
          const title = 'Pairing'
          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))(yield* call('owner', 'threads.create', { title }))
          const invitation = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(
            yield* call('owner', 'invites.create', { thread: thread.id, role: 'viewer', target: 'person', name: 'Bea' }),
          )

          // One message in the thread, so a reader's place is a message.
          const first = yield* open(desktop, 'owner desktop')
          yield* Effect.promise(async () => first.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(first)
          yield* openThread(first, desktop, title, thread.id)
          yield* Effect.promise(() => first.fill('#message-draft', 'Here is the pairing plan'))
          yield* Effect.promise(() => first.locator('#send').click())
          yield* Effect.promise(() =>
            first.waitForFunction(() => (document.querySelector('#messages')?.textContent ?? '').includes('Noted: the pairing plan'), undefined, {
              timeout: 30_000,
            }),
          )

          // The viewer reads the thread: its tab heartbeats the message under its top edge.
          const viewer = yield* open(desktop, 'viewer')
          yield* Effect.promise(() => viewer.goto(invitation.link))
          // The named link binds to this browser, which waits for the owner to compare the two words and let it in.
          yield* letGuestIn(viewer, code => call('owner', 'invites.approve', { code }))
          yield* connected(viewer)
          yield* openThread(viewer, desktop, title, thread.id)
          yield* Effect.promise(() => viewer.locator('#messages [data-message-id]').first().waitFor({ state: 'attached', timeout: 30_000 }))

          for (const viewport of bothViewports) {
            const owner = viewport.name === 'desktop' ? first : yield* open(viewport, `owner ${viewport.name}`)
            if (viewport.name !== 'desktop') {
              yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
              yield* connected(owner)
              yield* openThread(owner, viewport, title, thread.id)
            }
            // M1: the chip names the viewer and the message it reads.
            const chip = owner.locator('#presence-chip')
            yield* Effect.promise(() =>
              owner.waitForFunction(() => (document.querySelector('#presence-chip')?.getAttribute('aria-label') ?? '').includes('· message '), undefined, {
                timeout: 30_000,
              }),
            )
            yield* Effect.promise(() => chip.click())
            const row = owner.locator('button[data-follow^="guest:"]').first()
            yield* Effect.promise(() => row.waitFor({ state: 'visible', timeout: 30_000 }))
            const said = yield* Effect.promise(() => row.innerText())
            assert.include(said, '· message ', 'the row says where the viewer is')
            // A guest invited by name reads as that name, never as its `guest:inv_…` id.
            assert.include(said, 'Bea')
            assert.notInclude(said, 'guest:')
            yield* Effect.promise(() => owner.locator('#presence-share-where').waitFor({ state: 'attached', timeout: 30_000 }))
            if (viewport.touch === true) {
              const box = yield* Effect.promise(() => row.boundingBox())
              assert.isAtLeast(box?.height ?? 0, 44, 'a row is a 44 px target on a phone')
            }
            yield* shoot(owner, `multiplayer-${viewport.name}-01-where.png`)

            // Owner round 44: the following tag never covers a tab, with eight tabs open: seven more, then back to the thread.
            // A phone's strip scrolls its + out of reach, so that page opens them at the desktop width and returns to 390.
            if (viewport.touch === true) yield* Effect.promise(() => owner.setViewportSize({ width: desktop.width, height: desktop.height }))
            for (let opened = 0; opened < 7; opened++)
              yield* Effect.promise(() => owner.locator('[data-wb-center] [data-wb-new-tab], [data-wb-new-tab]').first().click())
            const threadTab = owner.locator('[data-wb-tab]', { hasText: title }).first()
            if (yield* Effect.promise(() => threadTab.isVisible())) yield* Effect.promise(() => threadTab.click())
            else yield* openThread(owner, desktop, title, thread.id)
            if (viewport.touch === true) yield* Effect.promise(() => owner.setViewportSize({ width: viewport.width, height: viewport.height }))
            yield* Effect.promise(() => owner.locator(`[data-thread-panel="${thread.id}"]`).first().waitFor({ state: 'visible', timeout: 30_000 }))
            // The list may have closed with the tabs (a phone's always does): the stack opens it again.
            if (!(yield* Effect.promise(() => row.isVisible()))) {
              yield* Effect.promise(() => owner.locator('#presence-chip').dispatchEvent('click'))
              yield* Effect.promise(() => row.waitFor({ state: 'visible', timeout: 30_000 }))
            }

            // M2, owner rounds 40 and 52: the avatar stack is one button that opened the list, and her row follows her
            // (Linear, Google Docs). The page then wears her frame with her name and Stop.
            yield* Effect.promise(() => row.click())
            const frame = owner.locator('#follow-frame')
            yield* Effect.promise(() =>
              frame.waitFor({ state: 'visible', timeout: 30_000 }).catch((cause: unknown) => {
                throw new Error(
                  `waiting for the follow frame: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)}; page errors ${pageErrors.join(' | ')}`,
                )
              }),
            )
            const following = yield* Effect.promise(() => owner.locator('#follow-frame-name').innerText())
            assert.include(following, 'Following Bea')
            const covered = yield* Effect.promise(() =>
              owner.evaluate(() => {
                const tag = document.querySelector('#follow-frame-name')?.parentElement?.getBoundingClientRect()
                if (tag === undefined) return ['no tag']
                const meets = (box: DOMRect) => box.width > 0 && box.left < tag.right && box.right > tag.left && box.top < tag.bottom && box.bottom > tag.top
                return [...document.querySelectorAll('[data-wb-tab], [data-wb-close], [data-wb-new-tab], [data-wb-tab-list] button')]
                  .filter(element => meets(element.getBoundingClientRect()))
                  .map(element => element.getAttribute('data-wb-tab') ?? element.getAttribute('data-wb-close') ?? element.outerHTML.slice(0, 60))
              }),
            )
            assert.deepStrictEqual(covered, [], `the following tag covers no tab, title or close button at ${viewport.name}`)
            assert.notInclude(following, 'guest:', 'the frame names the guest, not its id')
            if (viewport.touch === true) {
              const stop = yield* Effect.promise(() => owner.locator('#follow-frame-stop').boundingBox())
              assert.isAtLeast(stop?.height ?? 0, 44, 'Stop is a 44 px target on a phone')
            } else yield* Effect.promise(() => owner.locator('#presence-chip [data-followed="true"]').waitFor({ state: 'attached', timeout: 30_000 }))
            yield* shoot(owner, `multiplayer-${viewport.name}-02-following.png`)
            // The person followed is told (owner round 40 council: Figma's "is following you"), live on her page.
            const told = viewer.locator('[data-presence="followed-by"]')
            yield* Effect.promise(() => told.waitFor({ state: 'visible', timeout: 30_000 }))
            assert.include(yield* Effect.promise(() => told.innerText()), 'is following you')
            if (viewport.name === 'desktop') yield* shoot(viewer, 'multiplayer-desktop-02-followed-by.png')

            // The owner's own key stops following, on every width. The frame goes, no toast.
            yield* Effect.promise(() => owner.keyboard.press('Shift'))
            yield* Effect.promise(() => frame.waitFor({ state: 'detached', timeout: 30_000 }))
            assert.strictEqual(yield* Effect.promise(() => owner.locator('#follow-bar').count()), 0, 'no Resume toast')
            yield* Effect.promise(() => told.waitFor({ state: 'detached', timeout: 30_000 }))
            yield* shoot(owner, `multiplayer-${viewport.name}-03-stopped.png`)
            if (viewport.touch === true) {
              const overflow = yield* Effect.promise(() =>
                owner.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
            }
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve`, three Chromium contexts and a scripted turn: cross-process, on a loaded machine.
      240_000,
    )

    it.effect(
      'a teammate who follows someone replaying sees the same playhead, looks around on their own and rejoins, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { call, pageErrors, shoot, open, loginLink } = yield* bootServe({
            turns: [
              {
                text: ['Renaming the button.'],
                toolCalls: [{ name: 'fs_write', params: { path: 'src/login.ts', content: "export const label = 'Log in'\n" } }],
              },
              { text: ['Done: the button reads Log in now.'] },
            ],
            mate: true,
          })
          const title = 'Login copy'
          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))(yield* call('owner', 'threads.create', { title }))
          yield* call('owner', 'threads.share', { thread: thread.id, with: 'mate' })
          // The history to replay: a request, then a turn of the scripted agent that writes a file (approved) and answers.
          const presenter = yield* open(desktop, 'presenter')
          yield* Effect.promise(async () => presenter.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(presenter)
          yield* openThread(presenter, desktop, title, thread.id)
          yield* Effect.promise(() => presenter.fill('#message-draft', 'Rename the login button to Log in'))
          yield* Effect.promise(() => presenter.locator('#send').click())
          // The write waits for the owner's approval: replay marks the wait and the decision too.
          yield* Effect.promise(() => presenter.locator('#approval').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => presenter.getByRole('button', { name: 'Allow once', exact: true }).dispatchEvent('click'))
          yield* Effect.promise(() =>
            presenter.waitForFunction(() => (document.querySelector('#messages')?.textContent ?? '').includes('Done: the button reads'), undefined, {
              timeout: 30_000,
            }),
          )
          const Replay = Schema.Struct({ markers: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })) })
          const markers = Schema.decodeUnknownSync(Schema.fromJsonString(Replay))(yield* call('owner', 'threads.replay', { thread: thread.id })).markers
          const edit = markers.find(marker => marker.kind === 'edit')?.id ?? ''
          assert.notStrictEqual(edit, '', `the edit is a marker: ${JSON.stringify(markers)}`)
          const at = (page: Page, id: string) => Effect.promise(() => page.locator(`[data-replay-at="${id}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          const playhead = (page: Page) => Effect.promise(() => page.locator('[data-replay-at]').getAttribute('data-replay-at'))

          // The presenter opens Replay and steps back to the edit: the transcript is the thread as it was then.
          // Replay is the thread ⋯'s entry (owner round 44: one home per action); the bar draws only Back to live.
          const openReplay = (page: Page) =>
            Effect.promise(async () => {
              await page.locator('header button[aria-label="Thread actions"]').first().click()
              await page.locator('[data-tab-menu-item="replay"]').click()
            })
          yield* openReplay(presenter)
          yield* Effect.promise(() => presenter.locator('#replay-dock').waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => presenter.locator('#message-draft').count()), 0, 'replay is read-only: no message box')
          for (let step = 0; step < markers.length && (yield* playhead(presenter)) !== edit; step++) {
            yield* Effect.promise(() => presenter.locator('#replay-step-back').click())
          }
          yield* at(presenter, edit)
          yield* Effect.promise(() =>
            presenter.waitForFunction(() => !(document.querySelector('#messages')?.textContent ?? '').includes('Done: the button reads')),
          )
          yield* Effect.promise(() =>
            presenter
              .waitForURL(url => url.searchParams.get('at') === edit, { timeout: 10_000 })
              .catch(() => {
                throw new Error(`the playhead is in the URL: ${presenter.url()} should name ${edit}`)
              }),
          )
          yield* shoot(presenter, 'thread-replay-desktop-01-edit.png')
          yield* Effect.promise(() =>
            presenter.locator('#messages').getByText("export const label = 'Log in'").first().waitFor({ state: 'visible', timeout: 5_000 }),
          )

          // The teammate follows the presenter from the watching chip: their replay opens at the same playhead.
          const mate = yield* open(desktop, 'mate')
          yield* Effect.promise(async () => mate.goto(await Effect.runPromise(loginLink('mate'))))
          yield* connected(mate)
          yield* openThread(mate, desktop, title, thread.id)
          yield* Effect.promise(() =>
            mate.waitForFunction(() => (document.querySelector('#presence-chip')?.getAttribute('aria-label') ?? '').includes('replaying'), undefined, {
              timeout: 30_000,
            }),
          )
          yield* Effect.promise(() => mate.locator('#presence-chip').click())
          yield* Effect.promise(() => mate.locator('button[data-follow="owner"]').first().click())
          yield* at(mate, edit)
          yield* Effect.promise(() => mate.locator('#replay-following').waitFor({ state: 'visible', timeout: 30_000 }))

          // The presenter drives: a step forward moves the follower with it.
          yield* Effect.promise(() => presenter.locator('#replay-step-forward').click())
          const next = (yield* playhead(presenter)) ?? ''
          assert.notStrictEqual(next, edit)
          yield* at(mate, next)
          yield* shoot(mate, 'thread-replay-desktop-02-following.png')

          // The follower looks around on their own, stays there while the presenter moves, then rejoins.
          yield* Effect.promise(() => mate.locator('#replay-step-back').click())
          yield* Effect.promise(() => mate.locator('#replay-rejoin').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => presenter.locator('#replay-step-forward').click())
          const later = (yield* playhead(presenter)) ?? ''
          assert.strictEqual(yield* playhead(mate), edit, 'a detached follower stays where it looked')
          yield* shoot(mate, 'thread-replay-desktop-03-detached.png')
          yield* Effect.promise(() => mate.locator('#replay-rejoin').click())
          yield* at(mate, later)

          // Phone: the dock takes the message box's place, its controls 44 px.
          const small = yield* open(phone, 'presenter phone')
          yield* Effect.promise(async () => small.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(small)
          yield* openThread(small, phone, title, thread.id)
          // A phone's header keeps the title its room: Replay waits in the thread's ⋯ (`tab-menu-view.ts`).
          assert.isFalse(yield* Effect.promise(() => small.locator('#thread-replay').isVisible()), 'a phone header folds Replay into the ⋯')
          yield* Effect.promise(() => small.locator('#thread-menu').click())
          yield* Effect.promise(() => small.locator('[data-tab-menu-item="replay"]').click())
          yield* Effect.promise(() => small.locator('#replay-dock').waitFor({ state: 'visible', timeout: 30_000 }))
          const box = yield* Effect.promise(() => small.locator('#replay-play').boundingBox())
          assert.isAtLeast(box?.height ?? 0, 44, 'Play is a 44 px target on a phone')
          const overflow = yield* Effect.promise(() =>
            small.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
          )
          assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
          // One row of controls: the filters, speed, zoom and skip idle wait in the sheet the options button opens.
          const tops = yield* Effect.promise(() =>
            Promise.all(['#replay-step-back', '#replay-play', '#replay-options', '#replay-close'].map(control => small.locator(control).boundingBox())),
          )
          assert.strictEqual(new Set(tops.map(rect => Math.round(rect?.y ?? -1))).size, 1, `the controls share one row: ${JSON.stringify(tops)}`)
          assert.isFalse(yield* Effect.promise(() => small.locator('#replay-skip-idle').isVisible()), 'skip idle waits in the sheet')
          yield* shoot(small, 'thread-replay-phone-01-dock.png')
          yield* Effect.promise(() => small.locator('#replay-options').tap())
          yield* Effect.promise(() => small.locator('#replay-options-sheet').waitFor({ state: 'visible', timeout: 10_000 }))
          yield* Effect.promise(() => small.locator('#replay-options-skip-idle').waitFor({ state: 'visible', timeout: 10_000 }))
          yield* shoot(small, 'thread-replay-phone-02-options.png')
          // Who is a row with its value; a tap pushes the checked picker list, a pick pops back to the rows.
          yield* Effect.promise(() => small.locator('#replay-options-actor').tap())
          yield* Effect.promise(() => small.locator('#replay-options-picker').waitFor({ state: 'visible', timeout: 10_000 }))
          const who = yield* Effect.promise(() => small.locator('#replay-options-picker').innerText())
          assert.notMatch(who, /\b(?:run|agent):/u, `Who lists names, never participant or run ids: ${who}`)
          yield* shoot(small, 'thread-replay-phone-03-who.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve`, three Chromium contexts and a scripted turn: cross-process, on a loaded machine.
      240_000,
    )
  })
})
