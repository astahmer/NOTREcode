import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { Config, Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stdio } from 'effect'
import { builtinOperations } from '../../../apps/cli/src/exposed/builtin-operations.gen.ts'
import { exposedPlan } from '../../../apps/cli/src/exposed/plan.ts'
import { captureStyle, installCaptureClock, settledForCapture, steadyCapture } from '../../../apps/web/test/capture-steady.ts'
import { writeScreenshotReported } from '@notrecode/web-testing'
import { CaptureFreshness } from '../../../tooling/capture-freshness/freshness.ts'
import { Features, generatedPath } from '../features/check.ts'
import { decodeFile, GeneratedEvidence, type UiTarget } from '../features/schema.ts'
import { notre, scrub, viewports, waitConnected, type ViewportName } from '../scratch/drive.ts'
import { Scratch, type ScratchState } from '../scratch/instance.ts'
import { type Catalog, type Plan, ProofInputs, ProofPlans, type RecordingPlan } from './plan.ts'

/**
 * `node --run proofs:generate`: evidence for every user-visible surface that has none (golden rule 9), derived from data
 * the repository already has — the exposed-operation table, the UI the plugins contribute, the TUI snapshots the tests
 * keep — on one scratch instance with the scripted model. See verification/README.md (Generated evidence).
 */

const usage = `node verification/src/proofs/main.ts [generate] [flags]

  generate (default)    boot one scratch instance, record each owed operation (\`notre <cmd> --help\`, then one safe
                        read-only invocation), capture each owed panel kind and Settings section at 1280 and 390,
                        derive the TUI snapshot pairs, write verification/features/generated.json, tear down
    --only <cli|web|tui>  only that part (repeatable); the other parts of the index keep what is on disk
    --group panel:<plugin>  retake only that plugin's captures (repeatable, implies --only web), the group
                          \`node --run captures:check\` names; every other picture, stamp and index row stays
    --list                print the plan, start nothing
    --check               recompute the index from the files on disk and fail when generated.json differs

Captures are written only with NOTRECODE_SCREENSHOTS=1. What may run beyond read-only queries with no required input is
declared in verification/src/proofs/inputs.json.`

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

class ProofsFailed extends Schema.TaggedError<ProofsFailed>()('ProofsFailed', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

type Part = 'cli' | 'web' | 'tui'

interface Parsed {
  readonly parts: ReadonlySet<Part>
  readonly list: boolean
  readonly check: boolean
  readonly groups: ReadonlySet<string>
}

const parse = Effect.fn('proofs parse')(function* (args: ReadonlyArray<string>) {
  const parts = new Set<Part>()
  let list = false
  let check = false
  const groups = new Set<string>()
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? ''
    if (arg === 'generate') continue
    if (arg === '--list') list = true
    else if (arg === '--check') check = true
    // `remote-test.sh` appends the worker count it gives vitest; the generator runs one instance and ignores it.
    else if (arg.startsWith('--maxWorkers')) continue
    else if (arg === '--only') {
      const value = args[++index]
      if (value !== 'cli' && value !== 'web' && value !== 'tui')
        return yield* new UsageError({ message: `--only takes cli, web or tui, not ${value ?? '(nothing)'}`, hint: usage })
      parts.add(value)
    } else if (arg === '--group') {
      const value = args[++index]
      if (value === undefined || !/^panel:[\w.-]+$/u.test(value))
        return yield* new UsageError({ message: `--group takes panel:<plugin>, as captures:check names it, not ${value ?? '(nothing)'}`, hint: usage })
      groups.add(value)
    } else return yield* new UsageError({ message: `unknown argument ${arg}`, hint: usage })
  }
  if (groups.size > 0 && [...parts].some(part => part !== 'web'))
    return yield* new UsageError({ message: '--group retakes web captures only: drop --only cli and --only tui', hint: usage })

  if (groups.size > 0) return { parts: new Set<Part>(['web']), list, check, groups } satisfies Parsed
  return { parts: parts.size === 0 ? new Set<Part>(['cli', 'web', 'tui']) : parts, list, check, groups } satisfies Parsed
})

