import { assert, describe, it } from '@effect/vitest'
import { pageCallOp } from '@notrecode/webmcp/contracts'
import type { Locator, Page } from '@playwright/test'
import { Effect, Fiber, FileSystem, Path, Schema } from 'effect'
import { openSession, pairedTools, platform, type Viewport, webmcpBrowser, writeScreenshotReported } from '@notrecode/web-plugin/testing'

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const Picked = Schema.Struct({
  picked: Schema.Struct({
    tag: Schema.String,
    source: Schema.Struct({ file: Schema.String, line: Schema.Number }),
    components: Schema.Array(Schema.String),
    component: Schema.optionalKey(Schema.String),
    props: Schema.Record(Schema.String, Schema.String),
    rect: Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number }),
    crop: Schema.optionalKey(Schema.Struct({ mime: Schema.String, dataUrl: Schema.String, width: Schema.Number, height: Schema.Number })),
  }),
  untrusted: Schema.Literal(true),
})
const Frame = Schema.Struct({ frame: Schema.Struct({ overlays: Schema.Array(Schema.Struct({ id: Schema.String })) }) })

/** Every session compiles its own dev server cold: on a loaded fleet host the first load took past the 60 s default. */
const coldLoad = { navigationTimeout: 120_000 }

/** The control a person points at: the rail's Settings on a wide screen, the Menu button on a phone. Both open something when pressed. */
const targetOf = (page: Page, viewport: Viewport): Locator =>
  viewport === desktop ? page.locator('#open-settings').first() : page.locator('#phone-nav-search')

/**
 * Point at UI, end to end (plans/work/visual-editing.md V4): an agent calls `page.pick` on the owner's only paired tab
 * (no pairing id: V2), the person clicks one button, and the answer names the file and line that draws it (V3's dev
 * stamp), its component chain, a props summary and a crop. The click picks: it never presses the button underneath.
 */
describe('webmcp: page.pick returns the file of the element a person clicked', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'an agent call answers with the clicked button’s file:line, components and crop, and the button is not pressed',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, paths } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), {
            page: 'vite',
            browserArgs: webmcpBrowser,
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          for (const viewport of [desktop, phone]) {
            const page = yield* open(viewport, coldLoad)
            const { call, request, pairing } = yield* pairedTools(page, viewport)
            const target = targetOf(page, viewport)
            yield* Effect.promise(() => target.waitFor({ state: 'visible', timeout: 20_000 }))
            // The agent's call: no pairing id while the caller has exactly this one tab. The desktop tab's pairing outlives
            // its closed page until it is abandoned, so the phone's call names its own.
            const input = { tool: 'page.pick', input: {} }
            const picking = yield* request(pageCallOp.id, viewport === desktop ? input : { ...input, pairing }).pipe(Effect.forkScoped)
            yield* Effect.promise(() => page.locator('[data-notre-pick]').waitFor({ state: 'visible', timeout: 10_000 }))
            if (viewport === desktop) yield* Effect.promise(() => target.hover())
            yield* paths.shoot(page, `webmcp-pick-${viewport.name}.png`)
            yield* Effect.promise(() => (viewport.touch === true ? target.tap() : target.click()))
            const reply = yield* Fiber.join(picking)
            assert.isTrue(reply.ok, JSON.stringify(reply.body))
            const output = Schema.decodeUnknownSync(pageCallOp.output)(reply.body)
            const picked = Schema.decodeUnknownSync(Picked)(output.structuredContent).picked
            const stamped = yield* Effect.promise(() => target.getAttribute('data-notre-source'))
            assert.strictEqual(`${picked.source.file}:${picked.source.line}`, stamped, 'the file:line the dev server stamped on that button')
            const line = (yield* fs.readFileString(path.join(paths.root, '..', '..', picked.source.file))).split('\n')[picked.source.line - 1] ?? ''
            assert.match(line, new RegExp(`\\bh\\.${picked.tag}\\b`, 'u'), 'that line builds the element')
            assert.isAbove(picked.components.length, 0, 'the component chain around it')
            assert.strictEqual(picked.component, picked.components[0])
            assert.isAbove(picked.rect.width, 0)
            assert.isDefined(picked.crop, 'a crop of the element')
            assert.match(picked.crop?.dataUrl ?? '', /^data:image\/(?:png|jpeg|webp);base64,/u)
            // The crop the agent got, kept beside the screenshots as evidence.
            if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1' && picked.crop !== undefined)
              yield* writeScreenshotReported({
                file: path.join(paths.artifacts, `webmcp-pick-crop-${viewport.name}.png`),
                bytes: Uint8Array.from(atob(picked.crop.dataUrl.slice(picked.crop.dataUrl.indexOf(',') + 1)), char => char.charCodeAt(0)),
              })
            yield* Effect.promise(() => page.locator('[data-notre-pick]').waitFor({ state: 'detached' }))
            const frame = Schema.decodeUnknownSync(Frame)((yield* call('page.state')).structuredContent).frame
            assert.deepStrictEqual(
              frame.overlays.map(overlay => overlay.id),
              [],
              'the pick swallowed the click: nothing opened',
            )
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process and one Chromium, two viewports, each waiting on one person's click. Its first load waits out a cold dev server.
      240_000,
    )
  })
})
