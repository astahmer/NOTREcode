import { assert, describe, it } from '@effect/vitest'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { platform, servedBundle, setupLeft } from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * NF6: a reader on a locked-down network still sees a diagram. Process 1 is the built CLI bundle (`--no-binaries`), run
 * from a directory that holds no checkout, so the whole web UI — Pele's lazy chunk included — is answered from the
 * bundle over the server's own origin. Process 2 is Chromium: every request whose host is not loopback is aborted and
 * recorded before it leaves the browser, so a third-party fetch is an assertion failure rather than a slow load.
 *
 * Three claims, one page: the diagram frame's `srcdoc` carries a CSP whose every source is a quoted keyword (no host,
 * third-party or otherwise, may be loaded into it), the chunk that rendered the SVG was answered by this server's own
 * origin, and the SVG is drawn while nothing off this machine was attempted.
 */

const viewports = [
  { name: 'desktop', width: 1280, height: 800, touch: false },
  { name: 'phone', width: 390, height: 844, touch: true },
] as const

/** The scripted reply: one closed Mermaid fence, so the timeline mounts the fence and Pele's chunk. */
const turns = JSON.stringify([{ text: ['```mermaid\nflowchart LR\n  Receive[Receive task] --> Render[Render the diagram]\n```'] }])

const spawn = (options: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, options.args, {
        cwd: options.cwd,
        env: { ...options.env, NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '' },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
  })

/** `notre serve` prints its address on stdout once bound; stderr is drained so the server never blocks on a pipe. */
const startServe = (options: { readonly bundle: string; readonly home: string; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [options.bundle, 'serve', '--port', '0'],
      cwd: options.cwd,
      env: {
        ...options.env,
        PATH: globalThis.process.env['PATH'] ?? '',
        HOME: options.home,
        NOTRECODE_HOME: options.home,
        NOTRECODE_PROJECT: options.cwd,
        NOTRECODE_OPEN: '0',
        NOTRECODE_COMPILE_CACHE: 'off',
      },
    })
    yield* child.stderr.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('http://')),
      Stream.runHead,
    )
    if (Option.isNone(line)) return yield* Effect.die(new Error(`notre serve exited ${yield* child.exitCode} before printing its address`))

    return { child, url: line.value }
  })

