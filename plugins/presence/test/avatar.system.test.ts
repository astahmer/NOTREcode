import { assert, describe, it } from '@effect/vitest'
import { bothViewports, desktop, openThreads, platform, servedSession, shootInto, waitStep } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M20 on the real app: a profile picture in every presence face. One real `notre serve` (a scratch home, the
 * run's shared bundle) with presence on and a one-second heartbeat. The teammate sets a picture with
 * `participants.set`, then reads a thread the owner shared with her; the owner, at 1280 and 390 px, sees her picture on
 * that thread's row, in "Here now" and in the thread header's stack, cropped round inside her colour's ring.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/avatar-desktop-01-photo.webp`,
 * `avatar-phone-01-photo.webp` (the thread list) and `avatar-phone-02-header.webp` (the open thread).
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

/** A small portrait, drawn on a canvas: a warm backdrop, a face and shoulders, so a crop that cuts it badly shows. */
const portrait = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 128
      canvas.height = 128
      const pen = canvas.getContext('2d')
      if (pen === null) return ''
      const backdrop = pen.createLinearGradient(0, 0, 128, 128)
      backdrop.addColorStop(0, '#f3b562')
      backdrop.addColorStop(1, '#d9534f')
      pen.fillStyle = backdrop
      pen.fillRect(0, 0, 128, 128)
      pen.fillStyle = '#2d3e50'
      pen.beginPath()
      pen.ellipse(64, 128, 46, 34, 0, Math.PI, 0)
      pen.fill()
      pen.fillStyle = '#f6d7b8'
      pen.beginPath()
      pen.arc(64, 56, 26, 0, Math.PI * 2)
      pen.fill()
      pen.fillStyle = '#3b2a20'
      pen.beginPath()
      pen.arc(64, 48, 27, Math.PI, 0)
      pen.fill()
      return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '')
    }),
  )

/** Her face drew a picture: an `<img>` with an empty `alt`, inside a face marked as showing one. */
const pictured = (page: Page, face: string, step: string) =>
  Effect.gen(function* () {
    const photo = page.locator(`${face}[data-photo="on"] img[data-part="photo"]`).first()
    yield* waitStep({ page, step, locator: photo, state: 'visible', timeout: 30_000 })
    assert.strictEqual(yield* Effect.promise(() => photo.getAttribute('alt')), '', `${step}: the picture is decoration, her name is said elsewhere`)
    const loaded = yield* Effect.promise(() => photo.evaluate(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0))
    assert.isTrue(loaded, `${step}: the picture decoded`)
    const faceBox = yield* Effect.promise(() => page.locator(`${face}[data-photo="on"]`).first().boundingBox())
    const photoBox = yield* Effect.promise(() => photo.boundingBox())
    assert.isBelow(photoBox?.width ?? 99, faceBox?.width ?? 0, `${step}: her colour still rings the picture`)
  })

const header = '[data-presence="watching"] [data-watcher="mate"]'
const row = (threadId: string) => `#threads li[data-thread="${threadId}"] [data-presence="row"] [data-watcher="mate"]`
const here = '[data-here-now="shown"] li[data-here="mate"] [data-part="here-row"] [data-photo]'

describe('web: profile pictures in presence faces', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "the owner sees the teammate's picture on the row, in Here now and in the header, at 1280 and 390 px",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            // Off in the shipped profile (fdd717fa76f6); a one-second heartbeat, so the faces hear a reader arrive within the waits.
            plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000 } } },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
          const shared = decode(yield* call('owner', 'threads.create', { title: 'Pairing notes' }))
          yield* call('owner', 'threads.share', { thread: shared.id, with: 'mate' })

          // The teammate sets her picture, then reads the shared thread: her header heartbeats a lease there.
          const mate = yield* open(desktop, 'mate')
          yield* Effect.promise(async () => mate.goto(await Effect.runPromise(loginLink('mate'))))
          yield* connected(mate)
          const base64 = yield* portrait(mate)
          assert.isAbove(base64.length, 0, 'the canvas drew a picture')
          yield* call('mate', 'participants.set', { avatar: { mediaType: 'image/png', base64 } })
          yield* showRow(mate, shared.id)
          yield* Effect.promise(() => mate.locator(`#threads li[data-thread="${shared.id}"] button`).first().click())
          yield* waitStep({ page: mate, step: 'the shared thread', locator: mate.locator(`[data-thread-panel="${shared.id}"]`), state: 'attached' })

          for (const viewport of bothViewports) {
            const owner = yield* open(viewport, `owner ${viewport.name}`)
            yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
            yield* connected(owner)
            if (viewport.touch === true) yield* openThreads(owner, viewport)
            yield* showRow(owner, shared.id)
            yield* pictured(owner, row(shared.id), `her picture on the row (${viewport.name})`)
            yield* pictured(owner, here, `her picture in "Here now" (${viewport.name})`)
            if (viewport.touch === true) yield* shoot(owner, `avatar-${viewport.name}-01-photo.png`)

            // The owner opens the same thread: her picture joins the header's stack.
            yield* Effect.promise(() => owner.locator(`#threads li[data-thread="${shared.id}"] button`).first().click())
            yield* waitStep({ page: owner, step: 'the shared thread', locator: owner.locator(`[data-thread-panel="${shared.id}"]`), state: 'attached' })
            yield* pictured(owner, header, `her picture in the header (${viewport.name})`)
            yield* shoot(owner, viewport.touch === true ? `avatar-${viewport.name}-02-header.png` : `avatar-${viewport.name}-01-photo.png`)
            if (viewport.touch === true) {
              const overflow = yield* Effect.promise(() =>
                owner.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
            }
            yield* Effect.promise(() => owner.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, three Chromium contexts: cross-process, on a loaded machine.
      240_000,
    )
  })
})
