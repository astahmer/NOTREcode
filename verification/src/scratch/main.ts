import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { loadSharp } from '../../../plugins/artifacts/src/image.ts'
import { Host } from '@notrecode/host'
import { Console, Effect, FileSystem, Option, Path, Redacted, Schema, Stdio } from 'effect'
import { decodeFile } from '../features/schema.ts'
import { notre, type Recording, scrub, shoot, type ShootSource, type ViewportName, viewports } from './drive.ts'
import { FeatureMap, FeatureMapDrift } from './feature-map.ts'
import { defaultLeaseMs, Scratch, ScratchFailure, type ScratchState } from './instance.ts'
import type { PageConnection } from './page-meta.ts'
import { Registry } from './registry.ts'
import { Remote, type RemoteTarget } from './remote.ts'
import { parse, type Parsed, splitFeature, UsageError, usage } from './usage.ts'
import { printRecordedTraffic, recordTraffic } from '../traffic/capture.ts'

const dirOf = Effect.fn('dir of')(function* (parsed: Parsed) {
  const given = parsed.flags.get('--dir') ?? (yield* (yield* Host).env)['NOTRECODE_VERIFY_DIR']
  if (given === undefined || given === '')
    return yield* new UsageError({
      message: 'which scratch instance? pass --dir',
      hint: 'Use the --dir that `up` printed, or export NOTRECODE_VERIFY_DIR=<dir>.',
    })

  return given
})

const readyTimeoutOf = (parsed: Parsed) => Number.parseInt(parsed.flags.get('--ready-timeout-ms') ?? '180000', 10)

/** `--name <positive integer>`, or a usage error naming the flag. */
const positiveOf = Effect.fn('scratch positive flag')(function* (parsed: Parsed, name: string) {
  const raw = parsed.flags.get(name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) return yield* new UsageError({ message: `${name} ${raw} is not a positive whole number`, hint: usage })

  return value
})

/** What `up` hands `Scratch.up` from its flags: the same for `up` and `smoke`. */
const upOptions = Effect.fn('scratch up options')(function* (parsed: Parsed) {
  const leaseMinutes = yield* positiveOf(parsed, '--lease-minutes')

  return {
    evidence: parsed.flags.get('--evidence'),
    readyTimeoutMs: readyTimeoutOf(parsed),
    turns: parsed.flags.get('--turns'),
    passEnv: parsed.flags.get('--pass-env'),
    config: parsed.configs,
    owner: yield* positiveOf(parsed, '--owner'),
    leaseMs: leaseMinutes === undefined ? undefined : leaseMinutes * 60_000,
    project: parsed.flags.get('--project'),
    host: parsed.flags.get('--host'),
  }
})

/** `gc`, and the sweep every `up` runs first: one line per abandoned instance, what was done and why. */
const runGc = Effect.fn('scratch gc report')(function* (options: {
  readonly tmp: string | undefined
  readonly dryRun: boolean
  readonly json: boolean
  readonly beforeUp: boolean
}) {
  const found = yield* Scratch.gc({ tmp: options.tmp, dryRun: options.dryRun })
  if (options.json) return yield* Console.log(JSON.stringify(found))
  // Before `up`, the sweep reports on stderr: stdout stays the instance `up` started.
  const print = options.beforeUp ? Console.error : Console.log
  if (found.length === 0) return options.beforeUp ? undefined : yield* print('✓ nothing to reap: every scratch instance has a live owner and lease')
  for (const entry of found)
    yield* print(
      options.dryRun
        ? `would reap ${entry.dir}: ${entry.reason} (process group ${entry.devPid})`
        : entry.reaped
          ? `✓ reaped ${entry.dir}: ${entry.reason}; stopped process group ${entry.devPid}, removed the directory`
          : `✗ kept ${entry.dir}: ${entry.reason}, but ${entry.problem}`,
    )
})

/** A local scratch instance a command names, its lease renewed: an agent still driving it keeps it alive. */
const usedState = Effect.fn('scratch used state')(function* (parsed: Parsed) {
  const state = yield* Scratch.readState(yield* dirOf(parsed))
  yield* Scratch.renew({ dir: state.dir })

  return state
})

const viewportsOf = Effect.fn('viewports of')(function* (parsed: Parsed) {
  const wanted = parsed.flags.get('--viewport') ?? 'both'
  if (wanted === 'both') return ['desktop', 'phone'] satisfies ReadonlyArray<ViewportName>
  const known = Object.keys(viewports).find(name => name === wanted)
  if (known === 'desktop' || known === 'phone') return [known] satisfies ReadonlyArray<ViewportName>
  return yield* new UsageError({ message: `--viewport ${wanted} is not desktop, phone or both`, hint: usage })
})
/**
 * `map --check` and `map --fix`: the feature map against the registry. `--fix` writes the map's registry columns (the
 * operations cell of every row, plus a TODO row for a namespace nobody mapped) and then checks what it wrote, so a
 * conflicted map is regenerated from source instead of merged by hand.
 */
