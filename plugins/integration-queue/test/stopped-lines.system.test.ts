import { assert, describe, it } from '@effect/vitest'
import { jj } from '@notrecode/kernel-test/child'
import { fill, openSession, paletteRow, platform, pressKey, seeVisible, shootInto, type Viewport } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * A landing line that stopped without reaching main, on the real dev app at 1280 and 390 px. Between 23 and 25 December
 * 2026, 28 finished commits were lost because a cancelled line read as settled everywhere: the Landing queue panel now
 * lists it on top with each commit main does not have, and its item on the Workstreams board says so.
 *
 * The queue is three scratch files (the queue, the ledger and the consumer's `open-lines.json`) and a scratch jj project
 * whose item was built by the thread that queued the line. How a line gets into that file is
 * `open-lines.test.ts`'s; here a person reads it, and closes one with a reason.
 *
 * Screenshots under `artifacts/stopped-lines/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const decodeThread = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))

const item = 'tm000002'

/** A jj repository with one item built on a commit that trunk does not have. */
const seedProject = (project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const work = path.join(project, 'plans', 'work')
    yield* fs.makeDirectory(work, { recursive: true })
    const run = (args: ReadonlyArray<string>) => jj({ args: [...args], cwd: project })
    yield* run(['git', 'init'])
    yield* fs.writeFileString(
      path.join(work, 'files.md'),
      `---\nwork: workstream\nid: ws000001\n---\n# Files panel\n\n- [ ] Highlighted lines stay lit while you scroll ^tm000001\n- [ ] Wrap long lines ^${item}\n`,
    )
    yield* run(['commit', '-m', 'docs(plans): seed the work files'])
    yield* run(['bookmark', 'create', 'main', '-r', '@-'])
    yield* fs.writeFileString(path.join(project, 'wrap.txt'), 'wrap\n')
    yield* run(['describe', '-m', `feat(files): wrap long lines\n\nWork-Done: ${item}`])
    yield* run(['new', 'main'])
  })

const sha = (seed: string) => seed.padEnd(40, '0')

/** The queue's files: two stopped lines, the first queued by `thread`, and one line still waiting. */
const seedQueue = (input: { readonly directory: string; readonly thread: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const queue = path.join(input.directory, 'land-queue.txt')
    const ledger = path.join(input.directory, 'ledger.tsv')
    const rows = [
      [41, '2026-12-24 09:10:00', 'l-files-wrap', 'queued', `by=thread-${input.thread}`],
      [41, '2026-12-24 09:40:00', 'l-files-wrap', 'cancelled', 'by lead, hold: replaced by a smaller line'],
      [42, '2026-12-24 11:00:00', 'l-reader', 'queued', 'by=lead'],
      [42, '2026-12-24 11:30:00', 'l-reader', 'refused', 'gate=tests'],
      [43, '2026-12-24 12:00:00', 'l-reader-fix', 'queued', 'by=lead'],
    ]
    yield* fs.makeDirectory(input.directory, { recursive: true })
    yield* fs.writeFileString(queue, 'l-reader-fix\n')
    yield* fs.writeFileString(ledger, `${rows.map(row => row.join('\t')).join('\n')}\n`)
    yield* fs.writeFileString(
      path.join(input.directory, 'open-lines.json'),
      JSON.stringify({
        main: sha('aaaa'),
        through: 43,
        basis: '',
        lines: [
          {
            seq: 41,
            bookmark: 'l-files-wrap',
            state: 'cancelled',
            stoppedAt: '2026-12-24 09:40:00',
            reason: 'by lead, hold: replaced by a smaller line',
            by: `thread-${input.thread}`,
            thread: input.thread,
            commits: [
              { sha: sha('580dc13054ee'), title: 'feat(files): wrap long lines', carriedBy: null },
              { sha: sha('98440aef6251'), title: 'fix(files): a wrapped line keeps its number on the first row, also after a narrow resize', carriedBy: null },
            ],
            tip: sha('98440aef6251'),
          },
          {
            seq: 42,
            bookmark: 'l-reader',
            state: 'refused',
            stoppedAt: '2026-12-24 11:30:00',
            reason: 'gate=tests',
            by: 'lead',
            thread: null,
            commits: [{ sha: sha('cb805a8cccda'), title: 'feat(reader): folded parts open where you left them', carriedBy: 43 }],
            tip: sha('cb805a8cccda'),
          },
        ],
      }),
    )

    return { queue, ledger }
  })

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())
const textOf = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().innerText())

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** The palette row the plugin declares itself, found by its words. */
const openWorkstreams = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeVisible(page, '#palette-input', 20_000)
    yield* fill(page, '#palette-input', 'Open Workstreams')
    const row = page.locator('#palette-list [role="option"]', { hasText: 'Open Workstreams' }).first()
    yield* Effect.promise(() => row.click({ timeout: 20_000 }))
  })

