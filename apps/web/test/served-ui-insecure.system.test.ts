import { Host } from '@notrecode/host'
import { assert, describe, it } from '@effect/vitest'
import { chromium, type Browser, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { platform, servedBundle, setupLeft } from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The served UI over plain HTTP from a non-loopback address, the path the VPS trial advertised. A browser treats that
 * origin as insecure, so `crypto.subtle` is missing (Chromium trusts loopback and `*.localhost` only, not a LAN or
 * tailnet IP). The page's transport hashes operation contracts before it connects: without a fallback that check throws
 * `crypto.subtle is unavailable` and the page stays blank, with nothing on screen to say why. This signs in against
 * `notre serve --host <lan ip>` and reads the thread list a remote client created.
 *
 * The proof needs a real address that is not loopback: the test binds the machine's first non-internal IPv4 and fails
 * with the reason when there is none, because a loopback origin would be a secure context and prove nothing.
 */

const cliMain = `${import.meta.dirname}/../../cli/src/main.ts`
const repoRoot = `${import.meta.dirname}/../../..`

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

/** `notre serve --host <ip>` prints its address on stdout once bound; stderr is drained so the server never blocks on a pipe. */
const startServe = (options: {
  readonly bundle: string
  readonly home: string
  readonly cwd: string
  readonly host: string
  readonly env: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [options.bundle, 'serve', '--host', options.host, '--port', '0'],
      cwd: options.cwd,
      env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_COMPILE_CACHE: 'off' },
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

/** One command in another installation (`HOME`, so it never reads this checkout's config), as that home's participant. */
const runNotre = (options: { readonly home: string; readonly env: Readonly<Record<string, string>>; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [cliMain, ...options.args],
      cwd: repoRoot,
      env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_COMPILE_CACHE: 'off' },
    })
    yield* child.stdout.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    const stderr = yield* child.stderr.pipe(Stream.decodeText, Stream.mkString)
    const code = Number(yield* child.exitCode)
    if (code !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${code}: ${stderr}`))
  })

/** A one-use link for this server, minted by its owner token: what `notre web sign-in` prints, over the served origin. */
const mintLink = (options: { readonly url: string; readonly token: string }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.url}/invoke/web.signIn`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: '{}',
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`web.signIn answered ${response.status}: ${body}`))
    const decoded: unknown = JSON.parse(body)
    if (typeof decoded !== 'object' || decoded === null || !('link' in decoded) || typeof decoded.link !== 'string')
      return yield* Effect.die(new Error(`web.signIn answered no link: ${body}`))

    return decoded.link
  })

const open = (browser: Browser) =>
  Effect.promise(async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })
    return page
  })

/** Waits for one selector, then fails with what the page actually shows (a blank page has no locator to blame). */
const waitForPage = (page: Page, selector: string, description: string, pageErrors: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const found = yield* Effect.promise(() =>
      page
        .locator(selector)
        .first()
        .waitFor({ state: 'attached', timeout: 20_000 })
        .then(
          () => true,
          () => false,
        ),
    )
    if (found) return
    const shown = yield* Effect.promise(() => page.evaluate(() => document.body.innerText.slice(0, 600)))
    return yield* Effect.die(
      new Error(
        `${description} (${selector}) never appeared.\nurl: ${page.url()}\npage text: ${shown === '' ? '<empty>' : shown}\npage errors:\n${pageErrors.join('\n')}`,
      ),
    )
  })

