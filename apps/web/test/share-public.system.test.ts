import { assert, describe, it } from '@effect/vitest'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { letGuestIn, openThreads, platform, servedBundle, stopSupervisorOnClose, type Viewport } from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Owner, 2026-12-06: "the Share link is a localhost URL; I need a quick way to expose it for my friend". Sam's `notre serve`
 * binds 127.0.0.1 with no public address. In Share he invites Bea: the sheet says only this computer could open the link
 * and offers Make reachable; Turn on starts the tunnel (a fake `tailscale` that prints a Funnel URL, so nothing reaches the
 * internet) and the invitation is made on the public URL. Bea's browser then arrives the way a Funnel delivers her: at the
 * public host, carrying `Tailscale-Funnel-Request`. She is never handed the owner's page, her invitation opens the one
 * thread, another thread's address shows her nothing, and Stop ends the public URL.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/r47-share/{desktop,phone}-{01-offer,02-reachable}.png`.
 */

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/**
 * The public host the fake Funnel prints. The browser maps it, whatever the port, to the served port of this machine and
 * keeps the public `Host`, port included, as Tailscale's edge does: an invitation opens only on the `Host` it was made for.
 */
const publicHost = 'box-a.tail0000.ts.net'
const browserArgs = (port: number) => [`--host-resolver-rules=MAP ${publicHost} 127.0.0.1:${String(port)}`]

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const reservePort: Effect.Effect<number> = Effect.scoped(
  NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Effect.map(server => (server.address._tag === 'InetAddressV4' ? server.address.port : 0))),
).pipe(Effect.orDie)

/** A `tailscale` that is connected, allows Funnel, and in the foreground prints its URL until it is killed. */
const fakeTailscale = (options: { readonly dir: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const binary = path.join(options.dir, 'tailscale')
    const log = path.join(options.dir, 'tailscale.log')
    const status = JSON.stringify({ BackendState: 'Running', Self: { CapMap: { funnel: null } } })
    yield* fs.writeFileString(
      binary,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> ${quote(log)}`,
        `if [ "$*" = 'status --json' ]; then printf '%s\\n' ${quote(status)}; exit 0; fi`,
        // The owner's own tailnet serve holds 443 and 8443 (his Mac does): Funnel must take 10000.
        `if [ "$1 $2" = 'serve status' ]; then printf '%s\\n' ${quote(JSON.stringify({ TCP: { '443': { HTTPS: true }, '8443': { HTTPS: true } } }))}; exit 0; fi`,
        `trap 'kill $waiting 2>/dev/null; printf "stopped\\n" >> ${quote(log)}; exit 0' TERM INT`,
        `printf 'Available on the internet:\\n\\nhttps://${publicHost}:10000/\\n'`,
        'sleep 600 & waiting=$!',
        'wait $waiting',
        '',
      ].join('\n'),
    )
    yield* fs.chmod(binary, 0o755)

    return { binary, log }
  })

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 }))

const startServe = (options: { readonly bundle: string; readonly home: string; readonly outside: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, [options.bundle, 'serve'], {
        cwd: options.outside,
        env: {
          NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '',
          ...options.env,
          PATH: globalThis.process.env['PATH'] ?? '',
          HOME: options.home,
          NOTRECODE_HOME: options.home,
          NOTRECODE_PROJECT: options.outside,
          NOTRECODE_OPEN: '0',
        },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
    const said: Array<string> = []
    yield* child.stderr.pipe(
      Stream.decodeText,
      Stream.runForEach(text => Effect.sync(() => said.push(text))),
      Effect.forkScoped,
    )
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('http://')),
      Stream.runHead,
    )
    if (Option.isNone(line))
      return yield* Effect.die(new Error(`notre serve exited ${yield* child.exitCode} before printing its address: ${said.join('').slice(-1500)}`))

    return { child, url: line.value }
  })

const call = (options: { readonly url: string; readonly token?: string; readonly operation: string; readonly body: typeof Schema.Json.Type }) =>
  Effect.gen(function* () {
    const headers = new Headers({ 'content-type': 'application/json' })
    if (options.token !== undefined) headers.set('authorization', `Bearer ${options.token}`)
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.url}/invoke/${options.operation}`, { method: 'POST', headers, body: JSON.stringify(options.body) }),
    )

    return { status: response.status, body: yield* Effect.tryPromise(() => response.text()) }
  }).pipe(Effect.orDie)

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const MintedLink = Schema.fromJsonString(Schema.Struct({ link: Schema.String }))