const repoRoot = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
})

const snapshotDirectory = 'apps/tui/test/__screens__'
const pluginSnapshotDirectory = (plugin: string) => `plugins/${plugin}/test/__screens__`

const loadCatalogs = Effect.fn('proofs catalogs')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const catalogs: Array<Catalog> = []
  for (const file of yield* Features.catalogs(root)) {
    const decoded = yield* Effect.result(decodeFile(yield* fs.readFileString(file)))
    if (decoded._tag === 'Success') catalogs.push({ plugin: decoded.success.plugin, features: decoded.success.features })
  }

  return catalogs
})

/** Operation id → its command words: the generated path, else the hand-written command that stands in for it. */
const commandPaths = () => {
  const paths = new Map<string, { readonly path: ReadonlyArray<string>; readonly generated: boolean }>()
  for (const command of exposedPlan.placed({ operations: builtinOperations })) paths.set(command.exposed.operation, { path: command.path, generated: true })
  for (const override of exposedPlan.overrides({ operations: builtinOperations }))
    if (override.by !== null && override.by !== '' && !paths.has(override.operation))
      paths.set(override.operation, { path: override.by.split(' '), generated: false })
  return paths
}

const readIndex = Effect.fn('proofs read index')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(root, ...generatedPath)).pipe(Effect.option)
  const none: ReadonlyArray<UiTarget> = []
  if (Option.isNone(text)) return { text: '', targets: none }
  const decoded = yield* Effect.result(GeneratedEvidence.decodeIndex(text.value))

  return { text: text.value, targets: decoded._tag === 'Success' ? decoded.success.targets : [] }
})