const runMap = Effect.fn('map run')(function* (parsed: Parsed) {
  const fix = parsed.switches.has('--fix')
  if (!fix && !parsed.switches.has('--check')) return yield* new UsageError({ message: 'map needs --check or --fix', hint: usage })
  const fs = yield* FileSystem.FileSystem
  const layout = yield* Scratch.layout
  const file = parsed.flags.get('--map') ?? layout.featureMap
  const text = yield* fs
    .readFileString(file)
    .pipe(Effect.mapError(() => new ScratchFailure({ message: `${file} is missing`, hint: 'Restore the skill reference, or pass --map <file>.' })))
  const registryFile = parsed.flags.get('--registry')
  const registryOut = parsed.flags.get('--registry-out')
  // Cached only on the plain run: a saved listing is the caller's input, and --registry-out writes on every run.
  const cacheable = registryFile === undefined && registryOut === undefined
  const operations = cacheable
    ? yield* Registry.operationsCached({ root: layout.root, noCache: parsed.switches.has('--no-cache') })
    : registryFile === undefined
      ? yield* Registry.operations()
      : yield* Registry.fromFile(registryFile)
  if (registryOut !== undefined)
    yield* fs
      .writeFileString(registryOut, `${JSON.stringify(operations.map(id => ({ id })))}\n`)
      .pipe(Effect.mapError(error => new ScratchFailure({ message: `could not write ${registryOut}: ${error.message}`, hint: 'Check --registry-out.' })))
  const fixed = fix ? FeatureMap.fix({ text, operations }) : undefined
  if (fixed !== undefined && fixed.text !== text)
    yield* fs
      .writeFileString(file, fixed.text)
      .pipe(Effect.mapError(error => new ScratchFailure({ message: `could not write ${file}: ${error.message}`, hint: 'Check --map.' })))
  if (fixed !== undefined)
    yield* Console.log(
      `map --fix: ${fixed.rewritten.length} operations cell(s) from the registry${fixed.rewritten.length > 0 ? ` (${fixed.rewritten.join(', ')})` : ''}, ${fixed.appended.length} staged row(s)${fixed.appended.length > 0 ? ` (${fixed.appended.join(', ')})` : ''}; ${fixed.text === text ? 'no change' : `wrote ${file}`}`,
    )
  const current = fixed?.text ?? text
  const parsedMap = FeatureMap.parse(current)
  const findings = [
    ...parsedMap.findings,
    ...FeatureMap.todo(current),
    ...FeatureMap.compare({ rows: parsedMap.rows, operations }),
    ...(yield* FeatureMap.evidence({ rows: parsedMap.rows, repoRoot: layout.root })),
  ]
  if (findings.length > 0)
    return yield* new FeatureMapDrift({
      message: `the feature map drifted from the operation registry (${findings.length} finding(s)):\n${FeatureMap.render(findings)}`,
      hint: `Run \`node --run map -- --fix\` to write the registry columns, then fill the cells it leaves as TODO in ${file}.`,
    })
  yield* Console.log(`✓ feature map: ${parsedMap.rows.length} features cover all ${operations.length} registered operations; every evidence path resolves`)
})

const printState = (state: ScratchState, json: boolean) =>
  json
    ? Console.log(JSON.stringify({ dir: state.dir, url: state.url, wsUrl: state.wsUrl, home: state.home, evidence: state.evidence, devPid: state.devPid }))
    : Console.log(
        [
          `✓ scratch instance up (scripted model, no tokens)`,
          `  web       ${state.url}`,
          `  transport ${state.wsUrl}`,
          `  home      ${state.home}`,
          `  pid       ${state.devPid} (process group)`,
          `  evidence  ${state.evidence}`,
          '',
          `export NOTRECODE_VERIFY_DIR=${state.dir}`,
        ].join('\n'),
      )

const runDoctor = Effect.fn('doctor run')(function* (dir: string, json: boolean) {
  const report = yield* Scratch.doctor(dir)
  if (json) yield* Console.log(JSON.stringify(report.lines))
  else for (const line of report.lines) yield* Console.log(`${line.ok ? '✓' : '✗'} ${line.what}${line.ok ? '' : `\n  → ${line.fix}`}`)
  const failed = report.lines.filter(line => !line.ok)
  if (failed.length > 0) return yield* new ScratchFailure({ message: `doctor: ${failed.length} problem(s)`, hint: failed.map(line => line.fix).join(' ') })

  return report.state
})

