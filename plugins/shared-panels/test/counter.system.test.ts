import { assert, describe, it } from '@effect/vitest'
import { checkout } from '@notrecode/cli-testing/checkout'
import { buildIslands } from '@notrecode/web/island-build'
import {
  bothViewports,
  callerAt,
  desktop,
  launchBrowser,
  mintOwnerLink,
  phone,
  platform,
  runNotre,
  servedBundle,
  servedPairedTools,
  shootInto,
  startServe,
  type Viewport,
  waitStep,
  webmcpBrowser,
} from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * The counter of `test/counter`, the README's example, built and installed as anybody's plugin is (`notre plugins add`,
 * isolated by default), on the real `notre serve`: two copies side by side on a desktop and one on a phone keep one
 * number without a reload, another thread has a number of its own, and with `shared-panels` off the panel still draws and
 * says so. `NOTRECODE_SCREENSHOTS=1` writes `plugins/shared-panels/artifacts/counter-<viewport>-<scheme>.webp`.
 */

const Created = Schema.Struct({ id: Schema.String })
const State = Schema.Struct({
  layout: Schema.Struct({
    groups: Schema.Array(Schema.Struct({ id: Schema.String, panels: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })) })),
  }),
})
const schemes = ['light', 'dark'] as const
const off = 'Changes here are not saved: the plugin that saves them is off. Enable it with notre plugins enable shared-panels.'

/** The counters the page shows; a panel behind another one on a phone is not one of them. */
const counters = (page: Page) =>
  page
    .locator('[data-wb-body]')
    .filter({ has: page.locator('output[aria-label="Seats to book"]') })
    .filter({ visible: true })

/**
 * Waits until the server holds the page's layout with `copies` counters. A page saves its layout 400 ms after the last
 * change and keeps its own copy once the server took it (`drawn-layout.ts`); this test arranges and reloads within a
 * second, so a reload before that save would draw the older layout (ctrcpy7m).
 */
const savedWith = (page: Page, step: string, copies: number) =>
  Effect.tryPromise({
    try: () =>
      page.waitForFunction(
        wanted =>
          // Each panel of the kept copy names its kind once.
          Object.entries(localStorage).some(
            ([key, value]) => key.startsWith('notrecode.layout.drawn.') && (value.match(/"kind":"counter"/gu) ?? []).length === wanted,
          ),
        copies,
        { timeout: 45_000 },
      ),
    catch: cause => new Error(`${step}: the layout with ${String(copies)} counters is not saved`, { cause }),
  }).pipe(Effect.orDie)

/** Waits until the page shows exactly `copies` counters and each of them says `count`. */
const shows = Effect.fn('counter shows')(function* (page: Page, step: string, copies: number, count: number) {
  for (let copy = 0; copy < copies; copy++)
    yield* waitStep({
      page,
      step: `${step}: copy ${String(copy + 1)} says ${String(count)}`,
      locator: counters(page)
        .nth(copy)
        .locator('output[aria-busy="false"]')
        .filter({ hasText: new RegExp(`^${String(count)}$`, 'u') }),
    })
  assert.strictEqual(yield* Effect.promise(() => counters(page).count()), copies, `${step}: the counters on the page`)
})

const press = (page: Page, copy: number, name: 'One seat less' | 'One seat more') =>
  Effect.promise(() => counters(page).nth(copy).getByRole('button', { name, exact: true }).click())

