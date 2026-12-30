import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { type BrowserContext, chromium } from 'playwright-core'
import { isDrawnOnCard, startOnCard } from '../src/graphics.ts'

/**
 * The claim: a browser is only left on the graphics card when a card draws its pages. What looks like one and is not, a
 * driver that draws on the processor, ends with that browser closed and the profile free for the next. Against the real
 * Chromium.
 */

const folderWith = (...names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const folder = yield* fs.makeTempDirectoryScoped()
    yield* Effect.forEach(names, name => fs.writeFileString(`${folder}/${name}`, ''))

    return folder
  })

describe('a graphics card for the pages', () => {
  it.live('is not tried on a machine that has none', () =>
    Effect.gen(function* () {
      const folder = yield* folderWith('card0')
      const started = yield* Effect.promise(() => startOnCard(() => assert.fail('there is no card to try'), folder))
      assert.isUndefined(started)
      assert.isUndefined(yield* Effect.promise(() => startOnCard(() => assert.fail('there is no card to try'), `${folder}/none`)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('is given up when the browser does not start with it', () =>
    Effect.gen(function* () {
      const folder = yield* folderWith('renderD128')
      assert.isUndefined(yield* Effect.promise(() => startOnCard(() => Promise.reject(new Error('no start')), folder)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  for (const { title, env } of [
    {
      title: 'is given up when its driver draws on the processor, and the profile opens again without it',
      env: { LIBGL_ALWAYS_SOFTWARE: '1' },
    },
    {
      title: 'is given up when its driver is missing, and the profile opens again without it',
      env: { __EGL_VENDOR_LIBRARY_FILENAMES: '/nonexistent' },
    },
  ]) {
    it.live(
      title,
      () =>
        Effect.gen(function* () {
          const [folder, profile] = [yield* folderWith('renderD128'), yield* folderWith()]
          const tried: Array<BrowserContext> = []
          const start = async (args: ReadonlyArray<string>) => {
            const context = await chromium.launchPersistentContext(profile, {
              channel: 'chromium',
              headless: true,
              args: [...args],
              env: { ...process.env, ...env },
            })
            tried.push(context)
            return context
          }
          yield* Effect.promise(async () => {
            assert.isUndefined(await startOnCard(start, folder))
            assert.lengthOf(tried, 1)
            assert.isFalse(tried[0]?.browser()?.isConnected())
            const context = await start([])
            assert.isFalse(await isDrawnOnCard(context))
            await context.close()
          })
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      // Starts two browsers.
      30_000,
    )
  }
})