const seeNoSideScroll = (page: Page, where: string) =>
  Effect.gen(function* () {
    const wide = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
    assert.isAtMost(wide, 0, `${where} does not scroll sideways`)
  })

const lost = '[data-fleet-group="stopped"]'
const line = (seq: number) => `[data-fleet-stopped="${String(seq)}"]`

describe('web: a landing line that stopped without reaching main', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the Landing queue lists it with its commits, the Workstreams board marks its item, and a written reason closes it',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-stopped-lines-' })
          const project = path.join(scratch, 'workbench')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* seedProject(project)
          const { paths, open, invoke, pageErrors } = yield* openSession('[]', {
            devArgs: ['--project', project],
            env: { NOTRECODE_WEB_ENABLE: 'integration-queue' },
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          const thread = (yield* decodeThread(yield* invoke('threads.create', { title: 'Wrap long lines' }))).id
          yield* invoke('workstream.link', { threadId: thread, nodes: [item], root: project })
          const fleet = yield* seedQueue({ directory: path.join(scratch, 'fleet'), thread })
          // Paused: the scratch queue is read, and nothing tries to land its waiting line.
          yield* invoke('plugins.configure', { id: 'integration-queue', config: { paused: true, fleet } })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => shootInto({ directory: path.join(paths.artifacts, 'stopped-lines') })(page, `${viewport.name}-${name}.png`)
            yield* paletteRow({ page, query: 'Open Landing queue', value: 'action:panel.open:integration-queue' })
            const section = '[data-landing-panel] [data-landing-section="fleet"]'
            yield* seeVisible(page, section, 60_000)
            yield* click(page, section)
            yield* seeVisible(page, lost, 60_000)
            assert.include(yield* textOf(page, lost), 'Stopped, not on main')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${line(41)} [data-fleet-stopped-commit]`).count()), 2)
            assert.include(yield* textOf(page, line(42)), 'now in line 43')
            // The refused one stands here alone, with what Needs attention would offer it.
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-fleet-group="attention"]').count()), 0)
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${line(42)} [data-fleet-log="l-reader"]`).count()), 1)
            yield* seeNoSideScroll(page, 'the Landing queue')
            yield* shoot('01-landing-queue')

            // Dropping asks for the reason first, and Keep leaves the line as it was.
            yield* click(page, `${line(41)} [data-fleet-action="drop"]`)
            yield* seeVisible(page, '[data-fleet-reason-form="41"]')
            yield* shoot('02-why')
            yield* click(page, `${line(41)} [data-fleet-action="drop"]`)
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-fleet-reason-form]').count()), 0)

            yield* openWorkstreams(page)
            yield* seeVisible(page, '[data-work-stopped="41"]', 60_000)
            yield* seeNoSideScroll(page, 'the Workstreams board')
            yield* shoot('03-workstreams')
            yield* Effect.promise(() => page.close())
          }

          const page = yield* open(viewports[0]!)
          yield* paletteRow({ page, query: 'Open Landing queue', value: 'action:panel.open:integration-queue' })
          yield* seeVisible(page, line(41), 60_000)
          yield* click(page, `${line(41)} [data-fleet-action="drop"]`)
          yield* Effect.promise(() => page.locator('[data-fleet-reason]').fill('the smaller line has it'))
          yield* click(page, '[data-fleet-reason-send]')
          yield* Effect.promise(() => page.locator(line(41)).waitFor({ state: 'detached', timeout: 20_000 }))
          yield* seeVisible(page, line(42))
          assert.include(yield* fs.readFileString(fleet.ledger), ': the smaller line has it')

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server, a scratch jj repository and Chromium; the first open of each panel waits for its island code.
      300_000,
    )
  })
})