/** What the smoke's finalizer reports: where the evidence went and the teardown verdict. */
interface SmokeRun {
  evidence: string | undefined
  teardown: string
}

/**
 * The turns the smoke scripts for the sealed model: a `shell_run` tool call, the reply after its result, and one spare
 * turn so an extra model call is not "script exhausted". The default replies are text only, so a turn that draws a tool
 * row is what proves the tool path runs on a scratch home. Every `notre` process reads the script from its first turn, so
 * the resumed turn replays the tool call: `fs.write` would refuse the second pass (the run never read the file), a shell
 * command just runs again.
 */
const smokeTurns = [
  { toolCalls: [{ id: 'c1', name: 'shell_run', params: { command: "printf 'written by the scripted tool turn\\n' > tool.txt" } }] },
  { text: ['The scripted tool wrote tool.txt.'] },
  { text: ['Nothing left for the scripted model to do.'] },
]

/** The path a scripted tool call leaves in the scratch project, and its content: the tool path's one observable. */
const smokeFile = { name: 'tool.txt', content: 'written by the scripted tool turn\n' } as const

/** Installs the smoke's own script where the sealed model reads it, before any turn starts. */
const writeSmokeTurns = Effect.fn('smoke turns write')(function* (state: Pick<ScratchState, 'scriptFile'>) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(state.scriptFile, `${JSON.stringify(smokeTurns, null, 2)}\n`)
})

/** The `threadId` a `--json` CLI result carries, whatever the printer's spacing. */
const threadIdOf = (output: string) => /"threadId": ?"([^"]+)"/u.exec(output)?.[1]

/** The skill's own proof: one instance through its whole life, each step asserted, the transcript kept with the evidence. */
const smoke = (parsed: Parsed) => {
  const transcript: Array<string> = []
  const run: SmokeRun = { evidence: undefined, teardown: '✗ down: never reached (up failed)' }
  const step = (line: string) => Effect.sync(() => transcript.push(line)).pipe(Effect.andThen(Console.log(line)))
  const require = (condition: boolean, message: string, recording?: Recording) =>
    condition
      ? Effect.void
      : Effect.fail(new ScratchFailure({ message, hint: recording === undefined ? 'Read the transcript above.' : `Output:\n${recording.output}` }))
  const body = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* runGc({ tmp: undefined, dryRun: false, json: false, beforeUp: true })
    const state = yield* Effect.acquireRelease(Scratch.up(yield* upOptions(parsed)), started =>
      Scratch.down({ dir: started.dir, dryRun: false }).pipe(
        Effect.map(report => {
          run.teardown = `✓ down: process group stopped${report.killed ? ' (SIGKILL after 15 s)' : ' on SIGTERM'}, scratch dir removed, 0 processes name it`
        }),
        Effect.catch(error => Effect.sync(() => (run.teardown = `✗ down: ${error.message}`))),
      ),
    )
    run.evidence = state.evidence
    // After `up` (which owns the script file) and before any turn: `--turns` still wins, so a caller can script its own.
    if (parsed.flags.get('--turns') === undefined) yield* writeSmokeTurns(state)
    yield* step(scrub(state, `✓ up: web ${state.url}, transport ${state.wsUrl}, home ${state.home} (scripted model)`))
    const health = yield* Scratch.doctor(state.dir)
    for (const line of health.lines) yield* step(`${line.ok ? '✓' : '✗'} doctor: ${scrub(state, line.what).replace(/group \d+/u, 'group <pid>')}`)
    yield* require(health.lines.every(line => line.ok), 'doctor found a problem')

    const title = 'verify-notrecode smoke'
    const status = yield* notre({ state, args: ['status'] })
    yield* require(status.exitCode === 0 && status.output.includes(state.home), '`notre status` did not report the scratch home', status)
    yield* step('✓ cli: `notre status` reports the scratch home')
    const created = yield* notre({ state, args: ['threads', 'new', title] })
    yield* require(created.exitCode === 0 && created.output.includes(title), '`notre threads new` did not create the thread', created)
    yield* step(`✓ cli: \`notre threads new "${title}"\` created a thread`)
    const tool = yield* notre({ state, args: ['chat', 'new', 'scratch turn: write tool.txt', '--yes', '--json'] })
    yield* require(tool.exitCode === 0, '`notre chat new` did not finish the scripted tool turn', tool)
    const threadId = threadIdOf(tool.output) ?? ''
    yield* require(threadId !== '', '`notre chat new --json` did not name the thread it ran on', tool)
    const written = yield* fs.readFileString(path.join(state.project, smokeFile.name)).pipe(Effect.option)
    yield* require(Option.isSome(written) &&
      written.value === smokeFile.content, `the scripted tool call did not write ${smokeFile.name} in the scratch project: the tool path did not run`, tool)
    yield* step(`✓ cli: \`notre chat new\` ran one turn whose \`shell_run\` tool call wrote ${smokeFile.name} (scripted model, 0 provider calls)`)
    // A second process, which reads the script and the thread from disk: the turn resumes the same thread, not a new one.
    // `-p` takes everything after its prompt as the prompt, so its flags come first, and its result is JSON only with
    // `--output-format` (the global `--json` leaves its one-shot turn on the text renderer).
    const resumed = yield* notre({ state, args: ['-p', '--resume', threadId, '--yes', '--output-format', 'json', 'scratch turn: continue'] })
    yield* require(resumed.exitCode === 0 &&
      threadIdOf(resumed.output) === threadId &&
      /"state": ?"completed"/u.test(resumed.output), 'the second `notre` process did not resume that thread to a completed turn', resumed)
    yield* step('✓ cli: a second `notre -p --resume` process resumed the thread and completed another turn')
    const listed = yield* notre({ state, args: ['threads', 'list'] })
    yield* require(listed.exitCode === 0 && listed.output.includes(title), '`notre threads list` does not list the new thread', listed)
    yield* step('✓ cli: `notre threads list` lists every thread the smoke made')

    const files = yield* shoot({
      url: state.url,
      evidence: state.evidence,
      log: state.log,
      name: 'threads',
      at: '/',
      expect: title,
      steps: [],
      viewports: ['desktop', 'phone'],
      phoneTap: 'Threads',
    })
    yield* step(
      `✓ web: the CLI-created thread "${title}" shows in the app at 1280×800 and 390×844 (phone: Threads button) → ${files.map(file => path.basename(file)).join(', ')}`,
    )
  })
  // The transcript is written and the teardown verdict printed whether the steps passed or not.
  const report = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* Console.log(run.teardown)
    if (run.evidence === undefined) return
    yield* fs.writeFileString(path.join(run.evidence, 'smoke.txt'), `${[...transcript, run.teardown].join('\n')}\n`).pipe(Effect.ignore)
    yield* Console.log(`\nevidence: ${run.evidence} (smoke.txt, cli.txt, threads-desktop.webp, threads-phone.webp)`)
  })
  return body.pipe(
    Effect.scoped,
    Effect.ensuring(report),
    Effect.andThen(
      Effect.suspend(() =>
        run.teardown.startsWith('✗')
          ? Effect.fail(new ScratchFailure({ message: run.teardown, hint: 'Stop the listed PIDs, never by pattern.' }))
          : Effect.void,
      ),
    ),
  )
}

