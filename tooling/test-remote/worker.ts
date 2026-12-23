/* oxlint-disable antislop/no-export-bag -- this module is the one worker-configuration seam: the entry point and the tests share the parsers and the file schema. */
import { Schema } from 'effect'

/**
 * The hosts that take test runs. No machine is named here: which hosts a person has is theirs, so the list
 * comes from `NOTRECODE_TEST_REMOTE_WORKERS` (`name=ssh-target` pairs), from `NOTRECODE_TEST_REMOTE_WORKER` plus
 * `NOTRECODE_TEST_REMOTE_SSH` for one, from the untracked workspace `.notrecode/test-workers.json`, or from the user-level
 * `$NOTRECODE_HOME/test-workers.json` (`~/.notrecode/test-workers.json` by default) when the workspace has none. With none
 * of them the run refuses and says where to configure one — never a fall back to a host this harness was once built
 * against.
 */

export interface RemoteWorker {
  readonly workerId: string
  readonly sshTarget: string
  /** The id or name this machine has on the installation's own fleet, when it differs from `workerId`: its pause there holds test runs too. */
  readonly fleetHost?: string | undefined
}

export type RemoteWorkers =
  | { readonly _tag: 'Workers'; readonly workers: ReadonlyArray<RemoteWorker> }
  | { readonly _tag: 'Unconfigured'; readonly message: string; readonly hint: string }
  | { readonly _tag: 'Invalid'; readonly message: string; readonly hint: string }

const workerIdPattern = /^[a-z0-9][\w-]*$/iu
const sshTargetPattern = /^(?:[\w.-]+@)?[a-z0-9][\w.-]*$/iu

/** One line to copy: it writes the untracked file every later run reads, or names the variable for this run alone. */
const workersHint =
  `To send runs to a fleet host: mkdir -p .notrecode && echo '{"workers":[{"name":"<host>","ssh":"<user@host>"}]}' > .notrecode/test-workers.json` +
  ' (untracked; or ~/.notrecode/test-workers.json for every workspace, or NOTRECODE_TEST_REMOTE_WORKERS=<host>=<user@host> for one run)'

/** The untracked file that carries the same list as the environment variable, so a repeated run need not retype it. */
const workersFileSchema = Schema.fromJsonString(
  Schema.Struct({
    workers: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        ssh: Schema.String,
        host: Schema.optional(Schema.String),
      }),
    ),
  }),
)

interface WorkerPair {
  readonly name: string
  readonly ssh: string
  readonly host?: string | undefined
}

/** One validated fleet member, or the reason the pair cannot be enrolled. */
const toWorker = (pair: WorkerPair, source: string) => {
  const workerId = pair.name.trim()
  const sshTarget = pair.ssh.trim()
  if (!workerIdPattern.test(workerId))
    return {
      _tag: 'Invalid',
      message: `${source} names an unusable worker "${workerId}"`,
      hint: 'Start each name with a letter or digit and use letters, digits, `_` or `-`.',
    } satisfies RemoteWorkers
  if (!sshTargetPattern.test(sshTarget))
    return {
      _tag: 'Invalid',
      message: `${source} gives "${workerId}" an unusable ssh target`,
      hint: 'Use an SSH alias or user@host.',
    } satisfies RemoteWorkers
  const fleetHost = pair.host?.trim() ?? ''
  return {
    _tag: 'Workers',
    workers: [
      {
        workerId,
        sshTarget,
        ...(fleetHost === '' ? {} : { fleetHost }),
      },
    ],
  } satisfies RemoteWorkers
}

/** The list itself, read the same way whichever of the two sources carried it. */
const parseWorkerPairs = (pairs: ReadonlyArray<WorkerPair>, source: string): RemoteWorkers => {
  const workers: Array<RemoteWorker> = []
  for (const pair of pairs) {
    const worker = toWorker(pair, source)
    if (worker._tag !== 'Workers') return worker
    const [member] = worker.workers
    if (member !== undefined && workers.some(existing => existing.workerId === member.workerId))
      return { _tag: 'Invalid', message: `${source} names "${member.workerId}" twice`, hint: 'Give each worker its own name.' }
    if (member !== undefined) workers.push(member)
  }
  if (workers.length === 0) return { _tag: 'Invalid', message: `${source} names no worker`, hint: workersHint }
  return { _tag: 'Workers', workers }
}

