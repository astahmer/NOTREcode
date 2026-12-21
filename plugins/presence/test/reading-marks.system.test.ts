import { assert, describe, it } from '@effect/vitest'
import { bothViewports, desktop, openThreads, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-testing'
import { scriptedTurns } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M19 on the real app: reading marks in the timeline (D54). One real `notre serve` (a scratch home, the run's
 * shared bundle) with presence on, a one-second heartbeat and a scripted agent. The teammate reads a thread the owner
 * shared with her; at 1280 px the owner's timeline draws her 16 px circle at the right of the message she reads, in a
 * 44 px press area, named on hover ("mate is reading here"), and a press follows her (her mark goes while followed). At
 * 390 px there is no margin for it: a 3 px stripe on the message's left edge, still pressed in 44 px, opens the list of
 * readers, and a row of it follows. Once she hides where she is, the mark goes (the header still lists her).
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/marks-{desktop,phone}-01-mate-reads.webp`.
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

const openThread = (page: Page, viewport: Viewport, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* showRow(page, threadId)
    yield* Effect.promise(() => page.locator(`#threads li[data-thread="${threadId}"] button`).first().click())
    yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'attached' })
  })

describe('web: reading marks in the timeline', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "the owner sees the teammate's mark on the message she reads, named on hover, follows it, and loses it when she hides, at 1280 and 390 px",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            script: scriptedTurns([{ text: ['Noted: the pairing plan is in the thread.'] }]),
            plugins: {
              // Off in the shipped profile (fdd717fa76f6); a one-second heartbeat, so a mark hears a reader arrive, move and hide within the waits.
              presence: { enabled: true, config: { heartbeatMillis: 1_000 } },
              'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default' }] } },
            },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))(yield* call('owner', 'threads.create', { title: 'Pairing' }))
          yield* call('owner', 'threads.share', { thread: thread.id, with: 'mate' })

          // The owner writes one message and the scripted agent answers: two rows, so a reader's place is a message.
          const first = yield* open(desktop, 'owner desktop')
          yield* Effect.promise(async () => first.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(first)
          yield* openThread(first, desktop, thread.id)
          yield* Effect.promise(() => first.fill('#message-draft', 'Here is the pairing plan'))
          yield* Effect.promise(() => first.locator('#send').click())
          yield* Effect.promise(() =>
            first.waitForFunction(() => (document.querySelector('#messages')?.textContent ?? '').includes('Noted: the pairing plan'), undefined, {
              timeout: 30_000,
            }),
          )

          // The teammate reads the thread: her tab heartbeats the message under its top edge.
          const mate = yield* open(desktop, 'mate')
          yield* Effect.promise(async () => mate.goto(await Effect.runPromise(loginLink('mate'))))
          yield* connected(mate)
          yield* openThread(mate, desktop, thread.id)
          yield* Effect.promise(() => mate.locator('#messages [data-message-id]').first().waitFor({ state: 'attached', timeout: 30_000 }))

          const markOf = (page: Page) => page.locator('#messages [data-message-id] [data-presence="marks"] [data-mark="mate"]')
          const stripeOf = (page: Page) => page.locator('#messages [data-message-id] [data-presence="marks"] [data-part="presence-extra"][data-edge]')
          for (const viewport of bothViewports) {
            const owner = viewport.name === 'desktop' ? first : yield* open(viewport, `owner ${viewport.name}`)
            if (viewport.name !== 'desktop') {
              yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
              yield* connected(owner)
              yield* openThread(owner, viewport, thread.id)
            }
            // One mark on the page: she reads one message, and the owner never sees his own.
            yield* waitStep({ page: owner, step: `the teammate's mark in the timeline (${viewport.name})`, locator: markOf(owner).first(), state: 'attached' })
            assert.strictEqual(yield* Effect.promise(() => markOf(owner).count()), 1, 'a reader is in one place')
            assert.strictEqual(yield* Effect.promise(() => owner.locator('[data-presence="marks"] [data-mark="owner"]').count()), 0, 'no mark for yourself')
            const mark = markOf(owner).first()
            assert.strictEqual(yield* Effect.promise(() => mark.getAttribute('data-shape')), 'circle', 'a person is a circle')
            assert.include(yield* Effect.promise(() => mark.getAttribute('data-tip')) ?? '', 'is reading here', 'the mark is named on hover')
            // A place, not a cursor: no caret, no selection.
            assert.strictEqual(yield* Effect.promise(() => owner.locator('#messages [data-part="caret"], #messages [data-part="selection"]').count()), 0)
            // What a press opens or follows: the face on a wide screen, the stripe on the message's edge on a phone.
            const target = viewport.name === 'desktop' ? mark : stripeOf(owner).first()
            yield* waitStep({
              page: owner,
              step: `the teammate's ${viewport.name === 'desktop' ? 'face' : 'stripe'} (${viewport.name})`,
              locator: target,
              state: 'visible',
            })
            if (viewport.name === 'desktop') {
              // A 16 to 20 px face, quieter than a row avatar, in a 44 px press area its padding makes (golden rule 5).
              const face = yield* Effect.promise(() => mark.locator('[data-part="face"]').boundingBox())
              assert.isAtLeast(face?.height ?? 0, 16, 'a mark is a 16 to 20 px face')
              assert.isAtMost(face?.height ?? 99, 20, 'a mark is a 16 to 20 px face')
              const press = yield* Effect.promise(() => mark.boundingBox())
              assert.isAtLeast(press?.width ?? 0, 44, 'a mark is pressed in 44 px')
              assert.isAtLeast(press?.height ?? 0, 44, 'a mark is pressed in 44 px')
              // It sits at the right end of the message's row.
              const right = yield* Effect.promise(() =>
                mark.locator('[data-part="face"]').evaluate(element => {
                  const row = element.closest('[data-message-id]')?.getBoundingClientRect()
                  return row === undefined ? -1 : row.right - element.getBoundingClientRect().right
                }),
              )
              assert.isAtLeast(right, 0)
              assert.isBelow(right, 64, 'the mark is at the right of the row')
            } else {
              // No face in the row's margin on a phone: a 3 px stripe in her colour on the message's left edge.
              assert.isFalse(yield* Effect.promise(() => mark.isVisible()), 'a phone draws no face at the right of the message')
              const stripe = yield* Effect.promise(() =>
                stripeOf(owner)
                  .first()
                  .evaluate(element => {
                    const box = element.getBoundingClientRect()
                    const row = element.closest('[data-message-id]')?.getBoundingClientRect()
                    const after = getComputedStyle(element, '::after')
                    return {
                      width: box.width,
                      height: box.height,
                      fromLeft: row === undefined ? -99 : box.left - row.left,
                      pressWidth: Number.parseFloat(after.width),
                      pressHeight: Number.parseFloat(after.height),
                    }
                  }),
              )
              assert.strictEqual(stripe.width, 3, 'the stripe is 3 px wide')
              assert.isAtLeast(stripe.height, 6, 'the stripe runs along the message')
              assert.isAtMost(Math.abs(stripe.fromLeft), 12, "the stripe is on the message's left edge")
              // Its press area still reaches the 44 px a thumb needs (AGENTS.md, writing plugins, rule 5).
              assert.isAtLeast(stripe.pressWidth, 44, 'the stripe is pressed with a thumb')
              assert.isAtLeast(stripe.pressHeight, 44, 'the stripe is pressed with a thumb')
            }
            yield* shoot(owner, `marks-${viewport.name}-01-mate-reads.png`)
            if (viewport.name !== 'desktop') {
              // A tap on the stripe lists who reads here; a row of that list follows.
              yield* Effect.promise(() => stripeOf(owner).first().click())
              const row = owner.locator('[data-follow="mate"]').last()
              yield* waitStep({ page: owner, step: 'the list of readers the stripe opens', locator: row, state: 'visible' })
              yield* Effect.promise(() => row.click())
            }

            // A press follows her: the page wears her frame, and her mark goes, the frame already says where she is.
            if (viewport.name === 'desktop') yield* Effect.promise(() => mark.click())
            yield* Effect.promise(() =>
              owner
                .locator('#follow-frame')
                .waitFor({ state: 'visible', timeout: 30_000 })
                .catch((cause: unknown) => {
                  throw new Error(
                    `waiting for the follow frame: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)}; page errors ${pageErrors.join(' | ')}`,
                  )
                }),
            )
            assert.include(yield* Effect.promise(() => owner.locator('#follow-frame-name').innerText()), 'Following')
            yield* waitStep({ page: owner, step: 'no mark for the one followed', locator: markOf(owner).first(), state: 'detached' })
            yield* Effect.promise(() => owner.keyboard.press('Shift'))
            yield* waitStep({ page: owner, step: 'the follow ends on the owner key', locator: owner.locator('#follow-frame'), state: 'hidden' })
          }

          // She hides where she is: the server masks her place, so every mark of hers goes.
          yield* call('mate', 'presence.setVisibility', { where: false })
          yield* waitStep({ page: first, step: 'the hidden teammate has no mark', locator: markOf(first).first(), state: 'detached' })
        }),
      { timeout: 240_000 },
    )
  })
})
