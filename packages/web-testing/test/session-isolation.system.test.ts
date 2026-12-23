import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { Effect, Exit, FileSystem, Path, Schema } from 'effect'
import type { Page } from '@playwright/test'
import { desktop, devServer, openSession, platform } from '@notrecode/web-testing'

/**
 * Sessions of one test worker share a server process and a browser (`warm-server.ts`, `workerBrowser`). The first session
 * here writes everything a test can reach: the environment, settings, a thread, the home's files, and in the browser
 * storage, a cookie, a cache, a database and a granted permission. The next one must read as a first one would.
 */
const script = JSON.stringify([{ text: ['The first session answered.'] }])

const meta = (page: Page, name: string) => Effect.promise(async () => (await page.locator(`meta[name="${name}"]`).getAttribute('content')) ?? '')

const caller = Effect.fn('session caller')(function* (page: Page) {
  const server = yield* meta(page, 'notrecode-server')
  const token = yield* meta(page, 'notrecode-token')

  return { token, call: (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input }) }
})

/** What the browser holds for this page: names only, sorted, so two reads compare. */
const browserState = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => ({
      local: Object.keys(localStorage).filter(key => key.startsWith('pollution')),
      session: Object.keys(sessionStorage).filter(key => key.startsWith('pollution')),
      cookie: document.cookie.includes('pollution'),
      caches: (await caches.keys()).filter(name => name.startsWith('pollution')),
      databases: (await indexedDB.databases()).map(each => each.name ?? '').filter(name => name.startsWith('pollution')),
      global: 'pollution' in globalThis,
      location: (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted',
    })),
  )

const clean = { local: [], session: [], cookie: false, caches: [], databases: [], global: false, location: false }

const pollute = (page: Page) =>
  Effect.promise(async () => {
    await page.context().grantPermissions(['geolocation'])
    await page.evaluate(async () => {
      localStorage.setItem('pollution', '1')
      sessionStorage.setItem('pollution', '1')
      document.cookie = 'pollution=1; path=/; max-age=3600'
      await (await caches.open('pollution')).put('/pollution', new Response('1'))
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('pollution', 1)
        request.onsuccess = () => (request.result.close(), resolve())
        request.onerror = () => reject(request.error ?? new Error('the database did not open'))
      })
      Object.assign(globalThis, { pollution: 1 })
    })
  })

describe('two sessions in one warm server and one browser', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the second session sees nothing of the first',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const first = yield* Effect.scoped(
            Effect.gen(function* () {
              const session = yield* openSession(script, {
                devArgs: ['--token', 'pollution-token'],
                env: { NOTRECODE_WEB_OWNER: '1', NOTRECODE_WEB_ENABLE: 'members', NOTRECODE_SECRET_POLLUTION: 'left', NOTRECODE_WEB_SETTINGS_OPENS_IN: 'tab' },
              })
              const page = yield* session.open(desktop)
              const { call } = yield* caller(page)
              yield* pollute(page)
              const left = yield* browserState(page)
              assert.isTrue(left.cookie && left.location, 'the pollution took, or the test proves nothing')
              yield* call('members.me', {})
              yield* call('threads.create', { title: 'Pollution thread' })
              yield* call('config.set', { key: 'web.busyEnter', value: 'steer' })
              assert.include(yield* call('config.get', { key: 'web.busyEnter' }), 'steer')
              yield* fs.writeFileString(path.join(session.home, 'pollution.txt'), 'left')

              return { home: session.home }
            }),
          )
          assert.isFalse(yield* fs.exists(first.home), 'the first home is removed with its session')

          const second = yield* openSession(script)
          const page = yield* second.open(desktop)
          const { call, token } = yield* caller(page)
          assert.notStrictEqual(second.home, first.home)
          assert.notStrictEqual(token, 'pollution-token')
          assert.deepStrictEqual(yield* browserState(page), clean)
          const members = yield* Effect.exit(call('members.me', {}))
          assert.isTrue(Exit.isFailure(members), 'the plugin the first environment enabled is off again')
          assert.notInclude(yield* call('threads.list', {}), 'Pollution')
          const settings = yield* call('config.get', { keys: ['web.busyEnter', 'web.settingsOpensIn'] })
          assert.include(settings, '"value":"queue","source":"default"')
          assert.include(settings, 'overlay')
          assert.isFalse(yield* fs.exists(path.join(second.home, 'pollution.txt')))
          assert.deepStrictEqual(second.pageErrors, [])
        }),
      // The first session of a run may build the page.
      180_000,
    )

    it.effect(
      'sessions one after another use one process, two at once use two, and a process is not reused while it is held',
      () =>
        Effect.gen(function* () {
          const one = yield* Effect.scoped(Effect.map(devServer(script), session => session.ready.pid))
          const [left, right] = yield* Effect.scoped(
            Effect.all([devServer(script), devServer(script)], { concurrency: 'unbounded' }).pipe(Effect.map(both => both.map(session => session.ready.pid))),
          )
          assert.include([left, right], one, 'the process of the closed session serves again')
          assert.notStrictEqual(left, right, 'two open sessions never share one')
        }),
      180_000,
    )
  })
})
