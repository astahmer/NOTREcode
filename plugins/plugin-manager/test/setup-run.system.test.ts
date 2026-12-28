import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Exit, FileSystem, Path, Schedule } from 'effect'
import { click, liveTimeout, openSession, pairedTools, platform, seeAttached, seeText, type Viewport, waitStep } from '@notrecode/web-plugin/testing'
import { writeFixture } from './harness.ts'

/**
 * Run on a setup step, on the real app: pressing Run starts the step's command as a terminal's own process, where the person
 * can watch it. When it ends, its exit code answers: 0 runs the step's own check, so the card moves on with no second
 * press; anything else says it failed, or was stopped, and offers Run again. The command here writes a file in a temporary folder and the step's check reads it, so
 * nothing is installed anywhere; the package step is only read, never run.
 *
 * Pictures: `apps/web/artifacts/setup-run/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 860 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/**
 * The step a person presses Run on. What its command does is read from the `mode` file, so one step fails at once, waits
 * for Ctrl+C, or takes two seconds and writes the marker its own check reads.
 */
const markerStep = (marker: string, mode: string) => ({
  id: 'marker',
  title: 'Write the marker',
  hint: 'Press Run: it takes a couple of seconds to write a file, then the step ticks by itself.',
  check: { operation: 'runner.made', path: 'ok' },
  command: `case "$(cat '${mode}')" in fail) echo 'no such' package; exit 3 ;; wait) echo 'waiting for' you; exec sleep 600 ;; esac; sleep 2; touch '${marker}'`,
  note: 'Nothing is installed: the file is all it writes.',
  firstRun: false,
})

/** A step that names a package, so its card shows its command per manager: never run here, only read. */
const toolStep = {
  id: 'tool',
  title: 'Install the demo tool',
  hint: 'Pick the manager you use, then press Run.',
  check: { operation: 'tooler.ping', path: 'installed' },
  package: { name: '@notrecode/demo-tool', version: '1.2.3', bin: 'demo-tool' },
  firstRun: false,
}

/** A plugin whose one step runs a command writing a marker, and whose check reads that marker. */
const writeRunner = (directory: string, marker: string, mode: string, checkedMarker: string) =>
  writeFixture({
    directory,
    id: 'runner',
    manifest: { onboarding: [markerStep(marker, mode)] },
    operations: ['made'],
    source: `export const made = defineOperation({
  id: 'runner.made',
  kind: 'query',
  description: 'Says whether the setup marker exists where the command was told to write it.',
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
})`,
    setup: [
      `contribute(made).impl({
        name: 'fs',
        run: () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            return { ok: yield* fs.exists('${checkedMarker}').pipe(Effect.orElseSucceed(() => false)) }
          }),
      })`,
    ],
  })

/** A plugin whose one step installs a package: its card builds the line, and only the card is read. */
const writeTooler = (directory: string) => writeFixture({ directory, id: 'tooler', manifest: { onboarding: [toolStep] } })

/** Opens Discover on one plugin's page, full width in its own tab. */
const openPlugin = (page: Page, tools: Effect.Success<ReturnType<typeof pairedTools>>, id: string) =>
  Effect.gen(function* () {
    yield* tools.call('page.layout.open', { kind: 'discover' })
    yield* seeAttached(page, `#discover-open-${id}`)
    yield* Effect.promise(() => page.locator(`#discover-open-${id}`).first().click())
    yield* seeAttached(page, '[data-view="detail"] #discover-steps')
  })

