import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import {
  fill,
  openPanel,
  openSession,
  openSettings,
  openThreads,
  platform,
  pressKey,
  seeAttached,
  seeGone,
  seeText,
  shootInto,
  unfoldSettingsTo,
  type Viewport,
  waitStep,
} from '@notrecode/web-testing'

/**
 * The registry islands on the real app, on real data: the dev profile turns on the same built-ins as the CLI
 * (`serverEntries` in `@notrecode/runtime`), so a scratch JJ repository with one thread, one thread workspace and one checkpoint
 * draws rows in the Workspaces and Checkpoints panels, each panel's diff, and each write behind its confirmation. The
 * Processes panel starts a real `sleep` under the installation's supervisor and shows its output; the Health Settings
 * tab lists a real background failure (a trace export to an endpoint nothing listens on), dismisses it and runs the
 * doctor; the Backup Settings tab writes an archive, previews its restore and cancels the confirm — at 1280 and 390 px,
 * with the phone's buttons measured at the 44 px touch target. Screenshots under `apps/web/artifacts/` (desktop 1280 and
 * phone 390) with `NOTRECODE_SCREENSHOTS=1`; the Processes and Skills panels' under `plugins/processes/artifacts/` and
 * `plugins/skills/artifacts/`, beside their proof.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** One scripted turn: the agent loop runs it, and the turn's start records the checkpoint the panel lists. */
const script = JSON.stringify([{ text: ['Nothing to run here.'] }])
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const title = 'Islands scratch thread'
const phone = (viewport: Viewport) => viewport.width < 768

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/** A real JJ repository with a `main` bookmark on its base revision and an empty working copy on top. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-islands-' })
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* fs.writeFileString(path.join(project, 'notes.txt'), 'hello world\n')
  yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
  yield* jj({ args: ['new'], cwd: project })

  return project
})

const Created = Schema.Struct({ id: Schema.String })
const CreatedWorkspace = Schema.Struct({ path: Schema.String })
const CheckpointIds = Schema.Array(Schema.Struct({ id: Schema.String }))

/**
 * The fixture, through the app's own operations: a thread on the scratch project, its JJ workspace, one agent turn that
 * records a checkpoint, then one edit inside the workspace so both diffs hold a file. A failure names the operation that
 * answered, instead of leaving the panels to draw an empty state.
 */
const fixture = (options: { readonly page: Page; readonly project: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const server = yield* Effect.promise(() => options.page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => options.page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    const call = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
    const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)
    const thread = (yield* decode(Created, yield* call('threads.create', { title, project: options.project }))).id
    const workspace = yield* decode(CreatedWorkspace, yield* call('workspaces.create', { thread, project: options.project }))
    yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Say hi' }] })
    yield* call('agent.run', { threadId: thread, wait: true })
    const checkpoints = yield* decode(CheckpointIds, yield* call('checkpoints.list', { threadId: thread }))
    assert.isNotEmpty(checkpoints, 'the turn recorded one checkpoint')
    // The one edit the panels show: `notes.txt` modified and a new file, both inside the thread workspace.
    yield* fs.writeFileString(path.join(workspace.path, 'panel.txt'), 'panel row\n')
    yield* fs.writeFileString(path.join(workspace.path, 'notes.txt'), 'hello world, edited\n')

    return { thread, workspace: workspace.path }
  })

/**
 * Opens the palette by keyboard and runs the row `query` names. The palette's rows arrive with its actions chunk and
 * `threads.search`, so the helper waits for the wanted row and clicks it instead of pressing Enter on whatever the list
 * highlighted first.
 */
const openFromPalette = (page: Page, query: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', query)
    const row = page.locator('#palette-list [role="option"]', { hasText: query }).first()
    yield* waitStep({ page, step: `palette row "${query}"`, locator: row })
    yield* Effect.promise(() => row.click())
  })

/** Opens the fixture's thread from the list: a phone shows the list from the switcher's Threads tab first. */
const openThread = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openThreads(page, viewport)
    // The row's own title, not the project group holding it: their texts both contain it.
    yield* waitStep({ page, step: 'the fixture thread in the list', locator: page.locator('#threads li[data-thread]', { hasText: title }).first() })
    yield* Effect.promise(() => page.locator('#threads li[data-thread] button', { hasText: title }).first().click())
    yield* seeText(page, '#thread-title', title)
  })

const clickSelector = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/**
 * A phone gives every control a 44 px touch target (`button-classes.ts`, `press.phone`). A control drawn smaller extends
 * its hit area with ::after (`fingerReach`, 3f17524d359): for that one the check is where a tap lands across both axes.
 */