/** Writes a file only when its content changed: a refresh that changed nothing leaves the checkout clean. */
const writeIfChanged = Effect.fn('proofs write')(function* (options: { readonly file: string; readonly text: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const before = yield* fs.readFileString(options.file).pipe(Effect.option)
  if (Option.isSome(before) && before.value === options.text) return false
  yield* fs.makeDirectory(path.dirname(options.file), { recursive: true })
  yield* fs.writeFileString(options.file, options.text)

  return true
})

/** Run-to-run noise the scratch scrub leaves: durations, relative times and process ids. */
const steady = (text: string) =>
  text
    .replace(/\b\d+(?:\.\d+)? ?(?:ms|µs)\b/gu, '<n> ms')
    .replace(/\b\d+ ?(?:s|m|h|d) ago\b/gu, '<ago>')
    .replace(/\bpid \d+\b/gu, 'pid <pid>')

const quoted = (args: ReadonlyArray<string>) => args.map(arg => (/^[\w./:@=-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(' ')

/** One operation's recording: its help, then its invocation when the plan has a safe one. */
const record = Effect.fn('proofs record')(function* (options: { readonly root: string; readonly state: ScratchState; readonly plan: RecordingPlan }) {
  const path = yield* Path.Path
  const calls = [[...options.plan.path, '--help'], ...(options.plan.invoke === undefined ? [] : [[...options.plan.path, ...options.plan.invoke]])]
  const entries: Array<string> = [`# ${options.plan.operation}: generated by \`node --run proofs:generate\` on a scratch home (scripted model)`, '']
  for (const args of calls) {
    const recorded = yield* notre({ state: options.state, args })
    entries.push(`$ notre ${quoted(args)}`, steady(scrub(options.state, recorded.output)), `[exit ${recorded.exitCode}]`, '')
  }
  const changed = yield* writeIfChanged({ file: path.join(options.root, options.plan.file), text: `${entries.join('\n').trimEnd()}\n` })
  yield* Console.log(`${changed ? '✓ wrote' : '· same'} ${options.plan.file}`)
})

const UiRows = Schema.Array(Schema.Unknown)
const PanelRow = Schema.Struct({
  _tag: Schema.Literal('PanelKind'),
  plugin: Schema.String,
  id: Schema.String,
  title: Schema.String,
  params: Schema.optionalKey(Schema.Array(Schema.String)),
})
const SectionRow = Schema.Struct({
  _tag: Schema.Literal('SettingsSection'),
  plugin: Schema.String,
  id: Schema.String,
  title: Schema.String,
  opens: Schema.optionalKey(Schema.String),
})

/** The panel kinds and Settings sections the scratch instance's plugins contribute, read through `notre ui contributions`. */
const discoverTargets = Effect.fn('proofs discover')(function* (state: ScratchState) {
  const recorded = yield* notre({ state, args: ['ui', 'contributions', '--json'] })
  const rows = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(UiRows))(recorded.output).pipe(
    Effect.mapError(
      error => new ProofsFailed({ message: `notre ui contributions --json did not print a list: ${error.message}`, hint: recorded.output.slice(0, 400) }),
    ),
  )

  const targets: Array<UiTarget> = []
  for (const row of rows) {
    const panel = Schema.decodeUnknownOption(PanelRow)(row)
    if (Option.isSome(panel)) {
      const params = panel.value.params ?? []
      // A kind whose params name more than a thread opens only from a caller that fills them: nothing to derive.
      if (params.every(param => param === 'threadId'))
        targets.push({ kind: 'panel', plugin: panel.value.plugin, id: panel.value.id, title: panel.value.title, threadView: params.includes('threadId') })
      continue
    }
    const section = Schema.decodeUnknownOption(SectionRow)(row)
    if (Option.isSome(section) && section.value.opens === undefined)
      targets.push({ kind: 'settings', plugin: section.value.plugin, id: section.value.id, title: section.value.title, threadView: false })
  }
  return targets
})

const modKey = 'ControlOrMeta'

/** Opens one target on a connected page: a panel through its palette row, a Settings section through its deep link. */
const openTarget = async (options: { readonly page: Page; readonly base: string; readonly target: UiTarget; readonly thread: string }) => {
  const { page, target } = options
  if (target.kind === 'settings') {
    await page.goto(`${options.base}/?settings=${encodeURIComponent(`plugin:${target.id}`)}`)
    return `[data-settings-section-panel="plugin:${target.id}"]`
  }
  await page.goto(target.threadView ? `${options.base}/?thread=${options.thread}` : `${options.base}/`)
  return `action:panel.open:${target.id}`
}

/**
 * Waits until nothing in the page still says it is loading: the panel body, the network, then the page's own reads.
 * Answers what kept the page from going quiet, if anything.
 */
const settled = async (page: Page) => {
  await page.waitForFunction(() => document.querySelector('[data-wb-body-loading]') === null, undefined, { timeout: 30_000 })
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined)
  return settledForCapture(page)
}

/** One capture of one target at one viewport; the failure names the target and leaves no file in the artifacts. */
const captureOne = (options: {
  readonly browser: Awaited<ReturnType<typeof chromium.launch>>
  readonly state: ScratchState
  readonly target: UiTarget
  readonly thread: string
  readonly viewport: ViewportName
  readonly failed: string
}) =>
  Effect.tryPromise({
    try: async () => {
      const size = viewports[options.viewport]
      const page = await options.browser.newPage({
        viewport: { width: size.width, height: size.height },
        reducedMotion: 'reduce',
        hasTouch: size.touch,
        isMobile: size.touch,
        colorScheme: 'dark',
      })
      try {
        await installCaptureClock(page)
        const opened = await openTarget({ page, base: options.state.url, target: options.target, thread: options.thread })
        await Effect.runPromise(waitConnected({ page, file: options.failed, log: options.state.log }))
        if (options.target.kind === 'settings') {
          const section = page.locator(opened).first()
          // A phone opens Settings on its list of sections, and a section the link does not reach lands on General: tap
          // its row, the way a person reaches it.
          const reached = await section.waitFor({ state: 'visible', timeout: 5_000 }).then(
            () => true,
            () => false,
          )
          if (!reached) await page.getByText(options.target.title, { exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 })
          await section.waitFor({ state: 'visible', timeout: 30_000 })
        } else {
          await page.keyboard.press(`${modKey}+k`)
          await page.locator('#palette-input').waitFor({ state: 'visible', timeout: 20_000 })
          await page.locator('#palette-input').fill(options.target.title)
          const keyed = page.locator(`#palette-list [data-value="${opened}"]`).first()
          const listed = await keyed
            .waitFor({ state: 'visible', timeout: 5_000 })
            .then(() => true)
            .catch(() => false)
          // A plugin's own page command can claim a kind's row, and then the
          // shell's generic `panel.open` lists nothing for it: the row that names the panel is the one that opens it, so
          // the title this capture already typed is the fallback (exact, so a longer label never stands in for it).
          const row = listed
            ? keyed
            : page
                .locator('#palette-list [role="option"]')
                .filter({ hasText: new RegExp(`^${options.target.title.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u') })
                .first()
          await row.waitFor({ state: 'visible', timeout: 20_000 })
          await row.click()
          await page.locator('#palette-input').waitFor({ state: 'detached', timeout: 10_000 })
          await page.waitForURL(url => url.searchParams.get('view') === options.target.id, { timeout: 20_000 })
        }
        const unsettled = await settled(page)
        // A capture of a page that never went quiet may differ on the next run: the log names what kept it busy.
        if (unsettled !== undefined)
          await Effect.runPromise(Console.log(`· ${options.viewport} ${options.target.kind}:${options.target.id} never went quiet: ${unsettled}`))
        // Two runs a minute apart rewrote most pictures for their ages, durations and run ids: those read the same on both.
        await steadyCapture(page, [[options.state.dir, '<scratch>']])
        return await page.screenshot({ animations: 'disabled', caret: 'hide', style: captureStyle })
      } catch (error) {
        await page.screenshot({ path: options.failed, fullPage: true }).catch(() => undefined)
        throw error
      } finally {
        await page.close()
      }
    },
    catch: error =>
      new ProofsFailed({
        message: `${options.viewport} capture of ${options.target.kind}:${options.target.id} failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
        hint: `Look at ${options.failed}.`,
      }),
  })

/** Both viewports of every planned target; a target that fails on either keeps no new file, and the run goes on. */
const captureAll = Effect.fn('proofs capture')(function* (options: {
  readonly root: string
  readonly state: ScratchState
  readonly plan: Plan
  readonly thread: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const browser = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => chromium.launch(),
      catch: error => new ProofsFailed({ message: `Chromium did not start: ${String(error)}`, hint: 'Run `pnpm exec playwright install chromium`.' }),
    }),
    opened => Effect.promise(() => opened.close()),
  )
  const failures: Array<string> = []
  const failedPlugins = new Set<string>()
  for (const capture of options.plan.captures) {
    const shots = yield* Effect.result(
      Effect.forEach(['desktop', 'phone'] as const, viewport =>
        captureOne({
          browser,
          state: options.state,
          target: capture.target,
          thread: options.thread,
          viewport,
          failed: path.join(options.state.evidence, `${capture.target.kind}-${capture.target.id}-${viewport}-failed.png`),
        }),
      ),
    )
    if (shots._tag === 'Failure') {
      failedPlugins.add(capture.target.plugin)
      failures.push(`${shots.failure.message} → ${shots.failure.hint}`)
      yield* Console.log(`✗ ${shots.failure.message}`)
      continue
    }
    const [desktop, phone] = shots.success
    yield* fs.makeDirectory(path.dirname(path.join(options.root, capture.desktop)), { recursive: true })
    yield* writeScreenshotReported({ file: path.join(options.root, capture.desktop), bytes: desktop ?? new Uint8Array() })
    yield* writeScreenshotReported({ file: path.join(options.root, capture.phone), bytes: phone ?? new Uint8Array() })
    yield* Console.log(`✓ ${capture.target.kind}:${capture.target.id}`)
  }
  // The plugins whose every picture was just retaken from the UI on disk: the stamp `captures:check` compares against.
  const retaken = [...new Set(options.plan.captures.map(capture => capture.target.plugin))].filter(plugin => !failedPlugins.has(plugin))
  yield* CaptureFreshness.stamp({ root: options.root, kind: 'panel', plugins: retaken })

  return failures
}, Effect.scoped)

/** The scratch thread a thread-scoped panel opens on: one scripted turn, so the view has a real timeline to show. */
const scratchThread = Effect.fn('proofs thread')(function* (state: ScratchState) {
  const created = yield* notre({ state, args: ['chat', 'new', 'proofs: a scripted turn for thread-scoped views', '--yes', '--json'] })
  const id = /"threadId": ?"([^"]+)"/u.exec(created.output)?.[1]
  if (id === undefined) return yield* new ProofsFailed({ message: 'notre chat new --json named no thread', hint: created.output.slice(0, 400) })

  return id
})

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* repoRoot
  const parsed = yield* parse(yield* (yield* Stdio.Stdio).args)
  const catalogs = yield* loadCatalogs(root)
  const inputs = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProofInputs))(
    yield* fs.readFileString(path.join(root, 'verification', 'src', 'proofs', 'inputs.json')),
  )
  const snapshots = yield* fs.readDirectory(path.join(root, snapshotDirectory)).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const snapshotDirectories: Record<string, string> = {}
  const snapshotsIn = new Map<string, ReadonlyArray<string>>([[snapshotDirectory, snapshots]])
  for (const plugin of new Set(catalogs.map(catalog => catalog.plugin))) {
    const directory = pluginSnapshotDirectory(plugin)
    if (!(yield* fs.exists(path.join(root, directory)).pipe(Effect.orElseSucceed(() => false)))) continue
    const names = yield* fs.readDirectory(path.join(root, directory)).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    if (names.length === 0) continue
    snapshotDirectories[plugin] = directory
    snapshotsIn.set(directory, names)
  }
  const existing = yield* readIndex(root)
  const planWith = (targets: ReadonlyArray<UiTarget>) =>
    ProofPlans.plan({
      catalogs,
      operations: builtinOperations,
      paths: commandPaths(),
      targets,
      snapshots,
      snapshotDirectory,
      snapshotDirectories,
      snapshotsIn,
      inputs,
    })
  /** The index over the files on disk now: every file the plan names is checked once. */
  const indexText = Effect.fn('proofs index')(function* (plan: Plan, targets: ReadonlyArray<UiTarget>) {
    const named = [
      ...plan.recordings.map(each => each.file),
      ...plan.captures.flatMap(each => [each.desktop, each.phone]).flatMap(file => [file, file.replace(/\.webp$/u, '.png')]),
      ...Object.values(plan.tui).flatMap(each => each.files),
    ]
    const present = new Set<string>()
    for (const file of named) if (yield* fs.exists(path.join(root, file)).pipe(Effect.orElseSucceed(() => false))) present.add(file)

    return `${JSON.stringify(ProofPlans.index({ catalogs, plan, targets, exists: file => present.has(file) }), null, 2)}\n`
  })

  if (parsed.check) {
    const expected = yield* indexText(planWith(existing.targets), existing.targets)
    if (expected === existing.text) return yield* Console.log(`✓ ${generatedPath.join('/')} matches the catalogs and the files on disk`)
    return yield* new ProofsFailed({
      message: `${generatedPath.join('/')} is stale: a feature, an operation or a generated file changed since the last run`,
      hint: 'Run `node --run proofs:generate` (captures need NOTRECODE_SCREENSHOTS=1), then commit the index with its files.',
    })
  }

  if (parsed.list) {
    const full = planWith(existing.targets)
    const plan = parsed.groups.size === 0 ? full : ProofPlans.only({ plan: full, groups: parsed.groups })
    for (const recording of plan.recordings)
      yield* Console.log(
        `cli  ${recording.operation}\tnotre ${recording.path.join(' ')}${recording.invoke === undefined ? '' : ` + run ${quoted(recording.invoke)}`}`,
      )
    for (const capture of plan.captures) yield* Console.log(`web  ${capture.target.kind}:${capture.target.id}\t${capture.desktop}`)
    for (const [feature, pair] of Object.entries(plan.tui)) yield* Console.log(`tui  ${feature}\t${pair.files.join(' ')}`)
    return yield* Console.log(
      `${plan.recordings.length} recordings, ${plan.captures.length} captures (targets from the last run), ${Object.keys(plan.tui).length} TUI pairs`,
    )
  }

  const web = parsed.parts.has('web')
  if (web && (yield* Config.String('NOTRECODE_SCREENSHOTS').pipe(Config.withDefault(''))) !== '1')
    return yield* new UsageError({
      message: 'captures are written only with NOTRECODE_SCREENSHOTS=1',
      hint: 'Run `NOTRECODE_SCREENSHOTS=1 node --run proofs:generate`, or pass `--only cli --only tui`.',
    })
  const needsInstance = web || parsed.parts.has('cli')
  const failures: Array<string> = []
  let targets = existing.targets
  if (needsInstance)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const state = yield* Effect.acquireRelease(Scratch.up({ evidence: undefined, readyTimeoutMs: 180_000, turns: undefined }), started =>
          Scratch.down({ dir: started.dir, dryRun: false }).pipe(Effect.ignore),
        )
        if (web) {
          const discovered = yield* discoverTargets(state)
          const undrawn = ProofPlans.undrawnGroups({ existing: existing.targets, discovered, groups: parsed.groups })
          if (undrawn.unknown.length > 0)
            return yield* new ProofsFailed({
              message: `${undrawn.unknown.join(', ')} names no panel or Settings section this instance draws`,
              hint: 'Run `node --run captures:check` for the groups it names, or `node --run proofs:generate -- --list`.',
            })
          if (undrawn.retired.length > 0) {
            const pictures = ProofPlans.retiredCaptures({ existing: existing.targets, discovered, retired: undrawn.retired })
            yield* Effect.forEach(pictures, file => fs.remove(path.join(root, file), { force: true }), { discard: true })
            yield* CaptureFreshness.forget({ root, kind: 'panel', plugins: undrawn.retired.map(group => group.replace(/^panel:/u, '')) })
            yield* Console.log(`retired ${undrawn.retired.join(', ')}: this instance draws none of their targets (${pictures.length} picture(s) removed)`)
          }
          targets = parsed.groups.size === 0 ? discovered : ProofPlans.targetsWith({ existing: existing.targets, discovered, groups: parsed.groups })
        }
        const plan = planWith(targets)
        if (parsed.parts.has('cli')) yield* Effect.forEach(plan.recordings, recording => record({ root, state, plan: recording }), { discard: true })
        const captured = parsed.groups.size === 0 ? plan : ProofPlans.only({ plan, groups: parsed.groups })
        if (web) failures.push(...(yield* captureAll({ root, state, plan: captured, thread: yield* scratchThread(state) })))
      }),
    )
  const changed = yield* writeIfChanged({ file: path.join(root, ...generatedPath), text: yield* indexText(planWith(targets), targets) })
  yield* Console.log(`${changed ? '✓ wrote' : '· same'} ${generatedPath.join('/')}`)
  if (failures.length > 0)
    return yield* new ProofsFailed({ message: `${failures.length} capture(s) failed; their features stay uncovered`, hint: failures.join('\n') })
}).pipe(Effect.tapError(error => Console.error(`${error.message}\n→ ${'hint' in error ? error.hint : ''}`)))

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
