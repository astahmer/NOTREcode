import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { ChildProcess } from 'effect/process'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { IntegrationEntry, isSettled } from '@notrecode/integration-queue/contracts'
import { fill, openSession, platform, pressKey, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * The Landing queue panel on the real dev app, at 1280 and 390 px: the queue was a set of generated commands with no
 * surface, so this proves the panel a person opens from the palette, over a real installation and a real jj project.
 *
 * The entries are made the way a person makes one, through the app's own door: a thread, its workspace branched from the
 * project, one change snapshotted, then `integrations.enqueue`. Three threads: two land (no declared checks gate them),
 * and the third adds the same file as the first with other content, so its rebase conflicts and it parks under "Needs
 * attention" — every row a browser reads is the record of a landing that really happened. The gated, batched and
 * bisected states are `plugins/integration-queue/test/ui.effect.test.ts`'s scenes and `batch.system.test.ts`'s batch.
 *
 * ⌘K opens the panel: a plugin-contributed kind is opened through the generic panel opener, and its island code is
 * fetched only then (nothing of it is in the page's entry chunk).
 *
 * Screenshots under `apps/web/artifacts/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** jj needs an identity in a scratch repository, for the test's own commands and for the runtime's workspace commands. */
const jjIdentity = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

/** The app's own door, as the page's connection calls it: the fixtures are written through operations, never input. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

type DoorCall = (operation: string, input: Schema.Json) => ReturnType<typeof invokeOperation>

const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)

const Created = Schema.Struct({ id: Schema.String })
const Workspace = Schema.Struct({ path: Schema.String })
const Enqueued = Schema.Struct({ id: Schema.String, target: Schema.String })

/** `jj` in the scratch repository: the base the thread's workspace branches from. */
const initRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-queue-' })
  // A thread workspace defaults to the sibling `<root>-threads`, which the scoped temporary directory does not cover.
  yield* Effect.addFinalizer(() => fs.remove(`${root}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  const jj = (args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const child = yield* ChildProcess.make('jj', ['--no-pager', '--color', 'never', ...args], { cwd: root, env: jjIdentity, extendEnv: true })
      const code = yield* child.exitCode
      if (Number(code) !== 0) return yield* Effect.die(new Error(`jj ${args.join(' ')} exited ${Number(code)}`))
    }).pipe(Effect.scoped)
  yield* jj(['git', 'init'])
  yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
  yield* jj(['describe', '-m', 'base'])
  yield* jj(['bookmark', 'create', 'main', '-r', '@'])
  yield* jj(['new'])

  return root
})

/** A thread with a workspace on `project`, one file written and snapshotted: what `integrations.enqueue` lands. */
const changedThread = (call: DoorCall, options: { readonly project: string; readonly title: string; readonly file: string; readonly text: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const thread = (yield* decode(Created, yield* call('threads.create', { title: options.title }))).id
    const workspace = yield* decode(Workspace, yield* call('workspaces.create', { thread, project: options.project }))
    yield* fs.writeFileString(path.join(workspace.path, options.file), options.text)
    yield* call('workspaces.snapshot', { thread, message: `adds ${options.file}` })

    return thread
  })

const Entries = Schema.Array(IntegrationEntry)

/** One line per entry, as the queue itself records it: what a red case prints instead of a selector that never showed. */
const standing = (entries: typeof Entries.Type) =>
  entries
    .map(
      entry =>
        `${entry.description ?? entry.thread}: ${entry.status}, attempt ${entry.attempts}, ${JSON.stringify(entry.phases ?? {})}, ${entry.note ?? 'no note'}`,
    )
    .join('\n')

/** The queue's own list once every entry is settled; a landing that never ends fails with where each entry stood. */
const settledEntries = (call: DoorCall) =>
  Effect.gen(function* () {
    let last: typeof Entries.Type = []
    const read = Effect.gen(function* () {
      last = yield* decode(Entries, yield* call('integrations.list', {}))

      return last.length > 0 && last.every(entry => isSettled(entry.status))
    })
    yield* read.pipe(
      Effect.repeat({ until: done => done, schedule: Schedule.spaced('250 millis') }),
      Effect.timeoutOrElse({
        duration: '60 seconds',
        orElse: () => Effect.die(new Error(`the queue did not settle its entries within 60 s:\n${standing(last)}`)),
      }),
    )

    return last
  })

/** The palette, open and holding one row: a cold dev server answers the shortcut only once its shell is up. */
const paletteWith = (page: Page, row: { readonly query: string; readonly value: string }) =>
  Effect.gen(function* () {
    const selector = `#palette-list [data-value="${row.value}"]`
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // ⌘K closes a sheet that is already open, so it is only pressed when the input is gone.
      if (!(yield* attachedWithin(page, '#palette-input', 20_000))) {
        yield* pressKey(page, `${modKey}+k`)
        continue
      }
      yield* fill(page, '#palette-input', row.query)
      if (yield* attachedWithin(page, selector, 20_000)) return selector
    }
    yield* seeVisible(page, selector, 60_000)

    return selector
  })

