import { assert, describe, it } from '@effect/vitest'
import { bothViewports, desktop, openThreads, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Context, Effect, Layer, Path, Schema } from 'effect'

/**
 * Who else is here, on the real app, in the three places the sidebar and the header say it: the thread's row (M11, D20,
 * D42), "Here now" under the list (M17) and her profile picture in every face (M20). One real `notre serve` (a scratch
 * home, the run's shared bundle) with presence on and a one-second heartbeat, and one scene the cases share: the teammate
 * has set a picture and reads the thread the owner shared with her; the owner looks at it at 1280 and at 390 px. The
 * cases run in order on those three pages, and in the last one she closes hers.
 *
 * The row draws her circle on that thread and on no other. "Here now" lists her with the thread's title and nothing of a
 * thread nobody else reads: a press on her row jumps to her thread and follows no one, the row's eye follows her, and on
 * the phone the header of any other thread carries a 44 px chip that opens the same list in a bottom sheet.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/rows-*`, `here-now-*` and `avatar-*`.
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

const onRow = (threadId: string) => `#threads li[data-thread="${threadId}"] [data-presence="row"]`
const section = '[data-here-now="shown"]'
const entryOf = (follow: string) => `${section} li[data-here="${follow}"]`
const header = '[data-presence="watching"] [data-watcher="mate"]'
const here = `${entryOf('mate')} [data-part="here-row"] [data-photo]`

/** The teammate reading the shared thread, and the owner's page at each width. */
const setScene = Effect.gen(function* () {
  const path = yield* Path.Path
  const { call, loginLink, open, pageErrors } = yield* servedSession({
    guests: ['mate'],
    // Off in the shipped profile (fdd717fa76f6); a one-second heartbeat, so every face hears a reader arrive and leave within the waits.
    plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000 } } },
  })
  const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
  const shared = decode(yield* call('owner', 'threads.create', { title: 'Pairing notes' }))
  const quiet = decode(yield* call('owner', 'threads.create', { title: 'Nobody here' }))
  yield* call('owner', 'threads.share', { thread: shared.id, with: 'mate' })
  const signIn = (options: { readonly viewport: Viewport; readonly label: string; readonly who: 'owner' | 'mate' }) =>
    Effect.gen(function* () {
      const page = yield* open(options.viewport, options.label)
      yield* Effect.promise(async () => page.goto(await Effect.runPromise(loginLink(options.who))))
      yield* connected(page)

      return page
    })

  // She sets her picture, then reads the shared thread: her header heartbeats a lease there.
  const mate = yield* signIn({ viewport: desktop, label: 'mate', who: 'mate' })
  const base64 = yield* portrait(mate)
  assert.isAbove(base64.length, 0, 'the canvas drew a picture')
  yield* call('mate', 'participants.set', { avatar: { mediaType: 'image/png', base64 } })
  yield* showRow(mate, shared.id)
  yield* Effect.promise(() => mate.locator(`#threads li[data-thread="${shared.id}"] button`).first().click())
  yield* waitStep({ page: mate, step: 'the shared thread', locator: mate.locator(`[data-thread-panel="${shared.id}"]`), state: 'attached' })

  const owners = yield* Effect.forEach(bothViewports, viewport =>
    Effect.map(signIn({ viewport, label: `owner ${viewport.name}`, who: 'owner' }), owner => ({ viewport, owner })),
  )

  return { shoot, shared, quiet, mate, owners, signIn, pageErrors }
})

class Scene extends Context.Service<Scene, Effect.Success<typeof setScene>>()('presence/test/Scene') {}

const SceneLayer = Layer.effect(Scene, setScene).pipe(Layer.provideMerge(platform))

