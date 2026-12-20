// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { startDownload } from '../src/download.ts'

/** The browser's own download of a plugin byte stream (VS Code's explorer Download…): one click on a link named for saving, then gone. */
describe('startDownload', () => {
  it.effect('clicks a saving link to a plugin stream once and leaves nothing behind in the page', () =>
    Effect.gen(function* () {
      const clicked: Array<{ readonly href: string; readonly download: string; readonly rel: string }> = []
      const onClick = (event: MouseEvent) => {
        event.preventDefault()
        const link = event.target
        if (!(link instanceof HTMLAnchorElement)) return
        clicked.push({ href: link.getAttribute('href') ?? '', download: link.getAttribute('download') ?? 'none', rel: link.rel })
      }
      document.addEventListener('click', onClick)
      const started = yield* startDownload('/plugins/tools-core/download/site%20export.zip?ticket=ab12')
      document.removeEventListener('click', onClick)
      assert.isTrue(started)
      assert.deepStrictEqual(clicked, [{ href: '/plugins/tools-core/download/site%20export.zip?ticket=ab12', download: '', rel: 'noopener' }])
      assert.strictEqual(document.querySelectorAll('a[download]').length, 0)
    }),
  )

  it.effect('follows no link outside the plugin streams, another origin included', () =>
    Effect.gen(function* () {
      let clicks = 0
      const onClick = (event: MouseEvent) => {
        event.preventDefault()
        clicks += 1
      }
      document.addEventListener('click', onClick)
      const answers = yield* Effect.forEach(['https://evil.test/plugins/x', '//evil.test/plugins/x', '/api/rpc', 'javascript:alert(1)'], startDownload)
      document.removeEventListener('click', onClick)
      assert.deepStrictEqual(answers, [false, false, false, false])
      assert.strictEqual(clicks, 0)
    }),
  )
})
