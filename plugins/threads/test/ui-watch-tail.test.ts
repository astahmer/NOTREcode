import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * A view that follows a thread opens `messages.watch` with a `tail`. Without one the server reads every message of the
 * thread into the first event, sends it to the page and keeps it for as long as the view stays open: on 2026-12-18 the
 * review card's unbounded watch held a 25,850-message coordinator thread, 74 MB of a 204 MB serve heap
 * (`plugins/threads/src/portable.ts`, the `Snapshot` the stream starts with).
 */
const watchCall = /\.stream\(\s*messagesWatch\s*,([^)]*)\)/gu

describe('messages.watch in views', () => {
  it.live(
    'every view that watches a thread asks for a tail',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
        const files = yield* fs.glob('{plugins/*/src/ui,apps/web/src}/**/*.ts', { root, exclude: ['**/node_modules', '**/dist'] })
        assert.isAbove(files.length, 40, 'the scan reached the plugin views and the web app')
        const offenders: Array<string> = []
        for (const file of files) {
          const text = yield* fs.readFileString(path.join(root, file))
          for (const match of text.matchAll(watchCall)) if (!/\btail\b/u.test(match[1] ?? '')) offenders.push(`${file}: ${match[0].trim()}`)
        }
        assert.deepStrictEqual(offenders, [])
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