const seeTouchTarget = (page: Page, selector: string, probe = false) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isNotNull(box, `${selector} is drawn before it is measured`)
    if (!probe && box.height >= 44 && box.width >= 44) return
    const misses = yield* Effect.promise(() =>
      page
        .locator(selector)
        .first()
        .evaluate(control => {
          control.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
          const drawn = control.getBoundingClientRect()
          const x = drawn.left + drawn.width / 2
          const y = drawn.top + drawn.height / 2
          return [
            [x - 21.5, y],
            [x + 21.5, y],
            [x, y - 21.5],
            [x, y + 21.5],
          ].flatMap(([left = x, top = y]) => {
            const hit = document.elementFromPoint(left, top)
            if (control.contains(hit)) return []
            const path: string[] = []
            for (let node = hit; node; node = node.parentElement) {
              const classes = Array.from(node.classList, name => `.${name}`).join('')
              path.push(node.localName + (node.id ? `#${node.id}` : classes))
              if (node.id) break
            }
            return [{ left, top, landedOn: path.reverse().join(' > ') || 'outside viewport' }]
          })
        }),
    )
    assert.deepStrictEqual(misses, [], `${selector} keeps a 44 px target on a phone (drawn ${box.width}×${box.height})`)
  })

/** The actions each panel draws, and the confirmation each write opens: measured on a phone, asserted below. */
const workspaceActions = ['[data-action="toggle-project"]', '[data-action="menu"]', '[data-menu-items] [data-action="remove"]']
const checkpointActions = ['[data-checkpoint-action="rewind"]', '#page-dialog-confirm', '#page-dialog-cancel']
const processActions = ['[data-action="start"]', '[data-process-action="logs"]', '[data-process-action="stop"]', '[data-action="close-logs"]']
const healthActions = ['[data-health-action="dismiss"]', '[data-action="doctor"]']
const backupActions = ['[data-action="backup"]', '[data-action="preview"]']
const restoreConfirmActions = ['[data-restore-plan] [data-action="restore"]', '#page-dialog-confirm', '#page-dialog-cancel']

/** The Health state a background failure leaves behind, decoded from `health.list` as the panel reads it. */
const HealthAnswer = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.Array(Schema.Struct({ key: Schema.String, source: Schema.String, state: Schema.String })),
  }),
)

/**
 * A real background failure for the Health tab: spans go to an OTLP endpoint nothing listens on, so the export fails
 * and reports `tracing.otlp` through `health.report` — no fixture, no direct database write.
 */
type DoorCall = (operation: string, input: Schema.Json) => ReturnType<typeof invokeOperation>

const failTraceExport = (call: DoorCall) =>
  Effect.gen(function* () {
    yield* call('config.set', { key: 'tracing.enabled', value: true })
    // The exporter batches on its own clock: ask often, so the failure lands while this test waits for it.
    yield* call('config.set', {
      key: 'tracing.otlp',
      value: { endpoint: 'http://127.0.0.1:1', retries: 0, exportIntervalMillis: 500 },
    })
  })

/** Waits on the reported failure itself (not a timer): `health.list` over the app's own door, bounded. */
const waitForHealthEntry = (call: DoorCall) =>
  Effect.gen(function* () {
    const answer = yield* call('health.list', {}).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(HealthAnswer)),
      Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: reported => reported.entries.length > 0, times: 39 }),
    )
    if (answer.entries.length > 0) return
    return yield* Effect.die(new Error('no background failure reached health.list: the trace export reported nothing'))
  })

/** The dev server's door as the page's own connection calls it, for the fixture writes and the waits above. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

/**
 * A built-in Settings island's own row, by its section value: since fa6801be4 the Plugins group also lists the health
 * plugin's settings form as a second "Health" row (`config:health`), so the label alone names two tabs.
 */
const settingsSection = (page: Page, value: string) =>
  Effect.promise(async () => {
    const dialog = page.getByRole('dialog')
    const back = dialog.locator('#settings-section-back')
    if (await back.isVisible()) await back.click()
    const row = dialog.locator(`[role="tab"][data-settings-section="${value}"]`)
    await unfoldSettingsTo(page, row)
    await row.waitFor({ state: 'visible', timeout: 30_000 })
    await row.click()
  })