/** One feature `shot --feature` walks: where the scratch browser goes, and the screenshot pair `--update` writes. */
export interface ShotTarget {
  readonly plugin: string
  readonly feature: string
  /** `<plugin>-<id>`, the base name of the captured pair. */
  readonly name: string
  readonly at: string
  readonly expect: string | undefined
  readonly phoneTap: string | undefined
  /** The features.json it came from, relative to the repository root. */
  readonly file: string
  readonly screenshots: ReadonlyArray<{ readonly desktop: string; readonly phone: string | undefined }>
}

/** Every `<package dir>/features.json` a `docs/catalog/<id>.md` points at, once (chunk A's rule, without its checks). */
const featureFiles = Effect.fn('scratch feature files')(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(repoRoot, 'docs', 'catalog')
  if (!(yield* fs.exists(directory))) return []
  const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.md') && name !== 'README.md').sort()
  const found = new Set<string>()
  for (const name of names) {
    const front = /^---\n([\s\S]*?)\n---\n/u.exec(yield* fs.readFileString(path.join(directory, name)))
    if (front === null) continue
    for (const line of (front[1] ?? '').split('\n')) {
      const separator = line.indexOf(':')
      if (separator === -1 || line.slice(0, separator).trim() !== 'readme') continue
      const readme = line.slice(separator + 1).trim()
      if (readme === '') break
      const file = path.join(repoRoot, path.dirname(readme), 'features.json')
      if (yield* fs.exists(file)) found.add(file)
      break
    }
  }

  return [...found].sort()
})

/**
 * `shot --feature <plugin>/<id>`: the catalog pages lead to the feature's features.json, its `reach` becomes the shot
 * options (`at`/`expect`/`phoneTap`), and its `screenshot` proofs are where `--update` puts the pair.
 */
