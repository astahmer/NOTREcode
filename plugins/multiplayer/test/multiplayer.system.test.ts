import { assert, describe, it } from '@effect/vitest'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { openSettings, openThreads, platform, servedBundle, settingsTab, type Viewport } from '@notrecode/web-plugin/testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Settings › Multiplayer on the real app (plans/work/multiplayer.md §9, D75–D79): the owner invites Bea into a thread,
 * Bea opens the link on a 390 px phone, the owner lets her browser in (D66) and she joins as a commenter. The owner at 1280 px reads the thread header's reach
 * chip (pressing it opens Share), then finds the invitation and Bea as a guest under Active exposure, presses Revoke all
 * and confirms; the list empties and Bea's page gives way to the sign-in screen.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/multiplayer/artifacts/{desktop-00-chip,desktop-01-exposure,phone-01-exposure,desktop-02-revoked,phone-02-signed-out}.png`.
 */

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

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

/** The invitation link must name the address `notre serve` answers on, and `invites.create` refuses a loopback origin. */
const tailnetHost = 'mates.tail1234.ts.net'
const browserArgs = [`--host-resolver-rules=MAP ${tailnetHost} 127.0.0.1`] as const

const reservePort: Effect.Effect<number> = Effect.scoped(
  NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Effect.map(server => (server.address._tag === 'InetAddressV4' ? server.address.port : 0))),
).pipe(Effect.orDie)

/** `notre serve` from the run's shared bundle (`served-app.ts`); stdout carries its address, stderr is kept for a refusal. */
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
const Pending = Schema.fromJsonString(Schema.Struct({ pending: Schema.Array(Schema.Struct({ matchCode: Schema.String })) }))
const Exposure = Schema.fromJsonString(Schema.Struct({ rows: Schema.Array(Schema.Struct({ kind: Schema.String, id: Schema.String })) }))