describe('web: plugin islands', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'loads Processes only when opened on desktop and phone, and removes its palette row when disabled',
      () =>
        Effect.gen(function* () {
          // The component is recognised by its module path, which only the page Vite serves requests.
          const { open, pageErrors } = yield* openSession(script, { page: 'vite' })
          assert.isNotEmpty(viewports)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const islandRequests = yield* Effect.sync(() => {
              const seen: Array<string> = []
              page.on('request', request => {
                if (new URL(request.url()).pathname.endsWith('/plugins/processes/src/ui/processes.ts')) seen.push('processes')
              })
              return seen
            })
            yield* pressKey(page, `${modKey}+k`)
            yield* fill(page, '#palette-input', 'Open Processes')
            // The plugin's own panel kind, listed by the generic opener since 5a86f6aee dropped the curated `island.processes` row.
            const row = page.locator('#palette-list [role="option"][data-value="action:panel.open:processes"]')
            yield* Effect.promise(() => row.waitFor({ timeout: 15_000 }))
            assert.isEmpty(islandRequests, 'the palette must not fetch the component')
            yield* Effect.promise(() => row.click())
            yield* attach(page, '#processes-panel [data-start-form]')
            assert.deepStrictEqual(islandRequests, ['processes'], 'opening fetches the plugin-owned component')
            if (!phone(viewport)) yield* Effect.promise(() => page.close())
            if (phone(viewport)) {
              const call = yield* door(page)
              // terminal requires processes since e10dba7137, so it goes first or processes refuses to turn off.
              yield* call('plugins.disable', { id: 'terminal' })
              yield* call('plugins.disable', { id: 'processes' })
              yield* read(page, '[role="alert"]', 'No plugin provides "processes" panels any more')
              yield* pressKey(page, `${modKey}+k`)
              yield* fill(page, '#palette-input', 'Open Processes')
              // The plugin's kind left the registry with it, so its row is gone.
              yield* Effect.promise(() =>
                page.locator('#palette-list [role="option"][data-value="action:panel.open:processes"]').waitFor({ state: 'detached', timeout: 15_000 }),
              )
              // Processes stays disabled: the scope's `notre processes shutdown` is the processes-supervisor plugin's, so it still stops the scratch supervisor.
            }
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})

describe('web: registry islands', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the Workspaces, Checkpoints, Processes, Health and Backup panels on real data, with their diffs and confirmations',
      () =>
        Effect.gen(function* () {
          const project = yield* makeProject
          const { paths, open, pageErrors } = yield* openSession(script, { devArgs: ['--project', project] })
          const processesShots = shootInto({
            directory: (yield* Path.Path).resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'processes', 'artifacts'),
          })
          const data = { thread: '', workspace: '' }

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${name}-${viewport.name}.png`)
            const shootProcesses = (name: string) => processesShots(page, `${name}-${viewport.name}.png`)

            if (data.thread === '') Object.assign(data, yield* fixture({ page, project }))
            const { thread, workspace } = data
            yield* openThread(page, viewport)

            // Checkpoints first, while the opened thread is the focused panel: the island reads its `threadId` param
            // from there, so the turn's checkpoint is its one row.
            yield* openFromPalette(page, 'Open Checkpoints')
            yield* seeAttached(page, '[data-checkpoints-panel]')
            yield* seeAttached(page, '[data-checkpoint-list]')
            yield* seeText(page, '[data-checkpoint]', 'seq 1')
            yield* seeText(page, '[data-checkpoint]', 'JJ')
            yield* shoot('checkpoints-02-rows')

            // Its diff: the files changed since the checkpoint, the patch itself, and how many messages arrived after its
            // seq. The hunk is the fixture's own line, so the panel is reviewable without opening the workspace.
            const diffButton = '[data-checkpoint] [data-checkpoint-action="diff"]'
            if (phone(viewport)) yield* seeTouchTarget(page, diffButton, true)
            yield* clickSelector(page, diffButton)
            yield* seeAttached(page, '[data-checkpoint-diff]')
            yield* seeText(page, '[data-checkpoint-diff]', 'panel.txt')
            yield* seeAttached(page, '[data-checkpoint-patch]')
            yield* seeText(page, '[data-checkpoint-patch]', '+panel row')
            yield* seeText(page, '[data-checkpoint-diff]', 'message(s) after seq 1')
            yield* shoot('checkpoints-03-diff')

            // Rewind asks first, saying exactly what it restores and forks; cancelling keeps the checkpoint.
            yield* clickSelector(page, '[data-checkpoint] [data-checkpoint-action="rewind"]')
            yield* seeAttached(page, '#page-dialog')
            yield* seeText(page, '#page-dialog', 'Rewind to this checkpoint?')
            yield* shoot('checkpoints-04-confirm')
            if (phone(viewport)) yield* Effect.forEach(checkpointActions, selector => seeTouchTarget(page, selector), { discard: true })
            yield* clickSelector(page, '#page-dialog-cancel')
            yield* seeGone(page, '#page-dialog')

            // Workspaces, the landing board: the project's section, the thread's row with its state — its change has no
            // description yet, so it waits on the person — and the row's menu, whose Show diff reads `workspaces.diff`.
            yield* openFromPalette(page, 'Open Workspaces')
            yield* seeAttached(page, '#workspaces-board')
            yield* seeText(page, `[data-workspace="${thread}"] [data-workspace-state]`, 'Needs you')
            yield* seeText(page, `[data-workspace="${thread}"] [data-workspace-reason]`, 'needs a description')
            yield* shoot('workspaces-02-rows')

            yield* clickSelector(page, `[data-workspace="${thread}"] [data-action="menu"]`)
            yield* seeAttached(page, `[data-workspace="${thread}"] [data-menu-items] [data-action="copy-path"][data-tip="${workspace}"]`)
            if (phone(viewport)) yield* Effect.forEach(workspaceActions, selector => seeTouchTarget(page, selector), { discard: true })
            yield* clickSelector(page, `[data-workspace="${thread}"] [data-action="diff"]`)
            yield* seeAttached(page, `[data-workspace="${thread}"] [data-diff]`)
            yield* seeText(page, `[data-workspace="${thread}"] [data-diff]`, 'panel.txt')
            yield* shoot('workspaces-03-diff')
            // Escape folds an open menu away and gives the caret back to its `⋯`.
            yield* clickSelector(page, `[data-workspace="${thread}"] [data-action="menu"]`)
            yield* seeAttached(page, '[data-menu-items]')
            yield* pressKey(page, 'Escape')
            yield* seeGone(page, '[data-menu-items]')

            // Processes: a real `sleep` the installation's supervisor owns, stopped again before this session's home goes.
            yield* openFromPalette(page, 'Open Processes')
            yield* seeAttached(page, '#processes-panel')
            yield* seeAttached(page, '[data-start-form]')
            yield* fill(page, '#process-name', 'island-sleep')
            yield* fill(page, '#process-command', 'echo island-log-line; sleep 60')
            yield* shootProcesses('processes-01-panel')
            yield* clickSelector(page, '[data-action="start"]')
            yield* seeText(page, '#processes-notice', 'Started island-sleep.')
            yield* seeText(page, '[data-process="island-sleep"]', 'running')
            yield* clickSelector(page, '[data-process="island-sleep"] [data-process-action="logs"]')
            yield* seeText(page, '[data-logs="island-sleep"]', 'island-log-line')
            yield* shootProcesses('processes-02-logs')
            if (phone(viewport)) yield* Effect.forEach(processActions, selector => seeTouchTarget(page, selector), { discard: true })
            yield* clickSelector(page, '[data-process="island-sleep"] [data-process-action="stop"]')
            yield* seeText(page, '[data-process="island-sleep"]', 'stopped')
            yield* clickSelector(page, '[data-action="close-logs"]')
            yield* seeGone(page, '[data-logs="island-sleep"]')
            // The supervisor outlives the app, so stop it before the scratch home is removed.
            yield* (yield* door(page))('processes.shutdown', { confirm: true })

            // Health: a real failed trace export is listed, dismissed, and the doctor runs (its own Settings tab).
            const call = yield* door(page)
            yield* failTraceExport(call)
            yield* waitForHealthEntry(call)
            // The exporter re-reports every batch while it fails, so a dismissed entry would come back with the next one:
            // stop it before the dismissal (the phone pass turns it on again).
            yield* call('config.set', { key: 'tracing.enabled', value: false })
            yield* openSettings(page, viewport)
            yield* settingsSection(page, 'plugin:health')
            yield* seeAttached(page, '#health-list')
            yield* seeText(page, '#health-list', 'could not be posted')
            yield* shoot('health-01-panel')
            if (phone(viewport)) yield* Effect.forEach(healthActions, selector => seeTouchTarget(page, selector), { discard: true })
            yield* clickSelector(page, '[data-health-action="dismiss"]')
            yield* seeText(page, '#health-notice', 'Dismissed')
            yield* seeGone(page, '#health-list')
            yield* clickSelector(page, '[data-action="doctor"]')
            yield* seeAttached(page, '[data-doctor]')
            yield* seeAttached(page, '[data-doctor-checks]')
            yield* seeAttached(page, '[data-doctor-worst]')
            yield* shoot('health-02-doctor')

            // Backup: an archive of this installation, its restore preview, and the confirm cancelled (same dialog).
            yield* settingsSection(page, 'plugin:backup.settings')
            yield* seeAttached(page, '#backup-panel')
            yield* shoot('backup-01-panel')
            yield* clickSelector(page, '[data-action="backup"]')
            yield* seeAttached(page, '[data-backup-result]')
            yield* seeText(page, '[data-backup-result]', 'file(s)')
            yield* shoot('backup-02-result')
            if (phone(viewport)) yield* Effect.forEach(backupActions, selector => seeTouchTarget(page, selector), { discard: true })
            yield* clickSelector(page, '[data-action="preview"]')
            yield* seeAttached(page, '[data-restore-plan]')
            yield* seeText(page, '[data-restore-plan]', 'checksums verified')
            yield* shoot('backup-03-preview')
            yield* clickSelector(page, '[data-restore-plan] [data-action="restore"]')
            yield* seeAttached(page, '#page-dialog')
            yield* seeText(page, '#page-dialog', 'overwritten and its database replaces this one')
            if (phone(viewport)) yield* Effect.forEach(restoreConfirmActions, selector => seeTouchTarget(page, selector), { discard: true })
            yield* shoot('backup-04-confirm')
            yield* clickSelector(page, '#page-dialog-cancel')
            yield* seeGone(page, '#page-dialog')

            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: each island mounts, reads and draws its own state')
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, creates a JJ repository, starts a process, fails a trace
      // export and writes a backup for each of two viewports: measured ~70 s.
      240_000,
    )
  })
})

/**
 * The Settings island host: Health is the health plugin's section (`plugin:health`), Backup the backup plugin's own section
 * (`plugin:backup.settings`), and each opens as its own Settings tab through its own host — two hosts in one dialog is
 * where Foldkit's `h.submodel` crashes on a duplicate slotId. Opening one after the other changes nothing.
 */
describe('web: Settings islands', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "opens Health and the backup plugin's section one after the other in Settings, each tab drawing only its own view",
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(script)
          const page = yield* open(desktop)

          yield* openSettings(page, desktop)
          yield* settingsSection(page, 'plugin:health')
          yield* seeAttached(page, '#health-panel')
          yield* seeAttached(page, '[data-health-empty]')
          // The kit's empty state, and the Run doctor action is the panel's one write-free action.
          yield* seeText(page, '[data-health-empty]', 'No background failures')
          yield* seeAttached(page, '[data-action="doctor"]')

          // The plugin's section: its own tab, its own host, and the first one is no longer drawn.
          yield* settingsSection(page, 'plugin:backup.settings')
          yield* seeAttached(page, '#backup-panel')
          yield* seeAttached(page, '#backup-empty')
          yield* seeGone(page, '#health-panel')
          yield* seeAttached(page, '[data-action="backup"]')

          // Back to the first one: the shell re-draws it rather than reusing the other island's slot.
          yield* settingsSection(page, 'plugin:health')
          yield* seeAttached(page, '#health-panel')
          yield* seeGone(page, '#backup-panel')

          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page error: each Settings island mounts in its own slot')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium and transforms the island chunks on first use (measured cold: ~45 s, warm: ~10 s).
      120_000,
    )
  })
})

/** One text file, its directory created first: the fixtures live in folders a fresh scratch home does not hold. */
const writeText = (options: { readonly file: string; readonly text: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(options.file), { recursive: true })
    yield* fs.writeFileString(options.file, options.text)
  })

/** A SKILL.md folder: the frontmatter `skills.list` reads, then the instructions an agent follows. */
const writeSkill = (options: { readonly folder: string; readonly name: string; readonly description: string; readonly body: string }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    yield* writeText({
      file: path.join(options.folder, 'SKILL.md'),
      text: `---\nname: ${options.name}\ndescription: ${options.description}\n---\n\n${options.body}\n`,
    })
  })
/**
 * One session file as Claude Code writes it (`<HOME>/.claude/projects/<project>/<sessionId>.jsonl`): the title line, then
 * one line per message. `sessions.index` reads it, `sessions.search` ranks it and `sessions.import` makes a thread of it.
 */
const writeClaudeSession = (folder: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    yield* writeText({
      file: path.join(folder, 'fixture-1.jsonl'),
      text: [
        '{"type":"custom-title","customTitle":"Flaky checkout on CI","sessionId":"fixture-1","cwd":"/tmp/fixture-project"}',
        '{"type":"user","sessionId":"fixture-1","timestamp":"2026-11-20T10:00:00.000Z","message":{"role":"user","content":"why does the checkout test fail only on CI?"}}',
        '{"type":"assistant","sessionId":"fixture-1","timestamp":"2026-11-20T10:00:05.000Z","message":{"role":"assistant","content":[{"type":"text","text":"A fixed seed would tell you."}]}}',
      ].join('\n'),
    })
  })

/** One operation through the page's own connection: the metas the served page carries name the server and its token. */
const callOperation = (page: Page, operation: string, input: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return yield* invokeOperation({ server, token, operation, input })
  })

/** A wait with a deadline, instead of `dev-session`'s open-ended ones: a stall names the selector that never arrived. */
const settleFor = 15_000

const attach = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout: settleFor }))

const read = (page: Page, selector: string, text: string) =>
  Effect.promise(() => page.locator(selector, { hasText: text }).first().waitFor({ timeout: settleFor }))

const detach = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'detached', timeout: settleFor }))

/** The actions the Skills panel draws, measured at 44 px on a phone. */
const skillsActions = [
  '[data-skill-open="tdd"]',
  '[data-skill-file="SKILL.md"]',
  '[data-skill-drawer="tdd"] [data-skill-action="remove"]',
]

/** The Memory panel's controls, measured at 44 px on a phone: the search field, the note field and its two actions. */
const memoryActions = ['#memory-search', '#memory-text', '[data-memory-form] [data-choice="project"]', '[data-memory-form] [data-action="add"]']

/** The Instructions panel's one control, measured at 44 px on a phone. */
const instructionsActions = ['[data-action="reload"]']

/** A hit's title keeps most of its row: the source and the facts go beside or under it, never squeeze it to a few letters. */
const seeReadableHit = (page: Page, id: string) =>
  Effect.gen(function* () {
    const row = yield* Effect.promise(() => page.locator(`[data-session-hit="${id}"]`).first().boundingBox())
    const open = yield* Effect.promise(() => page.locator(`[data-session-open="${id}"]`).first().boundingBox())
    assert.isNotNull(row, 'the hit is drawn before it is measured')
    assert.isNotNull(open, 'the title is drawn before it is measured')
    assert.isAtLeast(open.width, row.width / 2, `the title has ${open.width} px of a ${row.width} px row`)
  })

/** The Past sessions section's controls, measured at 44 px on a phone: the search field, a row and the import action. */
const pastSessionsActions = ['#past-sessions-search', '[data-session-open="claude:fixture-1"]', '[data-session-action="import"]']

describe('web: the Skills, Memory and Instructions panels and the Settings sections beside them', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the Skills, Memory, Instructions and Past sessions views on real data: import a skill, save and search a note, resolve AGENTS.md',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const project = yield* makeProject
          // The project's own skill (`.agents/skills`), and the folder another harness keeps under the scratch HOME.
          yield* writeSkill({
            folder: path.join(project, '.agents', 'skills', 'repo-map'),
            name: 'repo-map',
            description: 'Which module owns what.',
            body: 'Read the module before you grep.',
          })
          const harnessHome = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-harness-' })
          yield* writeSkill({
            folder: path.join(harnessHome, '.claude', 'skills', 'imported'),
            name: 'imported',
            description: 'A skill Claude Code keeps.',
            body: 'Copy me over.',
          })
          // The archive of another harness, under the scratch HOME the sessions plugin reads.
          yield* writeClaudeSession(path.join(harnessHome, '.claude', 'projects', '-tmp-fixture-project'))
          // The instruction files that apply here: one in the scratch HOME's single-person global config root (the
          // platform's own layout, macOS Application Support or freedesktop .config), one at the project root.
          const configRoot = InstallationDirectories.configOf({
            env: { HOME: harnessHome },
            platform: globalThis.process?.platform ?? 'linux',
            path,
          })
          if (configRoot === undefined) return yield* Effect.die(new Error('the platform has a configuration root'))
          yield* writeText({ file: path.join(configRoot, 'AGENTS.md'), text: '# Global rules\n\nBe terse.\n' })
          yield* writeText({ file: path.join(project, 'AGENTS.md'), text: '# Project rules\n\nUse pnpm.\n' })
          // HOME is the scratch harness home, not the machine's: `skills.importable` and the global instruction root read
          // that folder and nothing else.
          const { paths, open, pageErrors, home } = yield* openSession(script, { devArgs: ['--project', project], env: { HOME: harnessHome } })
          yield* writeSkill({
            folder: path.join(home, 'skills', 'tdd'),
            name: 'tdd',
            description: 'Fail first, then pass.',
            body: '# Red first\n\nRun the failing test first, then make it pass.\n\n1. Write the test.\n2. Watch it fail.\n3. Make it pass.',
          })
          yield* writeText({
            file: path.join(home, 'skills', 'tdd', 'references', 'checklist.md'),
            text: '# Before you commit\n\n- The test failed for the reason you expected.\n- It passes now.\n\n```sh\npnpm exec vitest run <path>\n```\n',
          })

          const skillsShots = shootInto({ directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'skills', 'artifacts') })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${name}-${viewport.name}.png`)
            const shootSkills = (name: string) => skillsShots(page, `${name}-${viewport.name}.png`)

            // Skills is its own panel: open it through the layout's own command.
            yield* openPanel({ page, kind: 'skills' })
            yield* attach(page, '#skills-panel')
            yield* attach(page, '[data-skill-list]')
            yield* read(page, '[data-skill="repo-map"]', 'project')
            yield* read(page, '[data-skill="tdd"]', 'installed')
            yield* shootSkills('skills-01-list')
            if (phone(viewport)) yield* seeTouchTarget(page, '[data-action="find-importable"]', true)

            // The row opens the drawer: `skills.get` returns the SKILL.md body, which it renders as Markdown.
            yield* clickSelector(page, '[data-skill-open="tdd"]')
            yield* attach(page, '[data-skill-detail="tdd"]')
            yield* read(page, '[data-skill-detail="tdd"] [data-markdown-heading="1"]', 'Red first')
            yield* read(page, '[data-skill-detail="tdd"]', 'Run the failing test first, then make it pass.')
            yield* shootSkills('skills-02-detail')
            if (phone(viewport)) yield* Effect.forEach(skillsActions, selector => seeTouchTarget(page, selector), { discard: true })

            // A file of the skill reads in the same drawer, rendered, with no thread open and no Files panel.
            yield* clickSelector(page, '[data-skill-file="references/checklist.md"]')
            yield* read(page, '[data-skill-detail="tdd"] [data-markdown-heading="1"]', 'Before you commit')
            yield* shootSkills('skills-05-file')
            yield* clickSelector(page, '[data-skill-close="tdd"]')

            if (viewport.name === 'desktop') {
              // Import: the other harness's folder is `new`, the copy lands in <home>/skills and both rows read again.
              yield* clickSelector(page, '[data-action="find-importable"]')
              yield* attach(page, '[data-import="claude:imported"]')
              yield* read(page, '[data-import="claude:imported"]', 'new')
              yield* shoot('skills-03-import')
              yield* clickSelector(page, '[data-import="claude:imported"] [data-import-action="import"]')
              // An imported skill's badge names the pack its import made (`import:claude`).
              yield* read(page, '[data-skill="imported"] [data-origin="installed"]', 'import:claude')
              yield* read(page, '[data-import="claude:imported"]', 'installed')

              // Remove lives in the drawer: it asks first, then the folder is gone from the list.
              yield* clickSelector(page, '[data-skill-open="imported"]')
              yield* clickSelector(page, '[data-skill-drawer="imported"] [data-skill-action="remove"]')
              yield* attach(page, '#page-dialog')
              yield* read(page, '#page-dialog', 'Remove this skill?')
              yield* shoot('skills-04-confirm')
              yield* clickSelector(page, '#page-dialog-confirm')
              yield* detach(page, '[data-skill="imported"]')
            }

            // Memory is its own panel too: `memory.list` first, then the form's `memory.note`, the ranked `memory.search`
            // and Archive.
            yield* openPanel({ page, kind: 'memory' })
            yield* attach(page, '#memory-panel')
            yield* attach(page, '[data-memory-empty]')
            if (phone(viewport)) yield* Effect.forEach(memoryActions, selector => seeTouchTarget(page, selector), { discard: true })
            yield* shoot('memory-01-empty')
            yield* fill(page, '#memory-text', 'Use pnpm, not npm, in this repository.')
            yield* clickSelector(page, '[data-memory-form] [data-choice="feedback"]')
            yield* clickSelector(page, '[data-memory-form] [data-action="add"]')
            yield* attach(page, '[data-note-list]')
            yield* read(page, '[data-note-kind="feedback"]', 'feedback')
            yield* read(page, '[data-note]', 'Use pnpm, not npm, in this repository.')
            yield* shoot('memory-02-note')

            if (viewport.name === 'desktop') {
              // The search's hit says its score, and Show newest goes back to the list's order.
              yield* fill(page, '#memory-search', 'pnpm')
              yield* clickSelector(page, '[data-action="search"]')
              yield* attach(page, '[data-search-hit]')
              const score = yield* Effect.promise(() => page.locator('[data-search-hit]').first().getAttribute('data-search-score'))
              assert.isNotNull(score, 'a search hit carries its score')
              yield* shoot('memory-03-search')
              yield* clickSelector(page, '[data-action="newest"]')
              yield* attach(page, '[data-note-list]')
              yield* detach(page, '[data-search-hit]')
            }

            // Archive needs no confirmation: the note moves to Archived, the notice offers Undo, and both viewports leave
            // no active note behind (the archived one stays findable, never deleted).
            yield* clickSelector(page, '[data-note] [data-note-action="archive"]')
            yield* detach(page, '[data-note]')
            yield* attach(page, '[data-action="undo-archive"]')
            yield* shoot('memory-04-archived')
            yield* clickSelector(page, '[data-view-tab="archived"]')
            yield* attach(page, '[data-archived-list] [data-note-archived]')
            yield* clickSelector(page, '[data-view-tab="notes"]')
            yield* attach(page, '[data-memory-empty]')

            // Instructions is its own panel: `runtime.info`'s project, then `instructions.resolve` in it, outermost first.
            yield* openPanel({ page, kind: 'instructions' })
            yield* attach(page, '#instructions-panel')
            yield* attach(page, '[data-instruction-list]')
            yield* read(page, '[data-instruction="1"]', 'global')
            yield* read(page, '[data-instruction="2"]', 'project')
            yield* read(page, '[data-instruction-path]', 'AGENTS.md')
            const root = yield* Effect.promise(() => page.locator('[data-workspace-root]').first().getAttribute('data-workspace-root'))
            assert.strictEqual(root, project)
            yield* shoot('instructions-01-order')
            if (phone(viewport)) yield* Effect.forEach(instructionsActions, selector => seeTouchTarget(page, selector), { discard: true })

            // Past sessions: the archive of another harness, enabled and indexed through the app's own operations, then
            // searched, opened and imported from the section. The same server serves both viewports, so one index is
            // enough and the second viewport reads what the first one already prepared.
            if (viewport.name === 'desktop') {
              yield* callOperation(page, 'sessions.enable', { source: 'claude', enabled: true })
              yield* callOperation(page, 'sessions.index', {})
            }
            yield* openPanel({ page, kind: 'past-sessions' })
            yield* attach(page, '#past-sessions-empty')
            yield* shoot('past-sessions-01-empty')
            yield* fill(page, '#past-sessions-search', 'checkout')
            yield* clickSelector(page, '[data-action="search"]')
            yield* attach(page, '[data-session-hit="claude:fixture-1"]')
            yield* read(page, '[data-session-title="claude:fixture-1"]', 'Flaky checkout on CI')
            yield* shoot('past-sessions-02-hits')
            yield* clickSelector(page, '[data-session-open="claude:fixture-1"]')
            yield* attach(page, '[data-session-detail="claude:fixture-1"]')
            yield* read(page, '[data-session-detail="claude:fixture-1"]', 'why does the checkout test fail only on CI?')
            yield* read(page, '[data-session-detail="claude:fixture-1"]', 'A fixed seed would tell you.')
            yield* seeReadableHit(page, 'claude:fixture-1')
            yield* shoot('past-sessions-03-detail')
            if (phone(viewport)) yield* Effect.forEach(pastSessionsActions, selector => seeTouchTarget(page, selector), { discard: true })
            // Import is the one write the section has, and it asks first: the thread is made only once confirmed.
            yield* clickSelector(page, '[data-session-action="import"]')
            yield* attach(page, '#page-dialog')
            yield* shoot('past-sessions-04-confirm')
            yield* clickSelector(page, '#page-dialog-confirm')
            yield* read(page, '#past-sessions-notice', 'as a thread. It is in the thread list.')
            yield* shoot('past-sessions-05-imported')
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: the Skills tab mounts, reads and writes its own state')
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, writes real skill folders, saves and forgets real notes
      // through the page, and drives two viewports: measured ~40 s.
      120_000,
    )
  })
})
