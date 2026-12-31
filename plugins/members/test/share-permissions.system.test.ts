import { assert, describe, it } from '@effect/vitest'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { letGuestIn, openThreads, platform, servedBundle, setupLeft, type Viewport } from '@notrecode/web-plugin/testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Multiplayer permission modes on the real app (owner round 38, D48; D39): the sharer keeps full access, as locally, and
 * the thread's "Who needs approval" setting decides when another person's turn asks. One real `notre serve` whose approval
 * mode lets everything run (`approvals.mode: full-access`), Sam at 1280 px and Lee at 390 px. Sam invites Lee from Share
 * as someone who may prompt agents; Sam's own turn writes a file unasked; Lee's turn parks on its write under the
 * default, everyone but the owner, Lee's page reads "Waiting for approval" and Sam allows it; Sam opens the setting from
 * Share, picks Nobody (which asks first) and Lee's next turn writes unasked.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/members/artifacts/{desktop-01-invite,desktop-02-asked,phone-02-listening,phone-02-waiting,desktop-03-nobody}.png`.
 */

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const tailnetHost = 'mates.tail1234.ts.net'
const browserArgs = [`--host-resolver-rules=MAP ${tailnetHost} 127.0.0.1`] as const

const reservePort: Effect.Effect<number> = Effect.scoped(
  NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Effect.map(server => (server.address._tag === 'InetAddressV4' ? server.address.port : 0))),
).pipe(Effect.orDie)

/** The page is signed in and live; a miss says what the page drew instead. */
const connected = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('#connection[data-status="connected"]')
      .waitFor({ state: 'attached', timeout: 60_000 })
      .catch(async (cause: unknown) => {
        const drew = await page
          .locator('body')
          .innerText({ timeout: 1_000 })
          .catch(() => 'unreadable')
        throw new Error(
          `waiting for a connected page: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — page drew: ${drew.slice(0, 600)}`,
        )
      }),
  )

/** `notre serve` from the run's shared bundle; stdout carries its address, stderr is kept for a refusal. */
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
          // The scratch home is removed under the still-shutting-down process: its compile cache would race that removal.
          NOTRECODE_COMPILE_CACHE: 'off',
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

/** One call on the server's HTTP channel as the owner's token: the fixture is prepared without a browser. */
const callOk = (options: { readonly url: string; readonly token: string; readonly operation: string; readonly body: typeof Schema.Json.Type }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.url}/invoke/${options.operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(options.body),
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`${options.operation} answered ${response.status}: ${body}`))

    return body
  })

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

/** A turn from this page's composer, then the run state the header settles on. */
const send = (page: Page, text: string) =>
  Effect.promise(async () => {
    await page.fill('#message-draft', text)
    await page.locator('#send').click()
  })

const settled = (page: Page, state: string) =>
  Effect.promise(() => page.locator(`#run-state[data-state="${state}"]`).first().waitFor({ state: 'attached', timeout: 60_000 }))