/** Waits for an element to be drawn, bounded: a step that never arrives names its selector. */
const attachedWithin = (page: Page, selector: string, timeout: number) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'attached', timeout })
      .then(
        () => true,
        () => false,
      ),
  )

/** The panel, from the palette: a plugin-contributed kind is opened through the generic panel opener. */
const openQueue = (page: Page) =>
  Effect.gen(function* () {
    const selector = yield* paletteWith(page, { query: 'Open Landing queue', value: 'action:panel.open:integration-queue' })
    yield* Effect.promise(() => page.locator(selector).first().click())
    // The panel opens on All, every source in one list; the workspace queue and its controls are under Threads.
    const threads = '[data-landing-panel] [data-landing-section="threads"]'
    yield* seeVisible(page, threads, 60_000)
    yield* Effect.promise(() => page.locator(threads).first().click())
    yield* seeVisible(page, '#queue-panel', 60_000)
  })

/** A phone lifts every control to the 44 px touch target (`button-classes.ts`, `press.phone`). */
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isNotNull(box, `${selector} is drawn before it is measured`)
    assert.isAtLeast(box.height, 44, `${selector} keeps a 44 px target on a phone (height ${box.height})`)
    assert.isAtLeast(box.width, 44, `${selector} keeps a 44 px target on a phone (width ${box.width})`)
  })

describe('Landing queue panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'real enqueues land or park, the panel reads them as Needs attention and a folded Done, opened from the palette at desktop and phone width',
      () =>
        Effect.gen(function* () {
          const repo = yield* initRepo
          const { paths, open, pageErrors } = yield* openSession('[]', {
            devArgs: ['--project', repo],
            // The queue is off by default: landing thread workspaces through it is a workflow choice.
            env: { NOTRECODE_WEB_ENABLE: 'integration-queue', ...jjIdentity },
          })

          const entries = yield* Effect.gen(function* () {
            const first = yield* open(viewports[0]!)
            const call = yield* door(first)
            // Every change is written before the first is queued: a workspace made after a landing branches from it, so the
            // third change would edit the landed file instead of conflicting with it.
            const darkThread = yield* changedThread(call, { project: repo, title: 'Add a dark mode toggle', file: 'theme.txt', text: 'dark\n' })
            const loginThread = yield* changedThread(call, { project: repo, title: 'Fix the login redirect', file: 'login.txt', text: 'redirect\n' })
            const renameThread = yield* changedThread(call, { project: repo, title: 'Rename the theme setting', file: 'theme.txt', text: 'light\n' })
            const enqueue = (thread: string) => Effect.flatMap(call('integrations.enqueue', { thread }), body => decode(Enqueued, body))
            const dark = yield* enqueue(darkThread)
            const login = yield* enqueue(loginThread)
            const rename = yield* enqueue(renameThread)
            const settled = yield* settledEntries(call)
            assert.deepStrictEqual(
              [dark, login, rename].map(entry => settled.find(each => each.id === entry.id)?.status),
              ['landed', 'landed', 'conflicted'],
              standing(settled),
            )
            yield* Effect.promise(() => first.close())

            return { dark, login, rename }
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openQueue(page)
            // The conflicted entry parks under Needs attention, named by its thread's title, with why.
            const parked = `[data-queue-section="attention"] [data-queue-entry="${entries.rename.id}"][data-queue-state="conflicted"]`
            yield* seeVisible(page, parked, 20_000)
            assert.include(yield* Effect.promise(() => page.locator(parked).innerText()), 'Rename the theme setting')
            // A parked entry can be queued again from its row (owner-approved 2026-12-05).
            yield* seeVisible(page, `${parked} [data-queue-action="retry"]`, 60_000)
            // The two landings are history: folded behind "Done · 2" until asked, by keyboard.
            yield* seeVisible(page, '[data-queue-done-toggle]', 60_000)
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-queue-done-toggle]').innerText()), 'Done · 2')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`[data-queue-entry="${entries.dark.id}"]`).count()), 0, 'Done starts folded')
            yield* Effect.promise(async () => {
              await page.locator('[data-queue-done-toggle]').focus()
              await page.keyboard.press('Enter')
            })
            for (const entry of [entries.dark, entries.login]) {
              const row = `[data-queue-section="done"] [data-queue-entry="${entry.id}"][data-queue-state="landed"]`
              yield* seeVisible(page, row, 60_000)
              assert.strictEqual(yield* Effect.promise(() => page.locator(`${row} [data-queue-status]`).innerText()), 'landed')
              // A settled entry is a record: it offers no Cancel, which only a queued or running entry has.
              assert.strictEqual(yield* Effect.promise(() => page.locator(`${row} [data-queue-action="cancel"]`).count()), 0)
            }
            yield* paths.shoot(page, `${viewport.name}-queue-01-landed.png`)
            if (viewport.touch === true) {
              yield* seeTouchTarget(page, '[data-queue-refresh]')
              yield* seeTouchTarget(page, '[data-queue-done-toggle]')
              yield* seeTouchTarget(page, '[data-queue-action="retry"]')
            }

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime), a scratch jj repository and Chromium, then lands two entries: the first
      // palette open waits for Vite to transform the island chunk, which a cold cache makes slow.
      300_000,
    )
  })
})
