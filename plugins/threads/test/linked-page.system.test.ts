import { assert, describe, it } from '@effect/vitest'
import { openSession, platform, seeAttached, seeText, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * A page an agent stored and links in its answer (`[as a page](artifact:sha256:…)`) opens as a page (owner, 2026-12-29:
 * "the link doesnt open"): the link is a file chip, never a picture the server did not send, and a press shows the page
 * in File preview, in its sandboxed frame. What only a browser shows: the chip and the panel at 1280 and 390 px.
 *
 * Screenshots under `plugins/threads/artifacts/linked-page/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const html =
  '<!doctype html><meta charset="utf-8"><title>Two layouts</title><body style="font:16px system-ui;padding:24px"><h1>Two layouts</h1><p>The left one keeps the list; the right one keeps the preview.</p></body>'
const bytes = new TextEncoder().encode(html)
const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('')
const base64 = btoa(String.fromCodePoint(...bytes))
const page = `artifact:sha256:${hex}`

const script = JSON.stringify([{ match: 'Compare the layouts', text: [`Here is the comparison [as a page](${page}).`] }])

const Stored = Schema.Struct({ uri: Schema.String })

describe('web: a page an answer links', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'is a file chip that opens the page in File preview, at both widths',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, invoke, paths } = yield* openSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'linked-page'), { recursive: true })
          const thread = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(yield* invoke('threads.create', { title: 'Layouts' })).id
          const stored = Schema.decodeUnknownSync(Stored)(
            yield* invoke('artifacts.put', { base64, name: 'compare.html', mediaType: 'text/html', pinned: true }),
          )
          assert.strictEqual(stored.uri, page, 'the link the answer holds is the stored page')
          yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Compare the layouts' }] })
          yield* invoke('agent.run', { threadId: thread, agent: 'default', wait: true })

          for (const viewport of viewports) {
            const tab = yield* open(viewport)
            yield* Effect.promise(() => tab.goto(`${tab.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread)}`))
            yield* seeAttached(tab, '#connection[data-status="connected"]')
            const chip = `[data-file-ref="${page}"]`
            yield* seeText(tab, chip, 'as a page')
            assert.strictEqual(yield* Effect.promise(() => tab.locator(`[data-image-ref="${page}"]`).count()), 0, `${viewport.name}: never a picture`)
            yield* paths.shoot(tab, `linked-page/${viewport.name}-answer.png`)
            yield* Effect.promise(() => tab.locator(chip).click())
            // A phone opens the panel full screen, outside the desktop's panel frames.
            const frame = viewport.touch === true ? 'iframe[sandbox]' : '[data-wb-kind="file-preview"] iframe[sandbox]'
            yield* seeAttached(tab, frame)
            const origin = yield* Effect.promise(() => tab.locator(frame).getAttribute('sandbox'))
            assert.notInclude(origin ?? '', 'allow-same-origin', `${viewport.name}: the page keeps off the app's origin`)
            yield* Effect.promise(() => tab.frameLocator(frame).getByRole('heading', { name: 'Two layouts' }).waitFor({ timeout: 15_000 }))
            yield* paths.shoot(tab, `linked-page/${viewport.name}-preview.png`)
            yield* Effect.promise(() => tab.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, one scripted turn and the page at two widths.
      120_000,
    )
  })
})