export const resolveFeature = Effect.fn('scratch feature resolve')(function* (options: {
  readonly repoRoot: string
  readonly plugin: string
  readonly feature: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = yield* featureFiles(options.repoRoot)
  for (const file of files) {
    const text = yield* fs.readFileString(file)
    const decoded = yield* Effect.result(decodeFile(text))
    if (decoded._tag === 'Failure') continue
    if (decoded.success.plugin !== options.plugin) continue
    const relative = path.relative(options.repoRoot, file).split(path.sep).join('/')
    const found = decoded.success.features.find(feature => feature.id === options.feature)
    if (found === undefined)
      return yield* new UsageError({
        message: `no feature ${options.plugin}/${options.feature} in ${relative}`,
        hint: `Its ids: ${decoded.success.features.map(feature => feature.id).join(', ')}.`,
      })
    if (found.reach === undefined)
      return yield* new UsageError({
        message: `${options.plugin}/${options.feature} has no reach in ${relative}`,
        hint: `Add a "reach" to that feature ({"at": "/", "expect": "Board"}), or shoot it with --name --at --expect.`,
      })
    const screenshots = found.proof.flatMap(proof => (proof.kind === 'screenshot' ? [{ desktop: proof.desktop, phone: proof.phone }] : []))
    return {
      plugin: options.plugin,
      feature: options.feature,
      name: `${options.plugin}-${options.feature}`,
      at: found.reach.at,
      expect: found.reach.expect,
      phoneTap: found.reach.phoneTap,
      file: relative,
      screenshots,
    } satisfies ShotTarget
  }
  return yield* new UsageError({
    message: `no features.json declares plugin ${options.plugin}`,
    hint: 'A features.json sits next to the README its docs/catalog page names; run `node --run features:check` to list what it finds.',
  })
})

/** A capture `--update` can write: one viewport's file, as `shoot` saved it. */
export interface Capture {
  readonly viewport: ViewportName
  readonly file: string
}

/**
 * What `shot --feature … --update` copies. A feature reaches one place, so one screenshot pair is the rule: a feature
 * naming several pairs, or a run that captured half the pair, is refused rather than half-filled.
 */
export const proofWrites = Effect.fn('scratch feature proof writes')(function* (options: {
  readonly target: ShotTarget
  readonly captures: ReadonlyArray<Capture>
}) {
  const where = `${options.target.plugin}/${options.target.feature}`
  const pair = options.target.screenshots[0]
  if (pair === undefined)
    return yield* new UsageError({
      message: `${where} has no screenshot proof to update`,
      hint: `Add a { "kind": "screenshot", "desktop": …, "phone": … } proof to ${options.target.file}, or keep the capture out of the proof paths.`,
    })
  if (options.target.screenshots.length > 1)
    return yield* new UsageError({
      message: `${where} names ${options.target.screenshots.length} screenshot pairs, but one reach captures one pair`,
      hint: `Keep one screenshot pair per feature in ${options.target.file}, or shoot the other states by hand with --name --at --expect.`,
    })
  const captured = (viewport: ViewportName) => options.captures.find(capture => capture.viewport === viewport)?.file
  const writes: Array<{ readonly from: string; readonly to: string }> = []
  for (const [viewport, to] of [
    ['desktop', pair.desktop],
    ['phone', pair.phone],
  ] as const) {
    if (to === undefined) continue
    const from = captured(viewport)
    if (from === undefined)
      return yield* new UsageError({
        message: `--update needs the desktop and phone pair; ${viewport} was not captured`,
        hint: 'Drop --viewport, so both halves are shot (the pair is the proof).',
      })
    writes.push({ from, to })
  }

  return writes
})

/** Writes the planned copies under the repository root, making their directories as it goes. */
export const copyProofs = Effect.fn('scratch feature update')(function* (options: {
  readonly repoRoot: string
  readonly writes: ReadonlyArray<{ readonly from: string; readonly to: string }>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (const write of options.writes) {
    const destination = path.join(options.repoRoot, write.to)
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true })
    // --update must refresh the exact path a legacy feature declares, never put WebP bytes in a PNG.
    const copy =
      write.from.endsWith('.webp') && destination.endsWith('.png')
        ? Effect.gen(function* () {
            const bytes = yield* fs.readFile(write.from)
            const sharp = yield* loadSharp
            yield* fs.writeFile(destination, yield* Effect.tryPromise(() => sharp(bytes).png().toBuffer()))
          })
        : fs.copyFile(write.from, destination)
    yield* copy.pipe(
      Effect.mapError(
        error =>
          new ScratchFailure({
            message: `could not copy ${path.basename(write.from)} to ${write.to}: ${error.message}`,
            hint: 'Check both paths: the capture is in the evidence dir, the proof path is in the repository.',
          }),
      ),
    )
  }

  return options.writes.map(write => write.to)
})

