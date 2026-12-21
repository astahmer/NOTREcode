import { assert, describe, it } from '@effect/vitest'
import { AccountView } from '@notrecode/ai-accounts/contracts'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { checkout, clearApprovalsChoice, openSession, platform, seeAttached, seeGone, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The first screen (`plans/onboarding.md`, chunk F): a fresh installation home holding one CLI login, so the first-run
 * card lists the essentials first, folds the finished and the optional steps away, teaches ⌘K in its last row, and still
 * leaves the composer inside the viewport at 1280 and 390 px. A scratch `HOME` with a `.codex` login and the ai-accounts
 * fake CLI on `PATH` is the first run a new user gets, without touching the developer's own logins.
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 720, colorScheme: 'light' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light' },
]

/**
 * The widths the card's adoption is proven at, each on its own installation: adopting on one page writes that home's
 * store only, so a later width cannot be satisfied by the account an earlier one adopted. The phone is a touch screen,
 * so its tap is a touch event (`isMobile`/`hasTouch`), not a mouse click at the same coordinates.
 */
const adoptViewports: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 720, colorScheme: 'light' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true },
]

/** Executable `codex`/`claude` on `PATH`, answering from the fake CLI fixture (never a real provider CLI). */
const fakeClis = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(directory, { recursive: true })
    const fixture = JSON.stringify({ '.codex': { loggedIn: true } })
    const fake = path.join(import.meta.dirname, 'fixtures', 'fake-cli.mjs')
    for (const kind of ['claude', 'codex']) {
      const file = path.join(directory, kind)
      yield* fs.writeFileString(file, `#!/bin/sh\nexec '${process.execPath}' '${fake}' --as ${kind} --fixture '${fixture}' "$@"\n`)
      yield* fs.chmod(file, 0o755)
    }
  })

/**
 * One pristine installation for one width: a scratch `HOME` holding one Codex login, the fake CLIs on `PATH` and the
 * dev session serving it. Every profile variable is pinned under the scratch home, because an inherited one would let
 * the page adopt the developer's own logins. `home` is the session's installation home (its store), `loginHome` is the
 * one the fake CLI answers for.
 */
const pristineInstallation = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: `notrecode-web-first-view-${name}-` })
    const loginHome = path.join(scratch, 'home')
    const shims = path.join(scratch, 'bin')
    yield* fs.makeDirectory(path.join(loginHome, '.codex'), { recursive: true })
    yield* fakeClis(shims)
    const env = {
      HOME: loginHome,
      PATH: `${shims}:${process.env.PATH ?? ''}`,
      CODEX_HOME: path.join(loginHome, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(loginHome, '.claude'),
      OPENCODE_CONFIG_DIR: path.join(loginHome, '.config', 'opencode'),
      XDG_DATA_HOME: path.join(loginHome, '.local', 'share'),
    }
    // A fresh home has no model: the scripted one would connect it and complete the card's required steps.
    const session = yield* openSession('[]', { env: { ...env, NOTRECODE_SCRIPTED_MODEL: undefined } })
    // Adopting turns the login's runtime on, which connects the model: the unanswered approvals keep the card up after it.
    yield* clearApprovalsChoice(session.home)

    return { ...session, env, loginHome }
  })

/**
 * The accounts this installation holds, read back through `notre accounts list --json` against the same home: the store
 * the card's control wrote, not the page's text about it. Decoded with the operation's own output schema.
 */
const storedAccounts = (options: { readonly home: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const cli = (yield* checkout).cliMain
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [code, stdout, stderr] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cli, 'accounts', 'list', '--json'], {
            env: { ...options.env, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0' },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        return yield* Effect.all(
          [handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString), handle.stderr.pipe(Stream.decodeText, Stream.mkString)],
          { concurrency: 'unbounded' },
        )
      }),
    )
    if (Number(code) !== 0) return yield* Effect.die(new Error(`notre accounts list exited ${Number(code)}: ${stderr}`))
    const listed: unknown = yield* Effect.try(() => JSON.parse(stdout)).pipe(Effect.orDie)
    return yield* Schema.decodeUnknownEffect(Schema.Array(AccountView))(listed)
  })