/** `name=ssh-target` pairs, the shape `NOTRECODE_TEST_REMOTE_WORKERS` takes. */
export const parseWorkerList = (raw: string, source = 'NOTRECODE_TEST_REMOTE_WORKERS'): RemoteWorkers => {
  const pairs: Array<WorkerPair> = []
  for (const entry of raw.split(',')) {
    const pair = entry.trim()
    if (pair === '') continue
    const separator = pair.indexOf('=')
    if (separator === -1) return { _tag: 'Invalid', message: `${source} entry "${pair}" names no ssh target`, hint: workersHint }
    pairs.push({ name: pair.slice(0, separator), ssh: pair.slice(separator + 1) })
  }
  return parseWorkerPairs(pairs, source)
}

/** The workers file's own contents, decoded once. A file that is not that JSON is a refusal that names itself. */
export const parseWorkersFile = (text: string, source = '.notrecode/test-workers.json'): RemoteWorkers => {
  const decoded = Schema.decodeUnknownResult(workersFileSchema)(text)
  if (decoded._tag === 'Failure')
    return {
      _tag: 'Invalid',
      message: `${source} is not a list of workers: ${decoded.failure.message}`,
      hint: 'Write {"workers":[{"name":"worker-a","ssh":"you@worker-a"}]} there.',
    }
  return parseWorkerPairs(decoded.success.workers, source)
}

/**
 * The hosts that may take this run, from configuration only. `NOTRECODE_TEST_REMOTE_WORKERS` wins, then the one-worker pair
 * `NOTRECODE_TEST_REMOTE_WORKER` + `NOTRECODE_TEST_REMOTE_SSH`, then the contents of the workspace's
 * `.notrecode/test-workers.json` when that file exists, then the user-level `$NOTRECODE_HOME/test-workers.json` (the entry
 * point reads both). Nothing configured is `Unconfigured`, with the hint saying where to put one.
 */
export const parseRemoteWorkers = (input: {
  readonly workers: string | undefined
  readonly worker: string | undefined
  readonly ssh: string | undefined
  readonly file: string | undefined
  readonly userFile?: string | undefined
}): RemoteWorkers => {
  const listed = input.workers?.trim() ?? ''
  if (listed !== '') return parseWorkerList(listed)

  const workerId = input.worker?.trim() ?? ''
  const sshTarget = input.ssh?.trim() ?? ''
  if (workerId !== '' || sshTarget !== '') {
    if (workerId === '')
      return {
        _tag: 'Invalid',
        message: 'NOTRECODE_TEST_REMOTE_SSH is set but NOTRECODE_TEST_REMOTE_WORKER is not',
        hint: 'Name the host this ssh target is, or put both in .notrecode/test-workers.json.',
      }
    if (sshTarget === '')
      return {
        _tag: 'Invalid',
        message: 'NOTRECODE_TEST_REMOTE_WORKER is set but NOTRECODE_TEST_REMOTE_SSH is not',
        hint: 'Name the ssh alias or user@host that worker answers on; there is no default machine.',
      }
    return toWorker({ name: workerId, ssh: sshTarget }, 'NOTRECODE_TEST_REMOTE_WORKER')
  }

  const file = input.file?.trim() ?? ''
  if (file !== '') return parseWorkersFile(file)

  const userFile = input.userFile?.trim() ?? ''
  if (userFile !== '') return parseWorkersFile(userFile, '$NOTRECODE_HOME/test-workers.json')

  return { _tag: 'Unconfigured', message: 'no remote worker is configured', hint: workersHint }
}

/**
 * The workers a person paused on the installation's fleet (`notre fleet pause`) take no test run either: they are left
 * out before anything is sent, each with the line that says why and how long. A worker matches a paused host by its
 * `fleetHost` (the file's `host`), else by its own name, against the host's id or display name.
 */
export const withoutPaused = (input: {
  readonly workers: ReadonlyArray<RemoteWorker>
  readonly paused: ReadonlyArray<{ readonly id: string; readonly name: string; readonly until: number | null }>
  readonly now: number
}) => {
  const kept: Array<RemoteWorker> = []
  const skipped: Array<{ readonly workerId: string; readonly message: string }> = []
  for (const worker of input.workers) {
    const key = worker.fleetHost ?? worker.workerId
    const host = input.paused.find(each => each.id === key || (each.name !== '' && each.name === key))
    if (host === undefined) kept.push(worker)
    else {
      const left = host.until === null ? 'until resumed' : `${String(Math.ceil((host.until - input.now) / 60_000))} min left`
      skipped.push({ workerId: worker.workerId, message: `fleet host ${host.id} is paused (${left}); \`notre fleet resume ${host.id}\` lets runs in` })
    }
  }
  return { kept, skipped }
}