/** The web address a remote target opens: its own page, or the local app served against its transport. */
const remotePage = (options: { readonly target: RemoteTarget; readonly token: Redacted.Redacted<string> }): PageConnection | undefined =>
  options.target.pageConnected ? undefined : { wsUrl: options.target.wsUrl, token: Redacted.value(options.token), serverUrl: options.target.url }

/**
 * The repo's app served locally against that remote transport, in its own Vite cache directory, which the capture scope
 * removes: a cache under `node_modules/.vite` is the one the dev entry and the test servers sweep (see
 * `Remote.captureCacheDir`), and one under the app's own `package.json` root would be swept by whoever shares it.
 */
const serveRemoteApp = Effect.fn('scratch serve remote app')(function* (options: {
  readonly target: RemoteTarget
  readonly token: Redacted.Redacted<string>
  readonly webRoot: string
  readonly evidence: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectory({ prefix: 'notrecode-verify-vite-' })
  yield* Effect.addFinalizer(() => fs.remove(directory, { recursive: true }).pipe(Effect.ignore))
  return yield* Remote.serveWebApp({
    target: options.target,
    token: options.token,
    webRoot: options.webRoot,
    cacheDir: Remote.captureCacheDir({ directory, tag: path.basename(options.evidence) }),
  })
})

const remoteOf = Effect.fn('remote of')(function* (parsed: Parsed) {
  const url = parsed.flags.get('--url')
  if (url === undefined) return yield* new UsageError({ message: 'which remote installation? pass --url', hint: usage })
  return yield* Remote.resolve({ url, tokenFlag: parsed.flags.get('--token'), env: yield* (yield* Host).env })
})

/** `--evidence`, else a fresh directory under verification/results/scratch: a remote capture keeps its files here. */
const evidenceOf = Effect.fn('evidence of')(function* (parsed: Parsed) {
  const layout = yield* Scratch.layout
  const directory = parsed.flags.get('--evidence') ?? (yield* Remote.evidenceDirectory(layout.results))
  return yield* Remote.prepareEvidence(directory)
})

/** One `shot` against any source (the local instance or a remote installation): name or feature, shots, optional update. */
const capture = Effect.fn('src capture')(function* (parsed: Parsed, source: ShootSource) {
  const layout = yield* Scratch.layout
  const json = parsed.switches.has('--json')
  const wanted = parsed.flags.get('--feature')
  if (wanted !== undefined) {
    const split = splitFeature(wanted)
    if (Option.isNone(split)) return yield* new UsageError({ message: `--feature ${wanted} is not <plugin>/<id>`, hint: usage })
    const [plugin, feature] = split.value
    const target = yield* resolveFeature({ repoRoot: layout.root, plugin, feature })
    const viewportsShot = yield* viewportsOf(parsed)
    const files = yield* shoot({
      ...source,
      name: target.name,
      at: target.at,
      expect: target.expect,
      steps: parsed.steps,
      viewports: viewportsShot,
      phoneTap: target.phoneTap,
    })
    const captures = viewportsShot.flatMap((viewport, index): ReadonlyArray<Capture> => {
      const file = files[index]
      return file === undefined ? [] : [{ viewport, file }]
    })
    yield* Console.log(json ? JSON.stringify(files) : files.join('\n'))
    if (!parsed.switches.has('--update')) return
    const written = yield* copyProofs({ repoRoot: layout.root, writes: yield* proofWrites({ target, captures }) })
    return yield* Console.log(json ? JSON.stringify({ updated: written }) : `→ updated ${written.join(', ')}`)
  }
  const name = parsed.flags.get('--name')
  if (name === undefined) return yield* new UsageError({ message: 'shot needs --name or --feature <plugin>/<id>', hint: usage })
  const files = yield* shoot({
    ...source,
    name,
    at: parsed.flags.get('--at') ?? '/',
    expect: parsed.flags.get('--expect'),
    steps: parsed.steps,
    viewports: yield* viewportsOf(parsed),
    phoneTap: parsed.flags.get('--phone-tap'),
  })
  return yield* Console.log(json ? JSON.stringify(files) : files.join('\n'))
})

/** `shot --url`: the remote page as is, or the repo's web app served locally against a transport-only `notre serve`. */
const remoteShot = Effect.fn('remote shot')(function* (parsed: Parsed) {
  const layout = yield* Scratch.layout
  const target = yield* remoteOf(parsed)
  const evidence = yield* evidenceOf(parsed)
  if (target.webUrl !== undefined) {
    const token = target.token
    return yield* capture(parsed, {
      url: target.webUrl,
      evidence,
      log: undefined,
      connection: target.pageConnected ? undefined : Option.isSome(token) ? remotePage({ target, token: token.value }) : undefined,
    })
  }
  const token = target.token
  if (Option.isNone(token))
    return yield* new UsageError({
      message: `the remote installation at ${target.url} needs a token`,
      hint: 'Pass --token secret:ALIAS and export NOTRECODE_SECRET_ALIAS=<a token from that server’s server.tokens>.',
    })
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const url = yield* serveRemoteApp({ target, token: token.value, webRoot: layout.webDirectory, evidence })
      return yield* capture(parsed, { url, evidence, log: undefined })
    }),
  )
})