const connected = (page: Page, step: string) =>
  waitStep({ page, step, locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

describe('web: a counter from an installed plugin, in two browsers', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'every copy follows, a reload and another thread keep their numbers, and without shared-panels it says that nothing is saved',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-counter-' })
          const home = path.join(scratch, 'home')
          const cwd = path.join(scratch, 'project')
          for (const directory of [home, cwd]) yield* fs.makeDirectory(directory)
          // Off by default; this test opens and copies panels through the page's own commands.
          yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { builtin: { webmcp: { enabled: true } } } }))

          // Built beside the folder it copies: the build finds what the view imports in this package's `node_modules`.
          const root = path.join(yield* fs.makeTempDirectoryScoped({ directory: import.meta.dirname, prefix: 'built-counter-' }), 'counter')
          yield* fs.copy(path.join(import.meta.dirname, 'counter'), root)
          yield* buildIslands({ root, islands: [{ entry: 'src/ui/panel.ts', name: 'panel' }] })
          const source = path.join(scratch, 'counter')
          yield* fs.copy(root, source)

          // An install resolves the runtime's packages beside the CLI, as it does under apps/cli/dist.
          const dist = yield* fs.makeTempDirectoryScoped({ directory: (yield* checkout).cli, prefix: 'counter-' })
          yield* fs.copy(yield* servedBundle, path.join(dist, 'bundle'))
          const bundle = path.join(dist, 'bundle', 'notre.mjs')
          const installed = yield* runNotre({ home, cwd, bundle, args: ['plugins', 'add', source] })
          assert.strictEqual(installed.code, 0, `${installed.stdout}\n${installed.stderr}`)

          const { url } = yield* Effect.acquireRelease(startServe({ bundle, home, cwd, env: {} }), ({ child }) => child.kill().pipe(Effect.ignore))
          const token = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()
          const request = callerAt({ origin: url, token })
          const call = Effect.fnUntraced(function* (operation: string, input: Schema.Json) {
            const { ok, body } = yield* request(operation, input)
            assert.isTrue(ok, `${operation}: ${JSON.stringify(body)}`)

            return body
          })
          const threadOf = (title: string) => Effect.map(call('threads.create', { title }), body => Schema.decodeUnknownSync(Created)(body).id)
          const evening = yield* threadOf('Seats for the evening')
          const matinee = yield* threadOf('Seats for the afternoon')

          const browser = yield* launchBrowser({ args: webmcpBrowser })
          const errors: Array<string> = []
          const visit = Effect.fnUntraced(function* (page: Page, thread: string) {
            yield* Effect.promise(() => page.goto(`${url}/?thread=${encodeURIComponent(thread)}`))
            yield* connected(page, 'the thread is open')
            yield* waitStep({ page, step: 'the thread is drawn', locator: page.locator('#message-draft') })
          })
          const signIn = Effect.fnUntraced(function* (viewport: Viewport) {
            const touch = viewport.touch ?? false
            const context = yield* Effect.acquireRelease(
              Effect.promise(() =>
                browser.newContext({
                  viewport: { width: viewport.width, height: viewport.height },
                  reducedMotion: 'reduce',
                  hasTouch: touch,
                  isMobile: touch,
                }),
              ),
              opened => Effect.promise(() => opened.close()),
            )
            const page = yield* Effect.promise(() => context.newPage())
            page.on('pageerror', error => errors.push(`${viewport.name}: ${error.message}`))
            page.on('console', message => {
              if (message.type() === 'error') errors.push(`${viewport.name}: ${message.text()} at ${message.location().url.split('?')[0] ?? ''}`)
            })
            const link = yield* mintOwnerLink({ url, home })
            yield* Effect.promise(() => page.goto(link))
            yield* connected(page, `${viewport.name} is signed in`)
            yield* visit(page, evening)

            return page
          })
          /** The page's own commands, as the palette runs them: the panel gets the thread that is open. */
          const commandsOf = Effect.fnUntraced(function* (page: Page, viewport: Viewport) {
            const tools = yield* servedPairedTools(page, viewport, { url, token })
            const run = Effect.fnUntraced(function* (command: string, input: Schema.Json) {
              const answer = yield* tools.call(command, input)
              assert.isFalse(answer.isError, `${command}: ${answer.content[0]?.text ?? ''}`)

              return answer.structuredContent
            })

            return { run, openCounter: run('page.panel.open', { kind: 'counter' }) }
          })

          // 1. The desktop has the thread and two copies side by side, the phone has one.
          const wide = yield* signIn(desktop)
          const small = yield* signIn(phone)
          const onWide = yield* commandsOf(wide, desktop)
          yield* onWide.openCounter
          yield* shows(wide, 'step 1, desktop', 1, 0)
          const { layout } = Schema.decodeUnknownSync(State)(yield* onWide.run('page.state', {}))
          const group = layout.groups.find(each => each.panels.some(panel => panel.kind === 'counter'))
          const panel = group?.panels.find(each => each.kind === 'counter')
          assert.isDefined(panel, 'the counter is in the layout')
          yield* onWide.run('page.layout.move', { panel: panel?.id ?? '', to: { _tag: 'Edge', group: group?.id ?? '', edge: 'right' }, copy: true })
          yield* shows(wide, 'step 1, desktop', 2, 0)
          yield* waitStep({ page: wide, step: 'step 1: the thread is beside them', locator: wide.locator('#message-draft') })
          yield* (yield* commandsOf(small, phone)).openCounter
          yield* shows(small, 'step 1, phone', 1, 0)
          for (const name of ['One seat less', 'One seat more']) {
            const box = yield* Effect.promise(() => counters(small).getByRole('button', { name, exact: true }).boundingBox())
            assert.isAtLeast(Math.min(box?.width ?? 0, box?.height ?? 0), 44, `${name} is large enough for a finger`)
          }

          // 2. A press in one copy shows in the other and on the phone, and the other way round. Nobody reloads.
          for (const count of [1, 2, 3]) {
            yield* press(wide, 0, 'One seat more')
            yield* shows(small, 'step 2, phone after the desktop', 1, count)
            yield* shows(wide, 'step 2, desktop after its first copy', 2, count)
          }
          yield* press(small, 0, 'One seat less')
          yield* shows(wide, 'step 2, desktop after the phone', 2, 2)
          yield* shows(small, 'step 2, phone after its own press', 1, 2)

          // 3. A reload shows the same number. Each scheme is one, and the picture of it.
          const shootTo = shootInto({ directory: path.resolve(import.meta.dirname, '../artifacts') })
          for (const viewport of bothViewports) {
            const page = viewport === desktop ? wide : small
            for (const colorScheme of schemes) {
              yield* Effect.promise(() => page.emulateMedia({ colorScheme }))
              yield* savedWith(page, `step 3, ${viewport.name} before a reload`, viewport === desktop ? 2 : 1)
              yield* Effect.promise(() => page.reload())
              yield* connected(page, `step 3, ${viewport.name} after a reload`)
              yield* shows(page, `step 3, ${viewport.name} after a reload`, viewport === desktop ? 2 : 1, 2)
              yield* shootTo(page, `counter-${viewport.name}-${colorScheme}.png`)
            }
          }

          // 4. The counter of another thread starts empty, and the first one keeps its number.
          yield* visit(small, matinee)
          yield* (yield* commandsOf(small, phone)).openCounter
          yield* shows(small, 'step 4, another thread', 1, 0)
          yield* press(small, 0, 'One seat more')
          yield* shows(small, 'step 4, another thread after a press', 1, 1)
          yield* shows(wide, 'step 4, the first thread', 2, 2)

          // 5. Without the plugin that saves them, the panels stay and say what to do.
          yield* call('plugins.disable', { id: 'shared-panels' })
          for (const { page, copies, count } of [
            { page: wide, copies: 2, count: 2 },
            { page: small, copies: 1, count: 1 },
          ]) {
            for (let copy = 0; copy < copies; copy++) {
              const line = counters(page).nth(copy).getByRole('status').filter({ hasText: off })
              yield* waitStep({ page, step: `step 5: copy ${String(copy + 1)} says that nothing is saved`, locator: line, timeout: 60_000 })
              yield* waitStep({
                page,
                step: 'step 5: the command reads as one',
                locator: line.locator('code', { hasText: 'notre plugins enable shared-panels' }),
              })
              yield* waitStep({ page, step: 'step 5: the command has its button', locator: line.getByRole('button', { name: 'Enable shared-panels' }) })
            }
            yield* shows(page, 'step 5, still drawn', copies, count)
          }

          // 6.
          assert.deepStrictEqual(errors, [], 'step 6: no console and no page had an error')
        }).pipe(Effect.scoped),
      // Builds a panel and the served CLI, installs the plugin and drives one server and two browsers.
      300_000,
    )
  })
})