const openThread = (page: Page, viewport: Viewport, title: string, threadId: string) =>
  Effect.gen(function* () {
    yield* openThreads(page, viewport)
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: title })
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
      await page.locator(`[data-thread-panel="${threadId}"]`).waitFor({ state: 'attached', timeout: 30_000 })
    })
  })

describe('web: Share reaches a friend outside this computer', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Turn on makes the invitation public; the friend who arrives through the tunnel opens only that thread, never the owner’s page',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-share-public-' })
          const serveHome = path.join(scratch, 'serve-home')
          const outside = path.join(scratch, 'outside')
          for (const directory of [serveHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          yield* stopSupervisorOnClose({ home: serveHome })
          const tailscale = yield* fakeTailscale({ dir: scratch })
          const ownerToken = `owner-${WallClock.randomId()}`
          const port = yield* reservePort
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              {
                participant: { id: 'owner', kind: 'human' },
                // Only the owner signs in until a guest joins by an invitation: the people plugins load anyway (multiplayer M34).
                sharing: true,
                server: {
                  host: '127.0.0.1',
                  port,
                  tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }],
                  expose: ['@default', '@ui', '@admin'],
                },
                plugins: {
                  builtin: { tunnel: { enabled: true, config: { tailscaleBinary: tailscale.binary, cloudflaredBinary: path.join(scratch, 'none') } } },
                },
              },
              null,
              2,
            )}\n`,
          )
          const serve = yield* Effect.acquireRelease(
            startServe({ bundle, home: serveHome, outside, env: { NOTRECODE_SECRET_OWNER: ownerToken } }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )
          const owner = (operation: string, body: typeof Schema.Json.Type) =>
            call({ url: serve.url, token: ownerToken, operation, body }).pipe(
              Effect.flatMap(answer => (answer.status === 200 ? Effect.succeed(answer.body) : Effect.die(new Error(`${operation}: ${answer.body}`)))),
            )
          yield* owner('participants.set', { name: 'Sam' })
          const title = 'Retries'
          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title })).id
          yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Use a queue for the retries, capped at three.' }] })
          const secret = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title: 'Payroll' })).id

          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch({ args: browserArgs(port) })),
            (instance: Browser) => Effect.promise(() => instance.close()),
          )
          const open = (viewport: Viewport, headers: Readonly<Record<string, string>> = {}) =>
            Effect.gen(function* () {
              const context: BrowserContext = yield* Effect.acquireRelease(
                Effect.promise(() =>
                  browser.newContext({
                    viewport: { width: viewport.width, height: viewport.height },
                    reducedMotion: 'reduce',
                    hasTouch: viewport.touch ?? false,
                    isMobile: viewport.touch ?? false,
                    extraHTTPHeaders: { ...headers },
                  }),
                ),
                (instance: BrowserContext) => Effect.promise(() => instance.close()),
              )
              const page = yield* Effect.promise(() => context.newPage())

              page.setDefaultTimeout(60_000)
              return page
            })
          const shoot = (page: Page, name: string) =>
            Effect.gen(function* () {
              if (!screenshots) return
              const directory = path.resolve(import.meta.dirname, '..', 'artifacts', 'r47-share')
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), animations: 'disabled' }))
            })

          // Sam at his own machine, on the loopback address.
          const sam = yield* open(desktop)
          const samLink = Schema.decodeUnknownSync(MintedLink)(yield* owner('web.signIn', {})).link
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="invite-name"]').fill('Bea'))
          yield* Effect.promise(() => sam.locator('[data-share="invite"]').click())
          // Only this computer could open it: the sheet offers Make reachable instead of a link to 127.0.0.1.
          const reach = sam.locator('[data-share="reach"][data-reach="off"]')
          yield* Effect.promise(() => reach.waitFor({ state: 'visible', timeout: 30_000 }))
          assert.match(yield* Effect.promise(() => reach.innerText()), /Make reachable from the internet[\s\S]*Tailscale Funnel/u)
          yield* shoot(sam, 'desktop-01-offer.png')
          yield* Effect.promise(() => sam.locator('[data-share="make-reachable"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="reach"][data-reach="on"]').waitFor({ state: 'visible', timeout: 60_000 }))
          const minted = sam.locator('[data-share="minted"] input')
          yield* Effect.promise(() => minted.waitFor({ state: 'visible', timeout: 30_000 }))
          const link = yield* Effect.promise(() => minted.inputValue())
          assert.match(link, new RegExp(`^https://${publicHost.replaceAll('.', '\\.')}:10000/\\?thread=${thread}#login=`, 'u'), link)
          yield* shoot(sam, 'desktop-02-reachable.png')

          // Bea, through the tunnel: the public host, TLS ended at the edge, and the header Funnel adds to every request.
          const throughTunnel = link.replace('https://', 'http://')
          const funnel = { 'tailscale-funnel-request': '?1' }
          const stranger = yield* call({ url: `http://127.0.0.1:${String(port)}`, operation: 'threads.list', body: {} })
          assert.strictEqual(stranger.status, 401, 'without an invitation the API answers nothing')
          const local = yield* Effect.tryPromise(() => fetch(`http://127.0.0.1:${String(port)}/web/local`, { headers: funnel })).pipe(Effect.orDie)
          assert.strictEqual(local.status, 204, 'a tunnelled request is never handed the owner’s page credential')
          const bea = yield* open(phone, funnel)
          yield* Effect.promise(() => bea.goto(throughTunnel))
          // The named link binds to Bea's browser, which waits for Sam to compare the two words and let it in.
          yield* letGuestIn(bea, code => owner('invites.approve', { code }))
          yield* connected(bea)
          yield* Effect.promise(() => bea.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          yield* Effect.promise(() =>
            bea.locator('text=Use a queue for the retries').filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 30_000 }),
          )
          // Another thread's address shows her nothing of it: the guest reads the one thread it was invited to.
          yield* Effect.promise(() => bea.goto(`http://${publicHost}:10000/?thread=${secret}`))
          yield* connected(bea)
          assert.strictEqual(yield* Effect.promise(() => bea.locator('text=Payroll').count()), 0, 'the other thread stays invisible')
          assert.strictEqual(yield* Effect.promise(() => bea.locator('[data-share="open"]').count()), 0, 'and she cannot share anything')

          // Phone: the same sheet as a bottom sheet, the public address and Stop in it.
          const samPhone = yield* open(phone)
          // Every link follows the public URL now, a login link too: Sam's own phone asks for the loopback one.
          const phoneLink = Schema.decodeUnknownSync(MintedLink)(yield* owner('web.signIn', { origin: serve.url })).link
          assert.isTrue(Schema.decodeUnknownSync(MintedLink)(yield* owner('web.signIn', {})).link.startsWith(`https://${publicHost}:10000/`))
          yield* Effect.promise(() => samPhone.goto(phoneLink))
          yield* connected(samPhone)
          yield* openThread(samPhone, phone, title, thread)
          yield* Effect.promise(() => samPhone.locator('#thread-menu').click())
          yield* Effect.promise(() => samPhone.locator('[data-tab-menu-item="plugin:plugin-manager/share-thread"]').click())
          yield* Effect.promise(() => samPhone.locator('[data-share="reach"][data-reach="on"]').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* shoot(samPhone, 'phone-02-reachable.png')
          yield* Effect.promise(() => samPhone.locator('[data-share="stop-reach"]').click())
          yield* Effect.promise(() => samPhone.locator('[data-share="reach"][data-reach="on"]').waitFor({ state: 'detached', timeout: 30_000 }))
          const log = yield* fs.readFileString(tailscale.log)
          assert.include(log, 'funnel --yes --https=10000', 'the Funnel ran in the foreground, on a port no serve holds')
          assert.include(log, 'stopped', 'Stop ended the tunnel program')
          yield* shoot(samPhone, 'phone-01-offer.png')
        }).pipe(Effect.scoped),
      // A real `notre serve` from the shared bundle, three browser pages and a fake tunnel: ~25 s measured on build-box.
      180_000,
    )
  })
})