describe('a setup step runs its command from its card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Run works in a terminal the person sees, and the step checks itself when the command ends',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sources = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-setup-run-' })
          // Run needs a global bin on PATH. The host's npm may point into the Nix store instead.
          const prefix = yield* fs.makeTempDirectoryScoped({ prefix: 'setup-npm-' })
          const bin = path.join(prefix, 'bin')
          const npm = path.join(bin, 'npm')
          yield* fs.makeDirectory(bin)
          yield* fs.writeFileString(
            npm,
            `#!/bin/sh
case "$*" in
  --version) echo 10.9.2 ;;
  'prefix -g') dirname "$(dirname "$0")" ;;
  *) exit 1 ;;
esac
`,
          )
          yield* fs.chmod(npm, 0o755)
          // Run opens a terminal, and a terminal is the owner's: the page holds the owner's credential, as `notre serve` gives it.
          const { openAt, invoke, paths, pageErrors } = yield* openSession('[]', {
            devArgs: ['--token', 'web-test-owner'],
            env: { NOTRECODE_WEB_OWNER: '1', PATH: `${bin}:${globalThis.process.env.PATH ?? ''}` },
          })
          // The command is visible in screenshots. Keep both paths independent of the checkout and home directory.
          const scratch = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'setup-' })
          // The restricted server can only check the marker inside its readable tree. Give the shell a neutral path to it.
          const checked = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dirname, prefix: '.setup-' })
          const link = path.join(scratch, 'run')
          yield* fs.symlink(checked, link)
          const marker = path.join(link, 'marker')
          const mode = path.join(scratch, 'mode')
          yield* fs.writeFileString(mode, 'fail')
          yield* writeRunner(path.join(sources, 'runner'), marker, mode, path.join(checked, 'marker'))
          yield* writeTooler(path.join(sources, 'tooler'))
          yield* invoke('plugins.install', { source: path.join(sources, 'tooler'), enable: true })
          yield* invoke('plugins.install', { source: path.join(sources, 'runner'), enable: true })
          yield* fs.makeDirectory(paths.artifacts, { recursive: true })

          const page = yield* openAt(desktop, '/')
          const tools = yield* pairedTools(page, desktop)

          // A step that names a package: the line the server built, and one tab per manager it offers here.
          // SAFETY: `onboarding.status` answers the steps it evaluated, each carrying the `run` facts the card was drawn from;
          // every field read below is optional there, and a step without them yields no managers.
          const report = (yield* invoke('onboarding.status', { plugin: 'tooler' })) as {
            readonly steps: ReadonlyArray<{
              readonly id: string
              readonly command: string | null
              readonly run?: {
                readonly managers: ReadonlyArray<{ readonly id: string; readonly command: string; readonly usable: boolean }>
                readonly blocked?: string
              }
            }>
          }
          const tool = report.steps.find(step => step.id === 'tool')
          const offered = tool?.run?.managers ?? []
          assert.isTrue(offered.find(manager => manager.id === 'npm')?.usable, 'the scratch npm is usable')
          assert.isUndefined(tool?.run?.blocked, 'the scratch npm installs into a folder on PATH')
          yield* openPlugin(page, tools, 'tooler')
          yield* seeText(page, '[data-part="setup-command"] [data-part="command-line"]', '@notrecode/demo-tool@1.2.3')
          const tabs = yield* Effect.promise(() => page.locator('[data-part="setup-managers"] [role="tab"]').allInnerTexts())
          // A computer with one manager has no tabs to choose from: the card says so by showing none.
          assert.deepStrictEqual(
            tabs,
            offered.length > 1 ? offered.map(manager => manager.id) : [],
            `the tabs are the managers this machine offers (${offered.map(manager => manager.id).join(', ')})`,
          )
          if (offered.length > 1) {
            yield* Effect.promise(() => page.locator('[data-part="setup-managers"] [role="tab"]').last().click())
            const swapped = yield* Effect.promise(() => page.locator('[data-part="setup-command"] [data-part="command-line"]').first().innerText())
            assert.include(swapped, '@notrecode/demo-tool@1.2.3', 'the tab changes the command, the version stays pinned')
            assert.strictEqual(swapped.trim(), offered.at(-1)?.command, 'the line is the manager’s own')
            yield* Effect.promise(() => page.locator('[data-part="setup-managers"] [role="tab"]').first().click())
          }
          yield* paths.shoot(page, 'setup-run/card-tabs-1280.png')
          // A manager this step cannot install with is refused before anything runs.
          if (!offered.some(manager => manager.id === 'bun')) {
            const refusal = yield* invoke('onboarding.run', { plugin: 'tooler', step: 'tool', manager: 'bun' }).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(refusal), 'a manager this computer cannot use does not run a step')
          }
          assert.isFalse(yield* fs.exists(marker), 'nothing ran')

          // The card stays in view beside its terminal: every line below is read with no tab pressed in between.
          const ended = (words: string) => seeText(page, '[data-part="setup-ended"]', words)
          // The echoed command also shows both branches. The fixture splits each message so only output matches.
          const printed = (words: string) =>
            waitStep({
              page,
              step: `the terminal shows ${words}`,
              locator: page.locator('[data-terminal-screen] .xterm-rows', { hasText: words }).last(),
              state: 'attached',
            })

          // It fails at once, before the page has opened its terminal: the card says so, and the terminal keeps the reason.
          yield* openPlugin(page, tools, 'runner')
          yield* click(page, 'button', 'Run')
          yield* printed('no such package')
          yield* seeAttached(page, '[data-terminal-ended="failed"]')
          yield* ended('It failed (exit 3). See the terminal.')
          yield* paths.shoot(page, 'setup-run/failed-1280.png')

          // Stopped by the person: Ctrl+C in that terminal.
          yield* fs.writeFileString(mode, 'wait')
          yield* click(page, 'button', 'Run again')
          yield* seeText(page, '[data-part="setup-run"]', 'Running…')
          yield* printed('waiting for you')
          // The terminal beside it narrows the page and re-wraps what is above: the card stays where the person can read it.
          yield* Effect.promise(() =>
            page.waitForFunction(() => {
              const box = document.querySelector('[data-part="setup-run"]')?.getBoundingClientRect()
              return box !== undefined && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight
            }),
          )
          yield* Effect.promise(() => page.locator('[data-terminal-screen]', { hasText: 'waiting for you' }).locator('textarea').press('Control+c'))
          yield* ended('It was stopped before it finished.')
          assert.isFalse(yield* fs.exists(marker), 'neither run did the step')

          // Two seconds, then done: the step checks itself and ticks, with no second press.
          yield* fs.writeFileString(mode, 'work')
          yield* click(page, 'button', 'Run again')
          yield* seeText(page, '[data-part="setup-run"]', 'Running…')
          const stepState = yield* Effect.promise(() => page.locator('[data-step="marker"]').first().getAttribute('data-state')).pipe(
            Effect.repeat({ until: (state: string | null) => state === 'done', schedule: Schedule.spaced('250 millis'), times: 80 }),
          )
          assert.isTrue(yield* fs.exists(marker), 'the command wrote the marker')
          const card = yield* Effect.promise(async () => ({
            button: (await page.locator('[data-part="setup-run"]').allInnerTexts()).join('|'),
            error: (await page.locator('[data-part="setup-run-error"]').allInnerTexts()).join('|'),
            ended: (await page.locator('[data-part="setup-ended"]').allInnerTexts()).join('|'),
            blocked: (await page.locator('[data-part="setup-blocked"]').allInnerTexts()).join('|'),
          }))
          yield* paths.shoot(page, 'setup-run/after-1280.png')

          assert.strictEqual(stepState, 'done', `the step ticked itself when the command ended: ${JSON.stringify(card)}`)

          // A 390 px phone draws the same card in one column, with 44 px targets and nothing cut off.
          const narrow = yield* openAt(phone, '/')
          const phoneTools = yield* pairedTools(narrow, phone)
          yield* openPlugin(narrow, phoneTools, 'tooler')
          yield* seeAttached(narrow, '[data-part="setup-run"]')
          const target = yield* Effect.promise(() => narrow.locator('[data-part="setup-run"]').boundingBox())
          assert.isAtLeast(target?.height ?? 0, 43, 'a phone target is 44 px tall')
          const width = yield* Effect.promise(() => narrow.evaluate(() => document.documentElement.scrollWidth))
          assert.isAtMost(width, 390, 'the card fits a phone')
          yield* paths.shoot(narrow, 'setup-run/card-390.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