/** `smoke --url`: the remote installation answers with the token, a real thread reaches the app, nothing local starts. */
const remoteSmoke = (parsed: Parsed) => {
  const transcript: Array<string> = []
  let evidence: string | undefined
  const step = (line: string) => Effect.sync(() => transcript.push(line)).pipe(Effect.andThen(Console.log(line)))
  const require = (condition: boolean, message: string) =>
    condition ? Effect.void : Effect.fail(new ScratchFailure({ message, hint: 'Read the transcript above; the remote server’s log is not on this machine.' }))
  const body = Effect.gen(function* () {
    const path = yield* Path.Path
    const layout = yield* Scratch.layout
    const target = yield* remoteOf(parsed)
    const evidenceDirectory = yield* evidenceOf(parsed)
    evidence = evidenceDirectory
    const token = target.token
    if (Option.isNone(token))
      return yield* new UsageError({
        message: 'smoke --url needs a token to create and read its thread',
        hint: 'Pass --token secret:ALIAS and export NOTRECODE_SECRET_ALIAS=<a token from that server’s server.tokens>; the value is never printed.',
      })
    const secret = Redacted.value(token.value)
    const info = yield* Remote.invoke({ url: target.url, token: secret, operation: 'runtime.info', input: {} })
    const profile = Schema.is(Schema.Struct({ profile: Schema.String }))(info) ? info.profile : 'unknown'
    yield* step(`✓ remote: ${target.url} answers runtime.info as ${profile} (token accepted)`)

    const title = 'verify-notrecode remote smoke'
    const created = yield* Remote.invoke({ url: target.url, token: secret, operation: 'threads.create', input: { title } })
    const thread = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, title: Schema.String }))(created).pipe(
      Effect.mapError(
        () =>
          new ScratchFailure({
            message: 'threads.create answered a value this verifier cannot read',
            hint: 'The server and this verifier must run the same version; restart `notre serve` there and retry.',
          }),
      ),
    )
    yield* step(`✓ remote: threads.create made "${thread.title}"`)

    const shootHere = (url: string, connection: PageConnection | undefined) =>
      shoot({
        url,
        evidence: evidenceDirectory,
        log: undefined,
        connection,
        name: 'remote',
        at: '/',
        expect: title,
        steps: [],
        viewports: ['desktop', 'phone'],
        phoneTap: 'Threads',
      })
    const files =
      target.webUrl !== undefined
        ? yield* shootHere(target.webUrl, remotePage({ target, token: token.value }))
        : yield* Effect.scoped(
            Effect.gen(function* () {
              const url = yield* serveRemoteApp({ target, token: token.value, webRoot: layout.webDirectory, evidence: evidenceDirectory })
              return yield* shootHere(url, undefined)
            }),
          )
    yield* step(`✓ web: the remote thread shows at 1280×800 and 390×844 (phone: Threads button) → ${files.map(file => path.basename(file)).join(', ')}`)

    const read = yield* Remote.invoke({ url: target.url, token: secret, operation: 'threads.get', input: { thread: thread.id } })
    yield* require(Schema.is(Schema.Struct({ title: Schema.String }))(read) &&
      read.title === title, 'threads.get on the remote did not return the created thread')
    yield* step('✓ remote: threads.get reads the created thread back')
    yield* Remote.invoke({ url: target.url, token: secret, operation: 'threads.archive', input: { thread: thread.id } })
    yield* step('✓ remote: threads.archive put it away; nothing was started or torn down on that machine')
  })
  // The transcript is written whether the steps passed or not, like the local smoke.
  const report = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (evidence === undefined) return
    yield* fs.writeFileString(path.join(evidence, 'smoke.txt'), `${transcript.join('\n')}\n`).pipe(Effect.ignore)
    yield* Console.log(`\nevidence: ${evidence} (smoke.txt, remote-desktop.webp, remote-phone.webp)`)
  })
  return body.pipe(Effect.ensuring(report))
}

