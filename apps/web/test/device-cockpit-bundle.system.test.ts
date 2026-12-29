import { assert, describe, it } from '@effect/vitest'
import { launchBrowser, mintOwnerLink, platform, runNotre, servedBundle, setupLeft, startOwnedServe } from '@notrecode/web-testing'
import { Effect, FileSystem, Path } from 'effect'

// Each string belongs to the implementation, never its lazy registration. The live enable is the positive control.
const islands = ['data-device-listener', 'data-device-header-launcher', 'data-device-cockpit', 'data-settings-devices', 'data-floating-device-key']

describe('Device Cockpit in the shipped bundle', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'loads device code only on opt-in and removes the listener on live disable',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'device-bundle-' })
          const dist = path.join(home, 'dist')
          yield* fs.copy(yield* servedBundle, dist)
          const bundle = path.join(dist, 'notre.mjs')
          const chunks = path.join(dist, 'chunks')
          const factories = ['real device tools make', 'real device hub make', 'agent commands make']
          const chunksWithMarkers = yield* Effect.forEach(
            (yield* fs.readDirectory(chunks)).filter(file => file.endsWith('.mjs') || file.endsWith('.js')),
            file =>
              fs.readFileString(path.join(chunks, file)).pipe(Effect.map(source => ({ file, markers: factories.filter(marker => source.includes(marker)) }))),
            { concurrency: 8 },
          )
          const serverChunks = chunksWithMarkers.filter(chunk => chunk.markers.length > 0)
          assert.sameMembers([...new Set(serverChunks.flatMap(chunk => chunk.markers))], factories)
          // Mark evaluation in this scratch copy only. Node's ESM debug output varies by runtime.
          for (const chunk of serverChunks) {
            const file = path.join(chunks, chunk.file)
            const marker = JSON.stringify('device-evaluated:' + chunk.file + '\n')
            yield* fs.writeFileString(file, (yield* fs.readFileString(file)) + '\n;globalThis.process.stderr.write(' + marker + ')\n')
          }
          const browser = yield* launchBrowser()
          const config = path.join(home, 'config.json')
          yield* fs.writeFileString(config, JSON.stringify(setupLeft({})))
          const created = yield* runNotre({ bundle, home, cwd: home, args: ['threads', 'new', 'Device check'] })
          assert.strictEqual(created.code, 0)
          const thread = created.stdout.split('\n')[0]?.trim() ?? ''
          assert.isNotEmpty(thread)
          const data = path.join(home, 'plugins', 'device-cockpit', 'data')
          const pid = yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* startOwnedServe({
                home,
                bundle,
                cwd: home,
                env: { NOTRECODE_SHARED_SERVER: 'off' },
                args: ['--no-hot'],
              })
              const page = yield* Effect.acquireRelease(
                Effect.promise(() => browser.newPage()),
                tab => Effect.promise(() => tab.close()),
              )
              const link = yield* mintOwnerLink({ url: server.url, home })
              let lists = 0
              page.on('websocket', socket =>
                socket.on('framesent', frame => {
                  if (/device\.list|deviceCockpit\.state\.(?:watch|refresh)/u.test(String(frame.payload))) lists++
                }),
              )
              const scripts = yield* Effect.promise(async () => {
                await page.coverage.startJSCoverage({ resetOnNavigation: false })
                await page.goto(link)
                await page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached' })
                await page.goto(server.url + '/?thread=' + encodeURIComponent(thread))
                await page.locator('#message-draft').first().waitFor({ state: 'attached' })
                await page.locator('[data-plugins="loaded"]').first().waitFor({ state: 'attached' })
                return page.coverage.stopJSCoverage()
              })
              // No evaluation of the factory means no device-owned timers, downloads or processes can start.
              const loaded = Effect.map(server.stderr, modules =>
                serverChunks.filter(chunk => modules.includes('device-evaluated:' + chunk.file + '\n')).flatMap(chunk => chunk.markers),
              )
              assert.deepStrictEqual(yield* loaded, [])
              assert.deepStrictEqual(
                islands.filter(marker => scripts.some(script => script.source?.includes(marker))),
                [],
              )
              assert.isFalse(yield* fs.exists(data))
              assert.strictEqual(lists, 0)
              const listener = page.locator('[data-device-listener]').first()
              for (const action of ['enable', 'disable'] as const) {
                const result = yield* runNotre({ bundle, home, cwd: home, args: ['plugins', action, 'device-cockpit'] })
                assert.strictEqual(result.code, 0, action)
                yield* Effect.promise(() => listener.waitFor({ state: action === 'enable' ? 'attached' : 'detached' }))
                assert.isTrue(globalThis.process.kill(server.pid, 0))
                assert.include(yield* loaded, 'real device tools make')
                for (const record of ['hub/process.json', 'agent/agent-device/daemon.json', 'npm-cache']) {
                  assert.isFalse(yield* fs.exists(path.join(data, record)), record)
                }
              }

              return server.pid
            }),
          )
          assert.throws(() => globalThis.process.kill(pid, 0), /ESRCH/u)
        }).pipe(Effect.scoped),
      // One shared web and CLI build, two live generation changes and a real browser.
      240_000,
    )
  })
})