const inside = (page: Page, selector: string, height: number) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    assert.isNotNull(box, selector)
    if (box === null) return
    assert.isAtLeast(box.y, 0, `${selector} starts inside the viewport`)
    assert.isAtMost(box.y + box.height, height, `${selector} ends inside the viewport (bottom ${box.y + box.height} of ${height})`)
  })

/**
 * The `seeAttached` wait, bounded: a card that never reaches the state names its selector instead of spending the whole
 * test deadline, so a point that never turned done reads as a failed assertion rather than a timeout.
 */
const reaches = (page: Page, selector: string, timeout = 15_000) => Effect.promise(() => page.locator(selector).waitFor({ state: 'attached', timeout }))

const folded = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).evaluate(element => element.hasAttribute('hidden')))

describe('the first screen', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the essentials first on a fresh home and keeps the composer visible at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-first-view-' })
          const home = path.join(scratch, 'home')
          const shims = path.join(scratch, 'bin')
          yield* fs.makeDirectory(path.join(home, '.codex'), { recursive: true })
          yield* fakeClis(shims)
          // Every profile variable is pinned under the scratch home: an inherited one would adopt the developer's logins.
          const { paths, open, pageErrors } = yield* openSession('[]', {
            env: {
              HOME: home,
              PATH: `${shims}:${process.env.PATH ?? ''}`,
              CODEX_HOME: path.join(home, '.codex'),
              CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
              OPENCODE_CONFIG_DIR: path.join(home, '.config', 'opencode'),
              XDG_DATA_HOME: path.join(home, '.local', 'share'),
              // A fresh home has no model: the scripted one would connect it and complete the card's required steps.
              NOTRECODE_SCRIPTED_MODEL: undefined,
            },
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* Effect.promise(() => page.locator('#onboarding [data-step]').first().waitFor({ timeout: 0 }))

            // One question per screen first (Linear's onboarding), then All steps: the essentials lead, the finished steps
            // fold into one line, and the optionals wait behind theirs.
            yield* seeText(page, '#onboarding-title', 'Set up NOTREcode')
            yield* seeAttached(page, '#onboarding-question')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#onboarding-essentials [data-step]').count()), 1, 'one question on the screen')
            yield* Effect.promise(() => page.locator('#onboarding-layout').click())
            yield* seeAttached(page, '#onboarding-done-toggle')
            const essentials: ReadonlyArray<string> = yield* Effect.promise(() =>
              page.locator('#onboarding-essentials [data-step]').evaluateAll(elements => elements.map(element => element.getAttribute('data-step') ?? '')),
            )
            assert.include(essentials.join(' '), 'ai-accounts/adopt-logins')
            assert.include(essentials.join(' '), 'harness/model-source')
            // Exactly one step is open, and it is an essential one.
            assert.strictEqual(yield* Effect.promise(() => page.locator('#onboarding [data-open="true"]').count()), 1, 'one step open')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('#onboarding [data-open="true"][data-essential="true"]').count()),
              1,
              'the open step is an essential one',
            )
            yield* seeText(page, '#onboarding-done-toggle', 'done')
            assert.isTrue(yield* folded(page, '#onboarding-done'), 'finished steps fold away')
            yield* seeText(page, '#onboarding-more-toggle', 'More (optional)')
            assert.isTrue(yield* folded(page, '#onboarding-optional'), 'optional steps fold away')
            // The last row teaches the one shortcut that reaches every action, named for the platform.
            const shortcut = yield* Effect.promise(() => page.locator('#onboarding-shortcut').innerText())
            assert.match(shortcut, /^Press (⌘K|Ctrl\+K) to find any action$/u)
            yield* inside(page, '#onboarding-title', viewport.height)
            yield* inside(page, '#message-draft', viewport.height)
            const scrolling = yield* Effect.promise(() => page.evaluate(() => document.scrollingElement?.scrollHeight ?? 0))
            assert.isAtMost(scrolling, viewport.height, 'the page itself does not scroll')
            // A phone reaches every control: each drawn button is a 44 px target.
            if (viewport.width < 768) {
              const tooSmall = yield* Effect.promise(() =>
                page.evaluate(() =>
                  [...document.querySelectorAll('#onboarding button')]
                    .filter(button => button.getBoundingClientRect().height > 0)
                    .map(button => ({ id: button.id, height: button.getBoundingClientRect().height }))
                    .filter(button => button.height < 44),
                ),
              )
              assert.deepStrictEqual(tooSmall, [], 'every button on the card is a 44 px target on a phone')
            }
            yield* paths.shoot(page, `first-view-${viewport.name}-01.png`)

            // The folded lines open in place, and the composer stays on the first screen.
            yield* Effect.promise(() => page.locator('#onboarding-done-toggle').click())
            assert.isFalse(yield* folded(page, '#onboarding-done'), 'the finished steps open')
            yield* seeText(page, '#onboarding-done', 'Trust this project')
            yield* Effect.promise(() => page.locator('#onboarding-more-toggle').click())
            assert.isFalse(yield* folded(page, '#onboarding-optional'), 'the optional steps open')
            yield* inside(page, '#message-draft', viewport.height)
            // ⌘K in the composer opens the command list (QA 2026-11-28 item 7); `/` is the card's slash menu, DSH's skills.
            yield* Effect.promise(async () => {
              await page.locator('#message-draft').fill('')
              await page.locator('#message-draft').press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
              await page.locator('#palette-input').waitFor({ timeout: 5_000 })
              // A phone's palette is a bottom sheet: its rows are the choices, and the field waits for a tap instead of opening the keyboard.
              const focused = await page.evaluate(() => document.activeElement?.id ?? '')
              if (viewport.width < 768) assert.notStrictEqual(focused, 'palette-input', 'the sheet leaves the keyboard closed')
              else assert.strictEqual(focused, 'palette-input', 'the list starts in its field')
              await page.keyboard.press('Escape')
              await page.locator('#palette-input').waitFor({ state: 'detached', timeout: 5_000 })
              await page.locator('#message-draft').fill('and/or')
              assert.strictEqual(await page.locator('#palette-input').count(), 0, 'a slash types')
              await page.locator('#message-draft').fill('')
            })
            yield* paths.shoot(page, `first-view-${viewport.name}-02.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process and Chromium, two viewports of a real page, on a loaded shared machine.
      120_000,
    )

    // Each width is its own case on its own installation: nothing an earlier one adopted can answer for this one.
    for (const viewport of adoptViewports)
      it.effect(
        `adopts the login found on this machine from inside the first-run card, at ${viewport.width} px`,
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem
              const path = yield* Path.Path
              // The captures below live in their own directory; the earlier `first-view-*.png` stay as they were.
              if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
                yield* fs.makeDirectory(path.join(import.meta.dirname, '..', 'artifacts', 'g2-onboarding-touch'), { recursive: true })
              const { home, loginHome, env, paths, open, pageErrors } = yield* pristineInstallation(viewport.name)
              const page = yield* open(viewport)
              yield* Effect.promise(() => page.locator('#onboarding [data-step]').first().waitFor({ timeout: 0 }))
              // The open step is the account one, and it draws the Accounts view inline: the login's one action is there.
              yield* seeAttached(page, '#onboarding [data-inline-accounts="ai-accounts/adopt-logins"] #onboarding-accounts')
              const adopt = page.locator('#onboarding-accounts-add-found')
              yield* seeAttached(page, '#onboarding-accounts-add-found')
              yield* seeText(page, '#onboarding-accounts-add-found', 'Add 1 account')
              // The plugin's feature lines arrive with the catalog after the first paint: the Accounts view drawn before
              // them stays the same node, so the person's focus and the view's state survive them.
              const inlineAccounts = page.locator('[data-inline-accounts="ai-accounts/adopt-logins"]')
              const drawnFirst = yield* Effect.promise(() => inlineAccounts.elementHandle())
              yield* seeAttached(page, '#onboarding [data-features="ai-accounts"]')
              assert.isTrue(
                yield* Effect.promise(() => drawnFirst.evaluate(node => node.isConnected)),
                `${viewport.name}: the feature lines do not draw the Accounts view again`,
              )
              yield* Effect.promise(() => inlineAccounts.scrollIntoViewIfNeeded())
              yield* paths.shoot(page, `g2-onboarding-touch/${viewport.name}-01-before.png`)
              // Nothing is adopted before the control is used, and this installation's store is its own.
              assert.deepStrictEqual(yield* storedAccounts({ home, env }), [], `${viewport.name}: no account before the control is used`)

              if (viewport.touch === true) {
                // What a phone taps is drawn as a 44 px target inside the 390 px screen, not a desktop control scaled down.
                const box = yield* Effect.promise(() => adopt.boundingBox())
                assert.isNotNull(box, `${viewport.name}: the adopt control is drawn`)
                if (box !== null) {
                  assert.isAtLeast(box.height, 44, `${viewport.name}: the adopt control is a 44 px touch target (${box.height})`)
                  assert.isAtLeast(box.width, 44, `${viewport.name}: the adopt control is 44 px wide (${box.width})`)
                  assert.isAtLeast(box.x, 0, `${viewport.name}: the adopt control starts inside the screen`)
                  assert.isAtMost(box.x + box.width, viewport.width, `${viewport.name}: the adopt control ends inside the screen`)
                }
              }

              // Adopting writes an account through a touch event on the phone, a click on the desktop.
              yield* Effect.promise(() => (viewport.touch === true ? adopt.tap() : adopt.click()))
              const adopted = yield* storedAccounts({ home, env })
              assert.strictEqual(adopted.length, 1, `${viewport.name}: exactly one account after adoption`)
              assert.strictEqual(adopted[0]?.account.kind, 'codex', `${viewport.name}: the adopted account is the Codex login`)
              assert.strictEqual(adopted[0]?.account.id, 'codex-default', `${viewport.name}: the adopted account is codex-default`)
              assert.strictEqual(
                adopted[0]?.account.profileDir,
                path.join(loginHome, '.codex'),
                `${viewport.name}: an adopted login keeps the CLI's own profile`,
              )
              // The card re-reads onboarding.status: one question per screen moves on to the next, and All steps lists
              // the adopted one as done.
              yield* seeGone(page, '#onboarding-essentials[data-layout="steps"] [data-step="ai-accounts/adopt-logins"]')
              if ((yield* Effect.promise(() => page.locator('#onboarding-layout').count())) > 0)
                yield* Effect.promise(() => page.locator('#onboarding-layout', { hasText: 'All steps' }).click())
              yield* reaches(page, '#onboarding [data-step="ai-accounts/adopt-logins"][data-status="done"]')
              yield* Effect.promise(() => page.locator('#onboarding-done-toggle').click())
              yield* reaches(page, '#onboarding-done [data-step="ai-accounts/adopt-logins"][data-status="done"]')
              yield* paths.shoot(page, `g2-onboarding-touch/${viewport.name}-02-adopted.png`)

              // A reload finds the account adopted and offers no fresh Adopt action: the card reads the store, it does not
              // remember a click.
              yield* Effect.promise(() => page.reload())
              yield* Effect.promise(() => page.locator('#onboarding [data-step]').first().waitFor({ timeout: 0 }))
              assert.strictEqual(
                yield* Effect.promise(() => page.locator('#onboarding-accounts-add-found').count()),
                0,
                `${viewport.name}: a reload offers no fresh Adopt action`,
              )
              assert.strictEqual((yield* storedAccounts({ home, env })).length, 1, `${viewport.name}: a reload adopts nothing new`)
              yield* paths.shoot(page, `g2-onboarding-touch/${viewport.name}-03-reloaded.png`)
              yield* Effect.promise(() => page.close())
              assert.deepStrictEqual(pageErrors, [], 'no page errors')
            }),
          ),
        // Justified: one dev process and Chromium on a scratch home, one account adoption through the real CLI fixture
        // and a reload: two boots of the app on a loaded shared machine (116 s at load 15 on 12 cores).
        180_000,
      )
  })
})