describe('web: who must approve in a shared thread', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the sharer writes unasked; another person’s turn asks by default and Sam allows it; after Nobody it writes unasked',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-share-permissions-' })
          const serveHome = path.join(scratch, 'serve-home')
          const outside = path.join(scratch, 'outside')
          const scriptFile = path.join(scratch, 'turns.json')
          for (const directory of [serveHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          // Three turns, each one write then a reply: Sam's, Lee's under the default, Lee's under Nobody.
          const write = (file: string) => [{ toolCalls: [{ name: 'fs_write', params: { path: file, content: `${file}\n` } }] }, { text: ['Written.'] }]
          yield* fs.writeFileString(scriptFile, JSON.stringify([...write('sam.txt'), ...write('lee-1.txt'), ...write('lee-2.txt')]))
          const ownerToken = `owner-${WallClock.randomId()}`
          const port = yield* reservePort
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                // Only the owner signs in until a guest joins by an invitation: the people plugins load anyway (multiplayer M34).
                sharing: true,
                // Locally nothing asks: what asks below is the shared thread's policy, nothing else.
                approvals: { mode: 'full-access' },
                server: {
                  host: '127.0.0.1',
                  port,
                  tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }],
                  expose: ['@default', '@ui', '@admin'],
                },
                plugins: {
                  builtin: {
                    'web-auth': { config: { publicUrl: `http://${tailnetHost}:${String(port)}` } },
                    'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default' }] } },
                  },
                },
              }),
              null,
              2,
            )}\n`,
          )
          const serve = yield* Effect.acquireRelease(
            startServe({
              bundle: path.join(yield* servedBundle, 'notre.mjs'),
              home: serveHome,
              outside,
              env: { NOTRECODE_SECRET_OWNER: ownerToken, NOTRECODE_SCRIPTED_MODEL: scriptFile },
            }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )
          const owner = (operation: string, body: typeof Schema.Json.Type) => callOk({ url: serve.url, token: ownerToken, operation, body })
          yield* owner('participants.set', { name: 'Sam' })
          const title = 'Retries'
          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title })).id
          yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Retries, capped at three.' }] })

          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch({ args: [...browserArgs] })),
            (instance: Browser) => Effect.promise(() => instance.close()),
          )
          const pageErrors: Array<string> = []
          const open = (viewport: Viewport, label: string) =>
            Effect.gen(function* () {
              const context: BrowserContext = yield* Effect.acquireRelease(
                Effect.promise(() =>
                  browser.newContext({
                    viewport: { width: viewport.width, height: viewport.height },
                    reducedMotion: 'reduce',
                    hasTouch: viewport.touch ?? false,
                    isMobile: viewport.touch ?? false,
                  }),
                ),
                (instance: BrowserContext) => Effect.promise(() => instance.close()),
              )
              const page = yield* Effect.promise(() => context.newPage())

              page.on('pageerror', error => pageErrors.push(`${label}: ${error.message}`))
              page.setDefaultTimeout(60_000)
              return page
            })
          const shoot = (page: Page, name: string) =>
            Effect.gen(function* () {
              if (!screenshots) return
              const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), animations: 'disabled' }))
            })
          const written = (file: string) => fs.exists(path.join(outside, file))

          const sam = yield* open(desktop, 'sam desktop')
          const samLink = Schema.decodeUnknownSync(MintedLink)(yield* owner('web.signIn', {})).link
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)

          // Sam's own turn: the sharer keeps full access, so the write runs with no card.
          yield* send(sam, 'Write sam.txt')
          yield* settled(sam, 'completed')
          assert.isTrue(yield* written('sam.txt'), 'the sharer’s turn wrote unasked')
          assert.strictEqual(yield* Effect.promise(() => sam.locator('#approve').count()), 0, 'no approval card for the sharer’s turn')

          // Share: invite Lee by name as a member who may send but not approve.
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="invite-name"]').fill('Lee'))
          yield* Effect.promise(() => sam.locator('[data-select-field="share-invite-role"]').click())
          yield* Effect.promise(() => sam.locator('[data-select-option="share-invite-role"][data-value="member"]').click())
          yield* Effect.promise(() => sam.locator('[data-share="invite"]').click())
          const minted = sam.locator('[data-share="minted"] input')
          yield* Effect.promise(() => minted.waitFor({ state: 'visible', timeout: 30_000 }))
          const link = yield* Effect.promise(() => minted.inputValue())
          assert.include(
            yield* Effect.promise(() => sam.locator('[data-share="policy"]').innerText()),
            'Everyone but the owner',
            'approval for everyone but the owner is the default (D39)',
          )
          yield* shoot(sam, 'desktop-01-invite.png')
          yield* Effect.promise(() => sam.locator('[data-share="close"]').click())

          // Lee's turn under the default: she is not the owner, so the write asks, and Sam decides.
          const lee = yield* open(phone, 'lee phone')
          yield* Effect.promise(() => lee.goto(link))
          // The named link binds to Lee's browser, which waits for Sam to compare the two words and let it in.
          yield* letGuestIn(lee, code => owner('invites.approve', { code }))
          yield* connected(lee)
          yield* Effect.promise(() => lee.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          yield* send(lee, 'Write lee-1.txt')
          yield* Effect.promise(() => lee.locator('#approval-waiting').waitFor({ state: 'visible', timeout: 60_000 }))
          yield* Effect.promise(() => sam.locator('#approve').waitFor({ state: 'visible', timeout: 60_000 }))
          assert.strictEqual(yield* Effect.promise(() => sam.locator('#approval-title').innerText()), 'Write lee-1.txt')
          // Owner round 44: the why in plain words, naming Lee, never an operation id.
          const reason = yield* Effect.promise(() => sam.locator('#approval-reason').innerText())
          assert.include(reason, 'Lee started this turn')
          assert.notInclude(reason, 'fs.write')
          // One home per fact: the waiting row above the card keeps its state and leaves the title to the card.
          const waitingRow = sam.locator('[data-part="tool"][data-status="approval"]').last()
          assert.notInclude(yield* Effect.promise(() => waitingRow.innerText()), 'lee-1.txt')
          assert.isFalse(yield* written('lee-1.txt'), 'nothing is written before Sam answers')
          yield* shoot(sam, 'desktop-02-asked.png')
          // The same card on Sam's phone: the why in plain words, its three answers 44 px tall.
          if (screenshots) {
            yield* Effect.promise(() => sam.setViewportSize({ width: phone.width, height: phone.height }))
            yield* Effect.promise(() => sam.locator('#approve').waitFor({ state: 'visible', timeout: 30_000 }))
            yield* shoot(sam, 'phone-02-asked.png')
            yield* Effect.promise(() => sam.setViewportSize({ width: desktop.width, height: desktop.height }))
            yield* Effect.promise(() => sam.locator('#approve').waitFor({ state: 'visible', timeout: 30_000 }))
          }
          yield* shoot(lee, 'phone-02-waiting.png')
          yield* Effect.promise(() => sam.locator('#approve').click())
          yield* settled(lee, 'completed')
          assert.isTrue(yield* written('lee-1.txt'), 'Sam’s answer let the write run')

          // Nobody, picked in Share's foot and confirmed: Lee's next turn runs as Sam's would.
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          const approvals = sam.locator('[data-select-field="share-approvals"]')
          yield* Effect.promise(() => approvals.click())
          yield* Effect.promise(() => sam.locator('[data-select-option="share-approvals"][data-value="nobody"]').click())
          yield* Effect.promise(() => sam.locator('#page-dialog-confirm').click())
          yield* Effect.promise(() => approvals.filter({ hasText: 'Nobody' }).waitFor({ state: 'visible', timeout: 30_000 }))
          yield* shoot(sam, 'desktop-03-nobody.png')
          yield* send(lee, 'Write lee-2.txt')
          // The third "Written." is this turn's reply: Sam's and Lee's first turn wrote the other two.
          yield* Effect.promise(() =>
            lee.waitForFunction(() => (document.querySelector('#messages')?.textContent ?? '').split('Written.').length - 1 >= 3, undefined, {
              timeout: 60_000,
            }),
          )
          assert.isTrue(yield* written('lee-2.txt'), 'under Nobody Lee’s turn wrote unasked')
          assert.strictEqual(yield* Effect.promise(() => sam.locator('#approve').count()), 0, 'and nobody was asked')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on either page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve`, two Chromium contexts and three scripted turns.
      240_000,
    )
  })
})
