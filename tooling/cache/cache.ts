import { Host } from '@notrecode/host'
import { Clock, Duration, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { Gates } from '../land/gates.ts'
import { digest, readTree, selectInputs, type Tree } from './inputs.ts'
import { typecheckToolchain, unitKey, unitsOf, type TypecheckUnit } from './packages.ts'
import type { Task } from './tasks.ts'
import { type Entry, type Signer, type Store, Stores, type Trust, type TrustedKeys } from './store.ts'

/**
 * Run a task or a set of test files only when no trusted result exists for exactly these inputs. A key is the sha256 of
 * the task, the toolchain, the environment it reads and the content id of every file its verdict depends on; a result is
 * stored only when it passed and those inputs did not move while it ran, so a hit always describes these bytes.
 *
 * Test files are keyed one by one in `run-unit.ts`, by what their own run loaded and read.
 */

export interface CacheContext {
  readonly cwd: string
  readonly stores: ReadonlyArray<Store>
  readonly trust: Trust
  readonly trusted: TrustedKeys
  readonly signer: Signer | undefined
  readonly environment: Readonly<Record<string, string | undefined>>
  /** Run everything, still recording results: the "no cache" baseline with the same bookkeeping. */
  readonly read: boolean
  /**
   * The caller installed `node_modules` from the frozen lockfile for this very run, so a pass may serve other checkouts and
   * hosts. Absent, somebody may have edited a package by hand, and a unit pass stays in this checkout (`run-unit.ts`).
   */
  readonly frozenInstall?: boolean
}

export interface TaskOutcome {
  readonly task: string
  readonly key: string
  readonly ok: boolean
  readonly hit: string | undefined
  readonly millis: number
  readonly detail: string
}

/** What a result depends on besides repository files: the Node binary, the platform, and the installed toolchain. */
export const toolchainOf = Effect.fn('cache toolchain')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const installed = yield* fs.readFileString(path.join(cwd, 'node_modules/.pnpm/lock.yaml')).pipe(Effect.orElseSucceed(() => 'not installed'))
  const manifest = yield* fs.readFileString(path.join(cwd, 'node_modules/vitest/package.json')).pipe(Effect.orElseSucceed(() => '{}'))
  const version = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))(manifest).pipe(
    Effect.orElseSucceed(() => ({ version: 'unknown' })),
  )

  return [`node ${host.nodeVersion ?? 'unknown'}`, `${host.platform}-${host.arch}`, `vitest ${version.version}`, `installed ${yield* digest([installed])}`]
})

export const envParts = (names: ReadonlyArray<string>, environment: CacheContext['environment']) => names.map(name => `${name}=${environment[name] ?? ''}`)

const fileParts = (inputs: ReadonlyArray<readonly [string, string]>) => inputs.map(([file, id]) => `${file} ${id}`)

/**
 * The command as one framed string: each argument is prefixed by its length, so the positions the runner hands to argv are
 * the positions the key hashes. A plain join would let one value holding spaces collide with two arguments, and lose an
 * empty one.
 */
const argvParts = (command: ReadonlyArray<string>) => command.map(argument => `${argument.length}:${argument}`)

export const taskKey = Effect.fn('cache task key')(function* (input: { readonly task: Task; readonly tree: Tree; readonly context: CacheContext }) {
  const inputs = selectInputs({ tree: input.tree, roots: input.task.roots })
  const key = yield* digest([
    // v2 frames every argument; a v1 key joined argv with spaces and must miss rather than be read back.
    'task v2',
    input.task.name,
    ...argvParts(input.task.command),
    ...(yield* toolchainOf(input.context.cwd)),
    ...envParts(input.task.env, input.context.environment),
    ...fileParts(inputs),
  ])

  return { key, inputs: inputs.length }
})

const store = Effect.fn('cache store')(function* (input: { readonly context: CacheContext; readonly entry: Entry }) {
  const entry = input.context.signer === undefined ? input.entry : yield* Stores.sign({ entry: input.entry, signer: input.context.signer })
  yield* Effect.forEach(input.context.stores, target => target.put(entry), { concurrency: 'unbounded', discard: true })
})

/**
 * How long one endpoint's uploads may hold a verdict that is already known. One after another, the 246 passes of a gate
 * on m1 took 48 s after an 81 s check (2026-12-23); an upload that has not finished by then costs another host a check.
 */
const uploadBudget = Duration.seconds(15)

/**
 * Store the passes of one run, as wide as the lookups. This machine's own store is written first and whole, so an upload
 * that fails or is cut loses only the shared copy. Returns what to tell the reader: a missing upload is never a red.
 */