describe('web: Settings › Multiplayer', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the owner sees an invitation and its guest under Active exposure, revokes all, and the guest is signed out',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-multiplayer-system-' })
          const serveHome = path.join(scratch, 'serve-home')
          const outside = path.join(scratch, 'outside')
          for (const directory of [serveHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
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
                  builtin: {
                    // Off by default (D75): the team turns it on.
                    multiplayer: { enabled: true },
                    'web-auth': { config: { publicUrl: `http://${tailnetHost}:${String(port)}` } },
                  },
                },
              },
              null,
              2,
            )}\n`,
          )
          const serve = yield* Effect.acquireRelease(
            startServe({ bundle: path.join(yield* servedBundle, 'notre.mjs'), home: serveHome, outside, env: { NOTRECODE_SECRET_OWNER: ownerToken } }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )
          const owner = (operation: string, body: typeof Schema.Json.Type) => callOk({ url: serve.url, token: ownerToken, operation, body })

          yield* owner('participants.set', { name: 'Sam' })
          // Settings as the dialog over the page, which `openSettings` drives (a tab is the default).
          yield* owner('config.set', { key: 'web.settingsOpensIn', value: 'overlay' })
          const title = 'Release notes'
          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title })).id
          yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Draft the 1.4 release notes.' }] })
          const invitation = Schema.decodeUnknownSync(MintedLink)(yield* owner('invites.create', { thread, target: 'person', name: 'Bea', role: 'commenter' }))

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

          // Bea joins on her phone: the invitation becomes a guest.
          const bea = yield* open(phone, 'bea phone')
          yield* Effect.promise(() => bea.goto(invitation.link))
          // A named person's link waits for the sharer (D66): the owner lets in the one browser waiting on it.
          const waiting = yield* Effect.promise(() => bea.locator('text=Waiting for Sam to let you in').waitFor({ timeout: 30_000 })).pipe(
            Effect.andThen(owner('invites.pending', { thread })),
            Effect.map(body => Schema.decodeUnknownSync(Pending)(body).pending),
          )
          assert.strictEqual(waiting.length, 1, 'one browser waits on Bea’s link')
          yield* owner('invites.approve', { code: waiting[0]!.matchCode })
          yield* connected(bea)
          yield* Effect.promise(() => bea.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          // The guest's own header never draws the reach chip: multiplayer is not on her audience.
          assert.strictEqual(yield* Effect.promise(() => bea.locator('[data-multiplayer-reach]:not([hidden])').count()), 0, 'a guest sees no reach chip')

          // The inventory over HTTP as the owner: the invitation and Bea.
          const listed = Schema.decodeUnknownSync(Exposure)(yield* owner('multiplayer.exposure', {}))
          assert.deepStrictEqual(listed.rows.map(row => row.kind).sort(), ['guest', 'invitation'])

          // The owner at 1280 px: the header chip says who reaches the thread, and pressing it opens Share.
          const sam = yield* open(desktop, 'sam desktop')
          const samLink = Schema.decodeUnknownSync(MintedLink)(yield* owner('web.signIn', {})).link
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThreads(sam, desktop)
          yield* Effect.promise(async () => {
            const row = sam.locator('#threads li[data-thread]', { hasText: title })
            await row.waitFor({ state: 'attached', timeout: 30_000 })
            await row.locator('button').first().click()
            await sam.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 })
          })
          const chip = sam.locator(`[data-thread-panel="${thread}"] button[data-multiplayer-reach]`).first()
          yield* Effect.promise(() => chip.waitFor({ state: 'visible', timeout: 30_000 }))
          // Bea reaches it as a guest; the tailnet address the owner set is not the internet (only a running public URL is).
          assert.strictEqual(yield* Effect.promise(() => chip.getAttribute('data-multiplayer-reach')), 'shared')
          assert.strictEqual(yield* Effect.promise(() => chip.innerText()), '1 guest')
          assert.include(yield* Effect.promise(() => chip.getAttribute('data-tip')), `Links open on http://${tailnetHost}:${String(port)}`)
          yield* shoot(sam, 'desktop-00-chip.png')
          // On a phone the thread list comes first, and the header keeps one line: its plugin chips fold into the thread's
          // ⋯ (apps/web/src/web/shell/shell-layout.ts), where the same chip opens Share. Like every header chip on a phone it
          // draws its icon, its words kept for a screen reader.
          yield* Effect.promise(() => sam.setViewportSize({ width: phone.width, height: phone.height }))
          yield* Effect.promise(async () => {
            // The open thread may stay on screen as the window narrows; otherwise the list comes first and opens it.
            await sam.locator('[data-wb-root][data-phone]').waitFor({ timeout: 30_000 })
            const row = sam.locator('#threads li[data-thread]:visible', { hasText: title })
            const actions = sam.locator(`[data-thread-panel="${thread}"] button[aria-label="Thread actions"]:visible`).first()
            await row.or(actions).first().waitFor({ state: 'visible', timeout: 30_000 })
            if (!(await actions.isVisible())) await row.locator('button').first().click()
            await actions.click()
          })
          const phoneChip = sam.locator('button[data-multiplayer-reach]:visible').first()
          yield* Effect.promise(() => phoneChip.waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => phoneChip.getAttribute('aria-label')), 'Who can reach this thread: 1 guest. Open Share')
          const chipBox = yield* Effect.promise(() => phoneChip.boundingBox())
          assert.isAtMost((chipBox?.x ?? Number.POSITIVE_INFINITY) + (chipBox?.width ?? 0), phone.width, 'the chip fits a 390 px phone')
          yield* shoot(sam, 'phone-00-chip.png')
          yield* Effect.promise(() => sam.keyboard.press('Escape'))
          yield* Effect.promise(() => sam.setViewportSize({ width: desktop.width, height: desktop.height }))
          yield* Effect.promise(() => chip.waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => chip.click())
          yield* Effect.promise(() => sam.locator('[data-share="sheet"]').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => sam.keyboard.press('Escape'))
          yield* Effect.promise(() => sam.locator('[data-share="sheet"]').waitFor({ state: 'detached', timeout: 30_000 }))

          // Settings › Multiplayer: Active exposure lists the invitation and Bea.
          yield* openSettings(sam, desktop)
          yield* settingsTab(sam, 'Multiplayer')
          const section = sam.locator('[data-multiplayer-settings="ready"]')
          yield* Effect.promise(() => section.locator('[data-exposure-row="invitation"]').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => section.locator('[data-exposure-row="guest"]').waitFor({ state: 'visible', timeout: 30_000 }))
          assert.match(yield* Effect.promise(() => section.locator('[data-exposure-row="invitation"]').innerText()), /Release notes[\s\S]*Bea[\s\S]*commenter/u)
          assert.match(yield* Effect.promise(() => section.locator('[data-exposure-row="guest"]').innerText()), /Bea/u)
          const rowBox = yield* Effect.promise(() => section.locator('[data-exposure-row="invitation"]').boundingBox())
          assert.isAtLeast(rowBox?.height ?? 0, 44, 'an exposure row is a 44 px target')
          // A default option reads as itself, not as a blank box.
          assert.strictEqual(
            yield* Effect.promise(() => section.locator('[data-select-field="multiplayer-option-invites.ttlSeconds"]').innerText()),
            'Default (24 hours)',
          )
          yield* Effect.promise(() => section.locator('#multiplayer-exposure-title').scrollIntoViewIfNeeded())
          yield* shoot(sam, 'desktop-01-exposure.png')
          // A phone: the rows stack as cards that fit the width, Revoke still a 44 px target.
          // Settings is opened afresh at the phone's width, as a phone opens it (the section list, then one section).
          const reopenAt = (viewport: Viewport) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => sam.keyboard.press('Escape'))
              yield* Effect.promise(() => sam.getByRole('dialog').waitFor({ state: 'detached', timeout: 30_000 }))
              yield* Effect.promise(() => sam.setViewportSize({ width: viewport.width, height: viewport.height }))
              yield* openSettings(sam, viewport)
              yield* settingsTab(sam, 'Multiplayer')
            })
          yield* reopenAt(phone)
          const card = section.locator('[data-exposure-row="guest"]')
          yield* Effect.promise(() => card.waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => card.scrollIntoViewIfNeeded())
          const cardBox = yield* Effect.promise(() => card.boundingBox())
          assert.isAtMost(cardBox?.width ?? Number.POSITIVE_INFINITY, phone.width, 'a card fits a 390 px phone')
          const revoke = yield* Effect.promise(() => card.locator('[data-exposure-revoke]').boundingBox())
          // Stacked: Revoke sits under the fields, at the card's left, not at the end of one line.
          assert.isAbove(revoke?.y ?? 0, (cardBox?.y ?? 0) + 100, 'on a phone the row stacks its fields into a card')
          assert.isAtLeast(revoke?.height ?? 0, 44, 'Revoke is a 44 px target on a phone')
          yield* shoot(sam, 'phone-01-exposure.png')
          yield* reopenAt(desktop)
          yield* Effect.promise(() => section.locator('[data-exposure-row="guest"]').waitFor({ state: 'visible', timeout: 30_000 }))

          // Revoke all, asked first.
          yield* Effect.promise(() => section.locator('[data-multiplayer-revoke-all]').click())
          yield* Effect.promise(() => sam.locator('#page-dialog-confirm').click())
          yield* Effect.promise(() => section.locator('[data-exposure-empty]').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => section.locator('[data-multiplayer-notice]').waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(Schema.decodeUnknownSync(Exposure)(yield* owner('multiplayer.exposure', {})).rows.length, 0, 'nothing is left exposed')
          yield* Effect.promise(() => section.locator('#multiplayer-exposure-title').scrollIntoViewIfNeeded())
          yield* shoot(sam, 'desktop-02-revoked.png')

          // Bea's session is over: her page gives way to the sign-in screen.
          yield* Effect.promise(() => bea.locator('#login').waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => bea.locator(`[data-thread-panel="${thread}"]`).count()), 0, 'the thread is gone from her page')
          yield* shoot(bea, 'phone-02-signed-out.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and two Chromium contexts.
      240_000,
    )
  })
})