const program = Effect.gen(function* () {
  const parsed = yield* parse(yield* (yield* Stdio.Stdio).args)
  const json = parsed.switches.has('--json')
  if (parsed.switches.has('--help') || parsed.command === undefined) return yield* Console.log(usage)
  switch (parsed.command) {
    case 'smoke':
      return parsed.flags.get('--url') === undefined ? yield* smoke(parsed) : yield* remoteSmoke(parsed)
    case 'up': {
      const options = yield* upOptions(parsed)
      // Abandoned instances first: a crashed helper's server must not keep answering as the same bot or on the same data.
      yield* runGc({ tmp: undefined, dryRun: false, json: false, beforeUp: true })
      return yield* printState(yield* Effect.scoped(Scratch.up(options)), json)
    }
    case 'gc':
      return yield* runGc({ tmp: parsed.flags.get('--tmp'), dryRun: parsed.switches.has('--dry-run'), json, beforeUp: false })
    case 'renew': {
      const state = yield* usedState(parsed)
      return yield* Console.log(`✓ lease of ${state.dir} renewed for ${Math.round((state.leaseMs ?? defaultLeaseMs) / 60_000)} min`)
    }
    case 'doctor':
      return yield* runDoctor((yield* usedState(parsed)).dir, json).pipe(Effect.asVoid)
    case 'notre': {
      const state = yield* usedState(parsed)
      const passed = yield* Scratch.passedEnvironment({ names: parsed.flags.get('--pass-env'), env: yield* (yield* Host).env })
      const recording = yield* notre({ state, args: parsed.rest, passed })
      yield* Console.log(json ? JSON.stringify(recording) : recording.output)
      if (recording.exitCode !== 0) return yield* new ScratchFailure({ message: `notre exited ${recording.exitCode}`, hint: 'The output above names the fix.' })
      return
    }
    case 'shot': {
      if (parsed.flags.get('--url') !== undefined) return yield* remoteShot(parsed)
      const state = yield* usedState(parsed)
      return yield* capture(parsed, { url: state.url, evidence: state.evidence, log: state.log })
    }
    case 'record': {
      const secondsFlag = parsed.flags.get('--seconds')
      const minutesFlag = parsed.flags.get('--minutes')
      const seconds = secondsFlag === undefined ? Number(minutesFlag ?? '1') * 60 : Number(secondsFlag)
      if (!Number.isFinite(seconds) || seconds <= 0)
        return yield* new UsageError({ message: `--minutes/--seconds must be a positive number of seconds`, hint: usage })
      const threadTabs = Number(parsed.flags.get('--thread-tabs') ?? '3')
      if (!Number.isInteger(threadTabs) || threadTabs < 0)
        return yield* new UsageError({ message: '--thread-tabs must be a whole number of 0 or more', hint: usage })
      const switchFlag = parsed.flags.get('--switch-every')
      const switchEveryMs = switchFlag === undefined ? undefined : Math.round(Number(switchFlag) * 1000)
      if (switchEveryMs !== undefined && (!Number.isFinite(switchEveryMs) || switchEveryMs <= 0))
        return yield* new UsageError({ message: '--switch-every must be a positive number of seconds', hint: usage })
      const urlFlag = parsed.flags.get('--url')
      const state = urlFlag === undefined ? yield* usedState(parsed) : undefined
      const url = urlFlag ?? state?.url
      if (url === undefined) return yield* new UsageError({ message: 'which page? pass --dir or --url', hint: usage })
      const path = yield* Path.Path
      const layout = yield* Scratch.layout
      const stamp = new Date()
        .toISOString()
        .replaceAll(':', '-')
        .replace(/\.\d+Z$/u, 'Z')
      const out = parsed.flags.get('--out') ?? path.join(path.dirname(layout.results), 'traffic', stamp)
      const hostPanelClosed = parsed.switches.has('--no-host-panel')
      const recorded = yield* recordTraffic({ url, seconds, threadTabs, hostPanelClosed, out, switchEveryMs })
      if (json) yield* Console.log(JSON.stringify({ out: recorded.out, files: recorded.files, analysis: recorded.analysis }))
      else yield* printRecordedTraffic(recorded)
      return
    }
    case 'down': {
      const dir = yield* dirOf(parsed)
      const dryRun = parsed.switches.has('--dry-run')
      if (dryRun) {
        const state = yield* Scratch.readState(dir)
        return yield* Console.log(`would stop process group ${state.devPid} and remove ${state.dir}; evidence in ${state.evidence} is kept`)
      }
      const report = yield* Scratch.down({ dir, dryRun })
      return yield* Console.log(json ? JSON.stringify(report) : `✓ stopped and removed ${report.dir}; 0 processes name it`)
    }
    case 'map':
      return yield* runMap(parsed)
    default:
      return yield* new UsageError({ message: `unknown command ${parsed.command}`, hint: usage })
  }
}).pipe(Effect.tapError(error => Console.error('hint' in error ? `${error.message}\n→ ${error.hint}` : error.message)))

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
