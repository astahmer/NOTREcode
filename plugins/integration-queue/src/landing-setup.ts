import { Effect, FileSystem, Option, Path } from 'effect'
import { QueueConfigRules } from './landing-config.ts'

/**
 * Where the Fleet landing queue panel's setup form starts: the landq.conf this host keeps (LANDQ_CONFIG, a parent
 * folder, or the repo's own tooling/land-queue/landq.conf) and the files its keys and defaults name. Nothing here reads
 * the live queue: it is one path suggestion, used only while `integration-queue.fleet` is unset.
 */

export interface FleetSetup {
  /** The absolute `land-queue.txt` path, empty when none was found. */
  readonly queue: string
  /** The absolute `ledger.tsv` path, empty when none was found. */
  readonly ledger: string
}

const empty: FleetSetup = { queue: '', ledger: '' }

/** Every folder from `cwd` to the filesystem root, the nearest first. */
const ancestors = (path: Path.Path, cwd: string): ReadonlyArray<string> => {
  const folders: Array<string> = []
  let current = cwd
  for (;;) {
    folders.push(current)
    const parent = path.dirname(current)
    if (parent === current) return folders
    current = parent
  }
}

const absolute = (path: Path.Path, cwd: string, file: string) => (path.isAbsolute(file) ? file : path.join(cwd, file))

/** The conf files this host could hold, nearest first: env, the fleet folder, the folders beside a queue or ledger, then cwd and its ancestors. */
const confCandidates = (input: DetectionInput): ReadonlyArray<string> => {
  const { path } = input
  const configured = input.env('LANDQ_CONFIG')?.trim() ?? ''
  const fleet = input.env('NOTRECODE_FLEET_DIR')?.trim() ?? ''
  const folders = ancestors(path, input.cwd)
  const beside = (input.beside ?? []).flatMap(dir => [path.join(dir, 'landq.conf'), path.join(dir, '..', 'landq.conf')])
  const candidates = [
    configured,
    fleet === '' ? '' : path.join(fleet, 'landq.conf'),
    ...beside,
    ...folders.flatMap(folder => [path.join(folder, 'landq.conf'), path.join(folder, 'tooling', 'land-queue', 'landq.conf')]),
  ].filter(candidate => candidate !== '')

  return [...new Set(candidates.map(candidate => absolute(path, input.cwd, candidate)))]
}

const existing = (input: DetectionInput, file: string) => input.fs.exists(file).pipe(Effect.orElseSucceed(() => false))

/** Whether each path exists, in the order asked. */
const present = (input: DetectionInput, files: ReadonlyArray<string>) => Effect.forEach(files, file => existing(input, file), { concurrency: 'unbounded' })

/** The first `landq.conf` that exists, or undefined when none does. */
export const findConf = Effect.fn('fleet setup conf find')(function* (input: DetectionInput) {
  const candidates = confCandidates(input)
  const found = yield* present(input, candidates)

  return candidates.find((_, index) => found[index] === true)
})

/** `queue=` in the conf, else the fleet's `landq/land-queue.txt` (beside the ledger) when present, else `land-queue.txt` beside it. */
const queueOf = Effect.fn('fleet setup queue')(function* (input: DetectionInput, fleet: Option.Option<string>, configured: Option.Option<string>) {
  if (Option.isSome(configured)) return configured.value
  const defaulted = yield* Option.match(fleet, {
    onNone: () => Effect.succeed(Option.none<string>()),
    onSome: root =>
      Effect.gen(function* () {
        const beside = input.path.join(root, 'landq', 'land-queue.txt')
        const flat = input.path.join(root, 'land-queue.txt')
        const [hasBeside, hasFlat] = yield* present(input, [beside, flat])

        if (hasBeside === true) return Option.some(beside)
        if (hasFlat === true) return Option.some(flat)
        return Option.some(beside)
      }),
  })

  return Option.getOrElse(defaulted, () => '')
})

const fromConf = Effect.fn('fleet setup conf')(function* (input: DetectionInput, file: string) {
  const text = yield* input.fs.readFileString(file).pipe(Effect.option)

  if (Option.isNone(text)) return Option.none<FleetSetup>()
  const env = (name: string) => Option.filter(Option.fromNullishOr(input.env(name)), found => found !== '')
  const files = QueueConfigRules.files(text.value, env)
  if (Option.isNone(files.directory)) return Option.none<FleetSetup>()
  const queue = yield* queueOf(input, files.fleet, files.queue)

  return Option.some<FleetSetup>({ queue, ledger: input.path.join(files.directory.value, 'ledger.tsv') })
})

/** Defaults beside the fleet folder and in cwd, only for the files that are actually there. */
const knownDefaults = Effect.fn('fleet setup defaults')(function* (input: DetectionInput) {
  const fleet = input.env('NOTRECODE_FLEET_DIR')?.trim() ?? ''
  const roots = [...new Set([fleet, input.cwd].filter(root => root !== ''))]
  const queues = roots.flatMap(root => [input.path.join(root, 'landq', 'land-queue.txt'), input.path.join(root, 'land-queue.txt')])
  const ledgers = roots.flatMap(root => [input.path.join(root, 'landq', 'ledger.tsv')])
  const [queueFound, ledgerFound] = yield* Effect.all([present(input, queues), present(input, ledgers)], { concurrency: 'unbounded' })
  const queue = queues.find((_, index) => queueFound[index] === true) ?? ''
  const ledger = ledgers.find((_, index) => ledgerFound[index] === true) ?? ''

  return { queue, ledger } satisfies FleetSetup
})

interface DetectionInput {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly cwd: string
  readonly env: (name: string) => string | undefined
  /** Folders whose `landq.conf`, and the parent's `landq.conf`, are candidates too: the configured queue and ledger folders. */
  readonly beside?: ReadonlyArray<string>
}

/** The queue and ledger paths to prefill: from the first landq.conf found, else the known defaults that exist. */
export const detectFleetSetup = Effect.fn('fleet setup detect')(function* (input: DetectionInput) {
  const candidates = confCandidates(input)
  const found = yield* Effect.forEach(
    candidates,
    candidate => existing(input, candidate).pipe(Effect.flatMap(here => (here ? fromConf(input, candidate) : Effect.succeed(Option.none<FleetSetup>())))),
    { concurrency: 1 },
  )

  const conf = found.find(option => Option.isSome(option))
  if (conf !== undefined && Option.isSome(conf)) return conf.value

  const defaults = yield* knownDefaults(input)

  return defaults.queue === '' && defaults.ledger === '' ? empty : defaults
})