/** One call on the server's own HTTP channel, as the token names: the owner sets up the thread the page opens. */
const call = (options: { readonly url: string; readonly token: string; readonly operation: string; readonly body: unknown }) =>
  Effect.map(
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise(() =>
        fetch(`${options.url}/invoke/${options.operation}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
          body: JSON.stringify(options.body),
        }),
      )

      return { status: response.status, body: yield* Effect.tryPromise(() => response.text()) }
    }),
    answered => ({ ...answered, ok: answered.status === 200 }),
  )

const callOk = (options: { readonly url: string; readonly token: string; readonly operation: string; readonly body: unknown }) =>
  Effect.gen(function* () {
    const answered = yield* call(options)
    if (!answered.ok) return yield* Effect.die(new Error(`${options.operation} answered ${answered.status}: ${answered.body}`))

    return answered.body
  })

const MintedLink = Schema.Struct({ link: Schema.String })
const CreatedThread = Schema.Struct({ id: Schema.String })

/** One script the page loaded: where it came from and whether its body carries Pele's own renderer. */
const ScriptResource = Schema.Struct({ url: Schema.String, renderer: Schema.Boolean })

/** A host this machine answers on: the one thing a page may reach while every other host is blocked. */
const loopback = (hostname: string) => hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 30_000 }))
const seeAttached = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout: 30_000 }))

const open = (browser: Browser, viewport: (typeof viewports)[number]) =>
  Effect.promise(() =>
    browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      reducedMotion: 'reduce',
      hasTouch: viewport.touch,
      isMobile: viewport.touch,
    }),
  )

describe('web: the served diagram chunk under a locked-down CSP', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'notre serve answers the Pele chunk from its own origin, the frame allows no host, and the diagram draws with every other host blocked',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-csp-' })
          const serveHome = path.join(scratch, 'serve-home')
          const outside = path.join(scratch, 'outside')
          const scriptFile = path.join(scratch, 'turns.json')
          for (const directory of [serveHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          yield* fs.writeFileString(scriptFile, turns)
          const ownerToken = `owner-${WallClock.randomId()}`
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                server: {
                  host: '127.0.0.1',
                  port: 0,
                  tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }],
                  expose: ['@default', '@ui', '@admin'],
                },
              }),
              null,
              2,
            )}\n`,
          )

          const bundle = yield* servedBundle
          const serve = yield* Effect.acquireRelease(
            startServe({
              bundle: path.join(bundle, 'notre.mjs'),
              home: serveHome,
              cwd: outside,
              env: { NOTRECODE_SECRET_OWNER: ownerToken, NOTRECODE_SCRIPTED_MODEL: scriptFile },
            }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )
          const serveOrigin = new URL(serve.url).origin
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const pageErrors: Array<string> = []

          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))(
            yield* callOk({ url: serve.url, token: ownerToken, operation: 'threads.create', body: { title: 'diagram offline' } }),
          )

          for (const viewport of viewports) {
            const context: BrowserContext = yield* Effect.acquireRelease(open(browser, viewport), (instance: BrowserContext) =>
              Effect.promise(() => instance.close()),
            )
            // Every host but this machine is cut before it leaves the browser: an offline or LAN-only reader's network.
            const foreign: Array<string> = []
            yield* Effect.promise(() =>
              context.route('**/*', route => {
                const url = new URL(route.request().url())
                if (!loopback(url.hostname)) {
                  foreign.push(route.request().url())
                  return route.abort()
                }
                return route.continue()
              }),
            )
            const page = yield* Effect.acquireRelease(
              Effect.promise(() => context.newPage()),
              (current: Page) => Effect.promise(() => current.close()),
            )
            page.on('pageerror', error => pageErrors.push(`${viewport.name}: ${error.message}`))
            page.on('console', message => {
              if (message.type() === 'error') pageErrors.push(`${viewport.name}: ${message.text()}`)
            })
            // The whole shell loads past the default 250 resource timing entries before Pele's lazy chunk arrives.
            yield* Effect.promise(() => page.addInitScript(() => performance.setResourceTimingBufferSize(2000)))

            const link = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(
              yield* callOk({ url: serve.url, token: ownerToken, operation: 'web.signIn', body: {} }),
            )
            yield* Effect.promise(() => page.goto(link.link))
            yield* connected(page)
            // The thread the diagram is drawn in, named by the page's own URL state (`?thread=`).
            yield* Effect.promise(() => page.goto(`${serve.url}/?thread=${encodeURIComponent(thread.id)}`))
            // The page first draws its new-thread composer, then applies `?thread=`: only the composer inside that thread's
            // panel sends to it, so a draft typed earlier went to a panel the URL was about to replace.
            const draft = `[data-thread-panel="${thread.id}"] #message-draft`
            yield* seeAttached(page, draft)

            yield* Effect.promise(() => page.fill(draft, 'Draw the flowchart'))
            yield* Effect.promise(() => page.press(draft, 'Enter'))
            // The fence mounts its frame at once and fills it when Pele's chunk arrives: the label proves the SVG drew.
            const frame = page.locator('#messages [data-turn="agent"] iframe[data-mermaid]').first()
            yield* Effect.promise(() => frame.waitFor({ state: 'attached', timeout: 30_000 }))
            const rendered = frame.contentFrame()
            yield* Effect.promise(() => rendered.getByText('Render the diagram', { exact: true }).waitFor({ timeout: 30_000 }))
            assert.strictEqual(yield* Effect.promise(() => rendered.locator('svg').count()), 1, 'the diagram is drawn inside its frame')

            // Claim 1: the frame's policy lets no host in, third-party or otherwise. Only quoted keywords are sources,
            // so a CDN host, a scheme or even `'self'`-adjacent origin in any directive fails here.
            const csp = yield* Effect.promise(() =>
              page.evaluate(() => {
                const srcdoc = document.querySelector('#messages iframe[data-mermaid]')?.getAttribute('srcdoc') ?? ''
                return (
                  new DOMParser().parseFromString(srcdoc, 'text/html').querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ??
                  ''
                )
              }),
            )
            assert.notStrictEqual(csp, '', 'the diagram frame ships a CSP')
            const sources = csp
              .split(';')
              .flatMap(directive => directive.trim().split(/\s+/u).slice(1))
              .filter(source => source !== '')
            const hosts = sources.filter(source => !/^'[^']*'$/u.test(source))
            assert.deepStrictEqual(hosts, [], `the diagram frame's CSP names no host, only quoted keywords: ${csp}`)
            assert.include(csp, "default-src 'none'", 'the diagram frame loads nothing by default')

            // Claim 2: the chunk that rendered the SVG was answered by this server's own origin, from the bundle.
            const scripts = yield* Schema.decodeUnknownEffect(Schema.Array(ScriptResource))(
              yield* Effect.promise(() =>
                page.evaluate(async () => {
                  const loaded = performance
                    .getEntriesByType('resource')
                    .map(entry => entry.name)
                    .filter(name => name.startsWith('http') && new URL(name).pathname.endsWith('.js'))
                  const named: Array<{ url: string; renderer: boolean }> = []
                  for (const name of loaded) {
                    const text = await (await fetch(name)).text()
                    named.push({ url: name, renderer: text.includes('renderAsync') })
                  }
                  return named
                }),
              ),
            )
            const renderers = scripts.filter(script => script.renderer)
            assert.isAbove(renderers.length, 0, `the page fetched Pele's chunk: ${JSON.stringify(scripts.map(script => script.url))}`)
            for (const renderer of renderers) {
              assert.strictEqual(new URL(renderer.url).origin, serveOrigin, 'the Mermaid/Pele chunk is served by this installation, never a third-party host')
            }

            // Claim 3: nothing off this machine was even attempted while the diagram drew.
            assert.deepStrictEqual(foreign, [], 'the page reached no host but this one')
            yield* Effect.promise(() => context.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: no CSP refusal, no unhandled throw')
        }).pipe(Effect.scoped),
      // Builds the whole web UI into the CLI bundle, boots a real `notre serve` from it outside a checkout, writes a
      // scripted turn and draws the diagram in two Chromium contexts; the work is cross-process and the machine may be
      // loaded.
      180_000,
    )
  })
})