describe('web: the served UI from an insecure origin', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a browser signs in over plain HTTP from a non-loopback address and the thread list renders',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* Host
          const address = (yield* host.networkAddresses).find(entry => entry.family === 'IPv4' && !entry.internal)
          if (address === undefined)
            return yield* Effect.die(new Error('this machine has no non-loopback IPv4: a loopback origin is a secure context, so this proof needs one'))

          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-insecure-' })
          const serveHome = path.join(scratch, 'serve-home')
          const remoteHome = path.join(scratch, 'remote-home')
          // The served process runs from an empty directory: `GET /` can only answer from the assets the bundle carries.
          const outside = path.join(scratch, 'outside')
          for (const directory of [serveHome, remoteHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          const ownerToken = `owner-${WallClock.randomId()}`
          const macToken = `mac-${WallClock.randomId()}`
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                server: {
                  host: address.address,
                  port: 0,
                  // A non-loopback, non-tailnet bind needs tokens before it will start: the install path reads these too.
                  tokens: [
                    { token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } },
                    { token: 'secret:MAC', participant: { id: 'mac', kind: 'human' } },
                  ],
                  expose: ['@default', '@ui', '@admin'],
                },
                // The trial's tailnet bind mints over plain HTTP without asking; a LAN address is outside loopback and the
                // tailnet, so the web app only mints there when the address is named (its own rule, unrelated to this fix).
                // The clients chip is a plugin module file (`plugins/server-clients/ui/`), served from the bundle's
                // embedded UI map: the page loading it here is part of the proof.
                plugins: { builtin: { 'web-auth': { config: { allowInsecureOrigins: [address.address] } } } },
              }),
              null,
              2,
            )}\n`,
          )
          yield* fs.writeFileString(
            path.join(remoteHome, 'config.json'),
            `${JSON.stringify({ server: { tokens: [{ token: 'secret:MAC', participant: { id: 'mac', kind: 'human' } }] } }, null, 2)}\n`,
          )

          const bundle = yield* servedBundle
          const serve = yield* Effect.acquireRelease(
            startServe({
              bundle: path.join(bundle, 'notre.mjs'),
              home: serveHome,
              cwd: outside,
              host: address.address,
              env: { NOTRECODE_SECRET_OWNER: ownerToken, NOTRECODE_SECRET_MAC: macToken },
            }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )
          assert.match(serve.url, new RegExp(`^http://${address.address.replaceAll('.', '\\.')}:\\d+$`, 'u'), 'the server bound the LAN address')

          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const page = yield* open(browser)
          const pageErrors: Array<string> = []
          page.on('pageerror', error => pageErrors.push(error.message))
          page.on('console', message => {
            if (message.type() === 'error') pageErrors.push(message.text())
          })

          yield* Effect.promise(() => page.goto(serve.url))
          const origin = yield* Effect.promise(() => page.evaluate(() => ({ secure: globalThis.isSecureContext, subtle: typeof globalThis.crypto?.subtle })))
          assert.isFalse(origin.secure, 'a LAN origin is not a secure context: the proof is about that case')
          assert.strictEqual(origin.subtle, 'undefined', 'this browser exposes no crypto.subtle there')

          yield* waitForPage(page, '#login', 'the sign-in screen', pageErrors)
          const link = yield* mintLink({ url: serve.url, token: ownerToken })
          // A fresh document, as a link printed by `notre serve` opens in a browser (a fragment change alone does not reload).
          yield* Effect.promise(() => page.goto('about:blank'))
          yield* Effect.promise(() => page.goto(link))
          yield* waitForPage(page, '#connection[data-status="connected"]', 'the connected status', pageErrors)
          assert.isFalse(page.url().includes('#login'), 'the code is out of the URL once the page signs in')

          const title = 'from an insecure origin'
          yield* runNotre({ home: remoteHome, env: { NOTRECODE_SECRET_MAC: macToken }, args: ['threads', 'new', title, '--remote-url', serve.url] })
          // `threads new` sends nothing, so the list files the thread under the folded "Empty drafts" group (83fa94940):
          // it appears live there, and opening the group draws its row.
          const row = `#threads li[data-thread]:has-text("${title}")`
          const folded = '[data-extra-group="drafts"] button[aria-expanded="false"]'
          yield* waitForPage(page, `${row}, ${folded}`, 'the thread row or its Empty drafts group', pageErrors)
          if ((yield* Effect.promise(() => page.locator(row).count())) === 0) yield* Effect.promise(() => page.locator(folded).click())
          yield* waitForPage(page, row, 'the thread row', pageErrors)
          yield* Effect.promise(() => page.close())

          assert.deepStrictEqual(pageErrors, [], 'no page errors: the contract check hashed without crypto.subtle')
        }).pipe(Effect.scoped),
      // Builds the whole web UI inside the CLI bundle, boots a real `notre serve` on the LAN address and signs in; the work
      // is cross-process and the machine may be loaded.
      180_000,
    )
  })
})
