import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { platform, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Dogfood 2026-12-05 d-web #9: 400 lines of log (31 KB, under the 32 KiB byte threshold) went inline and grew the
 * composer to 320 px of log. A paste of 100 lines or more now goes in as a text file, as a 32 KiB one does. Screenshots
 * under `apps/web/artifacts/long-paste/` with `NOTRECODE_SCREENSHOTS=1`.
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** 400 lines, about 31 KB: the dogfood's paste. */
const log = Array.from({ length: 400 }, (_, index) => `2026-12-05 00:12:${String(index % 60).padStart(2, '0')} INFO step ${index} finished in 12 ms ok`).join(
  '\n',
)

const pasteText = (page: Page, text: string) =>
  Effect.promise(() =>
    page.evaluate(pasted => {
      const transfer = new DataTransfer()
      transfer.setData('text/plain', pasted)
      const draft = document.querySelector<HTMLElement>('#message-draft')
      draft?.focus()
      draft?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
    }, text),
  )

describe('web: a long paste of short lines', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'goes in as a text file instead of growing the composer',
      () =>
        Effect.gen(function* () {
          assert.isBelow(new TextEncoder().encode(log).byteLength, 32 * 1024, 'the paste stays under the byte threshold')
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Done.'] }]))
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* Effect.promise(() => page.locator('#message-draft').waitFor())
            yield* pasteText(page, log)
            yield* seeText(page, '#attachment-tray', 'pasted-')
            yield* paths.shoot(page, `long-paste/${viewport.name}.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