const storePasses = Effect.fn('cache passes store')(function* (input: { readonly context: CacheContext; readonly entries: ReadonlyArray<Entry> }) {
  const started = yield* Clock.currentTimeMillis
  const { signer, stores } = input.context
  const signed = yield* Effect.forEach(input.entries, entry => (signer === undefined ? Effect.succeed(entry) : Stores.sign({ entry, signer })), {
    concurrency: 16,
  })
  const keepIn = Effect.fn('cache passes keep')(function* (target: Store) {
    const kept = yield* Ref.make(0)
    yield* Effect.forEach(signed, entry => target.put(entry).pipe(Effect.flatMap(done => (done ? Ref.update(kept, count => count + 1) : Effect.void))), {
      concurrency: 16,
      discard: true,
    }).pipe(target === stores[0] ? Effect.asVoid : effect => Effect.asVoid(Effect.timeoutOption(effect, uploadBudget)))
    const missing = signed.length - (yield* Ref.get(kept))

    return missing === 0 ? [] : [`${missing} of ${signed.length} passes not kept in ${target.name}: a later run there checks those units again`]
  })
  const [local, ...remotes] = stores
  const notes = [...(local === undefined ? [] : yield* keepIn(local)), ...(yield* Effect.forEach(remotes, keepIn, { concurrency: 'unbounded' })).flat()]
  const seconds = Math.round(((yield* Clock.currentTimeMillis) - started) / 1000)

  return [`${signed.length} passes stored in ${seconds} s`, ...notes].join('; ')
})

const tail = (text: string, lines = 40) => text.split('\n').slice(-lines).join('\n')

export const runTask = Effect.fn('cache task run')(function* (input: { readonly task: Task; readonly context: CacheContext }) {
  const started = yield* Clock.currentTimeMillis
  const before = yield* readTree(input.context.cwd)
  const { key } = yield* taskKey({ task: input.task, tree: before, context: input.context })
  const found = input.context.read
    ? yield* Stores.lookup({ stores: input.context.stores, key, trust: input.context.trust, trusted: input.context.trusted })
    : Option.none()
  if (Option.isSome(found)) {
    const earned = found.value.entry
    return {
      task: input.task.name,
      key,
      ok: true,
      hit: found.value.from,
      millis: (yield* Clock.currentTimeMillis) - started,
      detail: `passed in ${Math.round(earned.millis)} ms at ${earned.at}${earned.signer === undefined ? '' : ` by ${earned.signer}`}`,
    } satisfies TaskOutcome
  }
  const [command = '', ...args] = input.task.command
  const ran = yield* Clock.currentTimeMillis
  const result = yield* Gates.runCommand({ command, args, cwd: input.context.cwd, timeout: '1800 seconds' })
  const millis = (yield* Clock.currentTimeMillis) - ran
  const ok = result.code === 0 && !result.timedOut
  const output = `${result.stdout}\n${result.stderr}`.trim()
  const log = tail(output)
  const after = yield* taskKey({ task: input.task, tree: yield* readTree(input.context.cwd), context: input.context })
  const stable = after.key === key
  if (ok && stable) {
    yield* store({ context: input.context, entry: { version: 1, key, task: input.task.name, ok, millis, at: new Date().toISOString(), log } })
  }

  return {
    task: input.task.name,
    key,
    ok,
    hit: undefined,
    millis: (yield* Clock.currentTimeMillis) - started,
    detail: ok ? (stable ? 'stored' : 'not stored: its inputs changed while it ran') : output,
  } satisfies TaskOutcome
})

export interface VitestOutcome {
  readonly files: number
  readonly hits: number
  readonly ran: number
  /** The first files that ran, to see what an edit invalidated. */
  readonly ranFiles: ReadonlyArray<string>
  /** Every file that has no pass for its closure: what a caller sizes (and shards) before running anything. */
  readonly missFiles: ReadonlyArray<string>
  readonly failed: ReadonlyArray<string>
  /**
   * Errors Vitest reports outside any test: an unhandled rejection, a crash while a file loaded. Nothing from such a run
   * is stored, so its verdict is not a pass however many assertions passed — the run's own decision reads this count,
   * rather than inheriting the exit status Vitest sets as a side effect.
   */
  readonly unhandled: number
  readonly stored: number
  readonly millis: number
  readonly notes: ReadonlyArray<string>
  /** The files that passed and have no pass stored, since a child process or a native module of theirs may read what nothing records: the price of that rule. */
  readonly unseen: ReadonlyArray<{ readonly file: string; readonly millis: number }>
  /** How many tests passed in the files that ran: an exit code alone once hid files that never ran. */
  readonly passedTests: number
}

/** Whether a run proved anything: no failed file, and no error outside a test. */
export const vitestOk = (outcome: VitestOutcome) => outcome.failed.length === 0 && outcome.unhandled === 0

/** One unit's line in a typecheck report: what it was keyed by, and where its pass was served from when it did not run. */
interface TypecheckUnitOutcome {
  readonly unit: string
  readonly key: string
  readonly hit: string | undefined
}