describe('web: who else is here', () => {
  // The scene is a real `notre serve` and three Chromium contexts: cross-process, on a loaded machine.
  it.layer(SceneLayer, { excludeTestServices: true, timeout: '180 seconds' })(it => {
    it.effect(
      "the owner sees the teammate's avatar on the row of the thread she reads, and on no other, at 1280 and 390 px",
      () =>
        Effect.gen(function* () {
          const { shoot, shared, quiet, owners, pageErrors } = yield* Scene
          for (const { viewport, owner } of owners) {
            if (viewport.touch === true) yield* openThreads(owner, viewport)
            yield* showRow(owner, shared.id)
            const face = owner.locator(`${onRow(shared.id)} [data-watcher="mate"]`)
            yield* waitStep({ page: owner, step: `the teammate on the shared row (${viewport.name})`, locator: face, state: 'visible' })
            assert.strictEqual(yield* Effect.promise(() => face.getAttribute('data-shape')), 'circle', 'a person is a circle')
            assert.include(yield* Effect.promise(() => owner.locator(onRow(shared.id)).getAttribute('aria-label')), 'mate', 'the row names who is here')
            const box = yield* Effect.promise(() => face.boundingBox())
            assert.isAtMost(box?.height ?? 99, 20, 'a row avatar is smaller than the header one: the row is the quietest place')
            yield* showRow(owner, quiet.id)
            assert.strictEqual(yield* Effect.promise(() => owner.locator(onRow(quiet.id)).count()), 0, 'a thread nobody else reads draws no one')
            yield* shoot(owner, `rows-${viewport.name}-01-mate-here.png`)
            if (viewport.touch === true) {
              const overflow = yield* Effect.promise(() =>
                owner.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
            }
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }),
      120_000,
    )

    it.effect(
      'the owner sees where the teammate is, jumps to her thread from her row and follows her from its eye, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { shoot, shared, quiet, owners, pageErrors } = yield* Scene
          for (const { viewport, owner } of owners) {
            const entry = owner.locator(entryOf('mate'))
            yield* waitStep({ page: owner, step: `the teammate in "Here now" (${viewport.name})`, locator: entry, state: 'visible' })
            const row = entry.locator('[data-part="here-row"]')
            const eye = entry.locator('[data-part="here-follow"]')
            assert.strictEqual(yield* Effect.promise(() => entry.locator('[data-part="here-thread"]').innerText()), 'Pairing notes', 'her thread is named')
            assert.include(yield* Effect.promise(() => row.getAttribute('aria-label')), 'Pairing notes', 'a screen reader hears where she is')
            assert.strictEqual(yield* Effect.promise(() => eye.getAttribute('aria-label')), 'Follow mate', 'following her is its own button')
            assert.strictEqual(yield* Effect.promise(() => owner.locator(`${section} li`).count()), 1, 'nobody else is listed, the owner least of all')
            assert.notInclude(yield* Effect.promise(() => owner.locator(section).innerText()), 'Nobody here', 'a thread nobody else reads is not named')
            const rowBox = yield* Effect.promise(() => row.boundingBox())
            const eyeBox = yield* Effect.promise(() => eye.boundingBox())
            if (viewport.touch === true) {
              assert.isAtLeast(rowBox?.height ?? 0, 44, 'a phone press on the row lands on a 44 px target')
              assert.isAtLeast(eyeBox?.height ?? 0, 44, 'the follow button is a 44 px target on a phone')
              assert.isAtLeast(eyeBox?.width ?? 0, 44, 'the follow button is a 44 px target on a phone')
              const overflow = yield* Effect.promise(() =>
                owner.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
            } else {
              assert.isAtMost(rowBox?.height ?? 0, 32, 'a desktop row is 28 to 32 px')
              assert.isAtLeast(rowBox?.height ?? 0, 28, 'a desktop row is 28 to 32 px')
            }
            yield* shoot(owner, `here-now-${viewport.name}-01-mate-here.png`)

            // A press on the row jumps to her thread: nobody is followed.
            yield* Effect.promise(() => row.click())
            yield* waitStep({ page: owner, step: 'her thread, opened', locator: owner.locator(`[data-thread-panel="${shared.id}"]`), state: 'attached' })
            assert.strictEqual(yield* Effect.promise(() => owner.locator('#follow-frame').count()), 0, 'a press on the row follows no one')

            if (viewport.touch === true) {
              // In her own thread the watching chip already draws her, so the "Here now" chip stays out of the header.
              const chip = owner.locator('[data-here-now="chip"] [data-part="here-chip"]')
              yield* waitStep({ page: owner, step: 'no second chip in her thread', locator: owner.locator('[data-here-now="chip-empty"]'), state: 'attached' })
              assert.strictEqual(yield* Effect.promise(() => chip.count()), 0, 'her own thread draws her once')
              // In another thread the phone's header carries the chip: one press opens the same list in a bottom sheet.
              yield* openThreads(owner, viewport)
              yield* showRow(owner, quiet.id)
              yield* Effect.promise(() => owner.locator(`#threads li[data-thread="${quiet.id}"] button`).first().click())
              yield* waitStep({ page: owner, step: 'the other thread', locator: owner.locator(`[data-thread-panel="${quiet.id}"]`), state: 'attached' })
              yield* waitStep({ page: owner, step: 'the "Here now" chip in the header', locator: chip, state: 'visible' })
              const chipBox = yield* Effect.promise(() => chip.boundingBox())
              assert.isAtLeast(chipBox?.height ?? 0, 44, 'the chip is a 44 px target')
              assert.strictEqual(yield* Effect.promise(() => chip.getAttribute('aria-label')), 'Here now: 1 other', 'the chip counts who else is here')
              yield* shoot(owner, `here-now-${viewport.name}-02-chip.png`)
              yield* Effect.promise(() => chip.click())
              const sheet = owner.locator('[data-here-now="sheet"]')
              yield* waitStep({ page: owner, step: 'the "Here now" sheet', locator: sheet.locator('li[data-here="mate"]'), state: 'visible' })
              yield* shoot(owner, `here-now-${viewport.name}-03-sheet.png`)
              // Its eye follows her, and the sheet closes.
              yield* Effect.promise(() => sheet.locator('li[data-here="mate"] [data-part="here-follow"]').click())
            } else {
              // The row's eye opens her thread and follows her.
              yield* Effect.promise(() => owner.locator(entryOf('mate')).locator('[data-part="here-follow"]').click())
            }
            yield* waitStep({ page: owner, step: 'following the teammate', locator: owner.locator('#follow-frame'), state: 'attached' })
            assert.include(yield* Effect.promise(() => owner.locator('#follow-frame').innerText()), 'Following', 'the follow frame names who is followed')
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }),
      120_000,
    )

    it.effect(
      "the owner sees the teammate's picture on the row, in Here now and in the header, at 1280 and 390 px",
      () =>
        Effect.gen(function* () {
          const { shoot, shared, owners, pageErrors } = yield* Scene
          for (const { viewport, owner } of owners) {
            if (viewport.touch === true) yield* openThreads(owner, viewport)
            yield* showRow(owner, shared.id)
            yield* pictured(owner, `${onRow(shared.id)} [data-watcher="mate"]`, `her picture on the row (${viewport.name})`)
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
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }),
      120_000,
    )

    it.effect(
      'once the teammate closes her page, the row and "Here now" let her go',
      () =>
        Effect.gen(function* () {
          const { shared, mate, owners, signIn, pageErrors } = yield* Scene
          yield* Effect.promise(() => mate.close({ runBeforeUnload: true }))
          // The pages that drew her: she leaves the row there.
          for (const { viewport, owner } of owners)
            yield* waitStep({
              page: owner,
              step: `the teammate leaves the row (${viewport.name})`,
              locator: owner.locator(onRow(shared.id)),
              state: 'detached',
              timeout: 30_000,
            })
          // A page opened after she left: the owner's earlier pages keep her a while as "left just now" (`back.system.test.ts`).
          const owner = yield* signIn({ viewport: desktop, label: 'owner after', who: 'owner' })
          yield* showRow(owner, shared.id)
          yield* waitStep({ page: owner, step: 'the teammate gone from the row', locator: owner.locator(onRow(shared.id)), state: 'detached', timeout: 30_000 })
          yield* waitStep({ page: owner, step: '"Here now" quiet again', locator: owner.locator(section), state: 'detached', timeout: 30_000 })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})