export interface TypecheckOutcome {
  readonly task: 'typecheck'
  readonly units: ReadonlyArray<TypecheckUnitOutcome>
  readonly ok: boolean
  readonly millis: number
  readonly detail: string
}

/**
 * Typecheck per unit: a workspace package is skipped when its own sources and its dependencies' sources did not move,
 * and the units that did move run through one `tsrs` invocation, so a landing pays for what it changed instead of the
 * whole repository. A checkout whose tsrs wrote nothing is asked again from scratch; a red run stores nothing.
 */
export const runTypecheck = Effect.fn('cache typecheck run')(function* (input: {
  readonly context: CacheContext
  /** Plan only: report the units that would run, and run nothing. */
  readonly plan?: boolean
}) {
  const started = yield* Clock.currentTimeMillis
  const cwd = input.context.cwd
  // A machine with no store it could read back (no signer, no remote) keeps what the check did before this cache: its own
  // gate cache over the affected packages. Enumerating the units would only run a whole-repository tsrs for nothing
  // (measured: 237 s on cachyos against the affected run it replaces).
  const readable = input.context.signer !== undefined || input.context.stores.length > 1
  if (!readable && input.plan !== true) {
    const result = yield* Gates.runCommand({ command: 'node', args: ['tooling/typecheck/main.ts'], cwd, timeout: '1800 seconds' })
    const ok = result.code === 0 && !result.timedOut
    const output = `${result.stdout}\n${result.stderr}`.trim()
    return {
      task: 'typecheck' as const,
      units: [],
      ok,
      millis: (yield* Clock.currentTimeMillis) - started,
      detail: ok ? 'no result store on this machine: the affected typecheck ran as before' : output,
    }
  }
  const tree = yield* readTree(cwd)
  const units = yield* unitsOf({ root: cwd, tree })
  const toolchain = typecheckToolchain({ tree, toolchain: yield* toolchainOf(cwd) })
  const outcomes: Array<TypecheckUnitOutcome> = []
  const misses: Array<{ readonly unit: TypecheckUnit; readonly key: string }> = []
  // A lookup verifies an Ed25519 signature per entry, and 231 units are 231 verifications: 25 s in sequence, under 1 s
  // at this width (measured on cachyos, 2026-12-08). The report is sorted back into unit order below.
  const checked = yield* Effect.forEach(
    units,
    unit =>
      Effect.gen(function* () {
        const key = yield* unitKey({ unit, tree, toolchain })
        const found = input.context.read
          ? yield* Stores.lookup({ stores: input.context.stores, key, trust: input.context.trust, trusted: input.context.trusted })
          : Option.none()

        return { unit, key, hit: Option.isSome(found) ? found.value.from : undefined }
      }),
    { concurrency: 16 },
  )
  for (const entry of checked.toSorted((left, right) => (left.unit.label < right.unit.label ? -1 : 1))) {
    outcomes.push({ unit: entry.unit.label, key: entry.key, hit: entry.hit })
    if (entry.hit === undefined) misses.push({ unit: entry.unit, key: entry.key })
  }
  const skipped = (ok: boolean, detail: string): TypecheckOutcome => ({
    task: 'typecheck',
    units: outcomes,
    ok,
    millis: 0,
    detail,
  })
  if (input.plan === true) return skipped(true, `${misses.length} of ${units.length} units would run`)
  const include = [...new Set(misses.flatMap(miss => miss.unit.include))].sort()
  if (misses.length === 0) {
    return { task: 'typecheck' as const, units: outcomes, ok: true, millis: (yield* Clock.currentTimeMillis) - started, detail: `${units.length} units served` }
  }
  // This machine can store or read a pass, so the units that did not move are served and the rest run together.
  // `--no-state`: these units moved, and a previous landing's tsbuildinfo costs more than it saves (measured, tooling/typecheck/README.md).
  const args = ['tooling/typecheck/main.ts', '--include', include.join(','), '--no-cache', '--no-state']
  const result = yield* Gates.runCommand({ command: 'node', args, cwd, timeout: '1800 seconds' })
  const ok = result.code === 0 && !result.timedOut
  const millis = (yield* Clock.currentTimeMillis) - started
  if (!ok) return { task: 'typecheck' as const, units: outcomes, ok, millis, detail: `${result.stdout}\n${result.stderr}`.trim() }
  const ran = `${misses.length} of ${units.length} units ran`
  if (input.context.signer !== undefined) {
    const at = new Date().toISOString()
    const stored = yield* storePasses({
      context: input.context,
      entries: misses.map(miss => ({ version: 1, key: miss.key, task: `typecheck ${miss.unit.id}`, ok: true, millis, at, log: '' })),
    })
    return { task: 'typecheck' as const, units: outcomes, ok, millis, detail: `${ran}; ${stored}` }
  }

  return { task: 'typecheck' as const, units: outcomes, ok, millis, detail: ran }
})
