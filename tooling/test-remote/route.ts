/* oxlint-disable antislop/no-export-bag -- one routing seam: the entry point and the tests share the parser, the selection mapping and the fallback. */
import { Array } from 'effect'

/**
 * What one `test:remote` run asks for and where it runs when no worker answers: it refuses by default, naming the
 * workers it tried, and runs here only when `--allow-local` or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL` explicitly asks for a
 * run. Only the preflight and the handover check never run on this machine, whatever was allowed.
 */

export const usage = [
  'Usage: node --run test:remote -- unit [--typecheck] [--allow-local] <file filters>',
  '       node --run test:remote -- <system|acceptance> [--typecheck] [--allow-local] <file filters>',
  '       node --run test:remote -- unit --changed [--typecheck] [--allow-local]',
  '       node --run test:remote -- typecheck [--allow-local]',
  '       node --run test:remote -- handover [--fresh]',
  '       node --run test:remote -- preflight [--full] [--fresh]',
  '',
  "--changed      the unit files checks.select picks for the stack since fork_point(@ | main@origin), from main's test map:",
  '               the tree rules, the guards the change touches and the closest tests, about a minute of them; the last lines',
  '               name what is left to the landing gate',
  '--typecheck    the whole-repository typecheck too, beside the tests',
  '--allow-local  run the batch on this machine when no worker answers, or when every worker stays busy (also NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1)',
  'Test files, the typecheck, the handover check and the preflight wait in a queue on the hosts (`run`, below) and survive a cut',
  'command; the same command joins them. --fresh repeats a handover check or a preflight that ended on the same tree.',
  'NOTRECODE_SCREENSHOTS=1  record on the worker: the screenshots and CLI recordings a run rewrites come back into this workspace',
  'NOTRE_COMMAND_BUDGET=write  record on the worker: the command-budget rows a run rewrites come back the same way',
  'NOTRECODE_RENDER_BASELINE=1  record on the worker: the render-parity baselines a run rewrites come back the same way (one value, no comma)',
  'handover     once, on the final version of every line with code: the typecheck, oxlint on the changed files, the unused exports and',
  '             the tree rules, on the line merged onto main@origin. Only what the line itself turned red fails it; what is red on main',
  '             already is named. Give the run id in the handover mail',
  'preflight    instead of it, for a line that changes a registration, an operation, a flag, a setting, a feature entry or a generated file,',
  '             and before you queue a line: the typecheck, the lint of the changed files, the source-rule tests and at',
  '             most ten unit files, the ones the change touches and the ones beside it, on the line merged onto main@origin; one run on one host. The landing gate',
  '             runs its whole selection whatever this says. Green writes .notrecode/preflight/<merged tree>.json, the stamp',
  "             notre landing enqueue asks for (LANDQ_PREFLIGHT_STAMP=0 skips it: the lead's bypass)",
  "--full       preflight only: every static landing check (node --run preflight) and the gate's test plan instead, hundreds of",
  '             files on every host; the gate runs them all again',
  'A new preflight or handover check of a workspace replaces its older one that still waits.',
  '',
  'With no worker answering a run refuses and names the workers it tried; the preflight and the handover check never run here.',
  'A unit, system or acceptance run needs file filters (or unit --changed): a whole-project run is a full gate and is refused.',
  'system --nightly-main --report <file> [--fresh]  every system file of the commit checked out here, for the nightly run on main',
  '               (tooling/land-queue/main-system.ts): short runs in the same queue fill in the report, and a cut command goes on from it',
].join('\n')

type Project = 'unit' | 'system' | 'acceptance' | 'handover' | 'preflight' | 'none'

export interface TestRequest {
  readonly project: Project
  readonly typecheck: boolean
  readonly files: ReadonlyArray<string>
  /** `--allow-local`: run the batch on this machine when no worker answers or every worker stays busy. */
  readonly allowLocal?: boolean | undefined
  /** `system --nightly-main --report <file>`: every system file, with the report to fill in. */
  readonly report?: string | undefined
  /** `preflight --full`: every static check and the gate's test plan, instead of the small check. */
  readonly full?: boolean | undefined
  /** `--fresh`, for the handover check, the preflight and the nightly run: run it again on a tree that already has an answer. */
  readonly fresh?: boolean | undefined
}

type Parsed = TestRequest & { readonly changed: boolean }

type ParsedRequest = ({ readonly _tag: 'Request' } & Parsed) | { readonly _tag: 'Help' } | { readonly _tag: 'Usage'; readonly message: string }

const projects = new Set(['unit', 'system', 'acceptance'])

export const parseRequest = (argv: ReadonlyArray<string>): ParsedRequest => {
  const [first, ...rest] = argv[0] === '--' ? argv.slice(1) : argv
  if (first === '--help' || first === '-h') return { _tag: 'Help' }
  if (first === 'typecheck') {
    const invalid = rest.find(arg => arg !== '--allow-local')
    if (invalid === undefined)
      return {
        _tag: 'Request',
        project: 'none',
        typecheck: true,
        changed: false,
        files: [],
        ...(rest.length > 0 ? { allowLocal: true } : {}),
      }
    return { _tag: 'Usage', message: `typecheck takes no argument besides --allow-local: got ${invalid}` }
  }
  if (first === 'handover') {
    const invalid = rest.find(arg => arg !== '--fresh')
    if (invalid !== undefined)
      return { _tag: 'Usage', message: `handover takes no argument besides --fresh: got ${invalid}. It reads what the line changed itself` }
    return { _tag: 'Request', project: 'handover', typecheck: false, changed: false, files: [], ...(rest.length > 0 ? { fresh: true } : {}) }
  }
  if (first === 'preflight') {
    const invalid = rest.find(arg => arg !== '--fresh' && arg !== '--full')
    if (invalid !== undefined) return { _tag: 'Usage', message: `preflight takes no argument besides --full and --fresh: got ${invalid}` }
    return {
      _tag: 'Request',
      project: 'preflight',
      typecheck: false,
      changed: false,
      files: [],
      ...(rest.includes('--full') ? { full: true } : {}),
      ...(rest.includes('--fresh') ? { fresh: true } : {}),
    }
  }
  if (first === undefined || !projects.has(first)) return { _tag: 'Usage', message: 'choose unit, system, acceptance, typecheck, handover or preflight' }
  const files: Array<string> = []
  let changed = false
  let typecheck = false
  let report: string | undefined
  let fresh = false
  let allowLocal = false
  let nightlyMain = false
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? ''
    if (arg === '--typecheck') typecheck = true
    else if (arg === '--changed') changed = true
    else if (arg === '--allow-local') allowLocal = true
    else if (arg === '--nightly-main') nightlyMain = true
    else if (arg === '--fresh') fresh = true
    else if (arg === '--report') {
      report = rest[index + 1]
      if (report === undefined || report.startsWith('-')) return { _tag: 'Usage', message: '--report needs a file path' }
      index += 1
    } else if (arg.startsWith('-'))
      return {
        _tag: 'Usage',
        message: `unknown flag ${arg}. Run \`node --run test:remote -- ${first} <test files>\`: the queue on the hosts splits the files and keeps the results`,
      }
    else files.push(arg)
  }
  if (changed && (first !== 'unit' || files.length > 0))
    return { _tag: 'Usage', message: '--changed picks unit files itself: use it with unit and no file filters' }
  if (nightlyMain !== (report !== undefined))
    return { _tag: 'Usage', message: '--nightly-main and --report <file> belong together: node --run test:remote -- system --nightly-main --report <file>' }
  if (nightlyMain && (first !== 'system' || files.length > 0 || typecheck || changed || allowLocal))
    return { _tag: 'Usage', message: '--nightly-main runs every system file on the hosts: use it with system, --report <file> and --fresh alone' }
  if (fresh && !nightlyMain)
    return { _tag: 'Usage', message: `to run files again on the same tree: node --run test:remote -- run ${first} --fresh <test files>` }
  if (!changed && !nightlyMain && files.length === 0)
    return {
      _tag: 'Usage',
      message: `a whole ${first} project run is a full gate, and the owner never runs one: pass file filters, or unit --changed`,
    }
  return {
    _tag: 'Request',
    project: first === 'unit' ? 'unit' : first === 'system' ? 'system' : 'acceptance',
    typecheck,
    changed,
    files,
    ...(allowLocal ? { allowLocal: true } : {}),
    ...(report === undefined ? {} : { report }),
    ...(fresh ? { fresh: true } : {}),
  }
}

interface ChosenRun {
  readonly request: TestRequest
  readonly note: string
}

/** What `--changed` runs: the chosen files, or no test at all when the change needs none (the typecheck alone, if asked). */
export const fromSelection = (input: { readonly request: TestRequest; readonly files: ReadonlyArray<string> }): ChosenRun => {
  if (input.files.length === 0)
    return { request: { ...input.request, project: 'none', files: [] }, note: '[remote] nothing to run: checks.select selected no unit file for this change' }

  return {
    request: { ...input.request, files: input.files },
    note: `[remote] ${String(input.files.length)} unit file${input.files.length === 1 ? '' : 's'} for this change`,
  }
}

/**
 * A run ends at the host's 10-minute limit; this much recorded time stays under it on one worker beside a gate, and a batch
 * under it is one run, whatever its file count: a second one would wait for the first. A file with no recorded time counts
 * 8 s, so 50 of them are one run. Measured on 2026-12-23 (cachyos, load 19): such a worker got through 63 unit files of a
 * tooling change in 577 s. A system file takes 36 s on average (757 recorded files, median 20 s), so twelve are about 7 minutes.
 */
const secondsPerRun = 400
const unknownSeconds = 8
const heavyFilesPerRun = 12

/** Recorded seconds per test file, as `durations.ts` reads them. */
type Seconds = Readonly<Record<string, number>>

const bySeconds = (files: ReadonlyArray<string>, seconds: Seconds): ReadonlyArray<ReadonlyArray<string>> => {
  const runs: Array<Array<string>> = []
  let left = 0
  for (const file of files) {
    const known = seconds[file]
    // Starting a file costs about a second beside what Vitest records for it.
    const cost = known === undefined ? unknownSeconds : known + 1
    const run = runs.at(-1)
    if (run === undefined || cost > left) {
      runs.push([file])
      left = secondsPerRun - cost
    } else {
      run.push(file)
      left -= cost
    }
  }

  return runs
}

/** Test files as runs of the detached queue. */
const testRuns = (request: TestRequest, seconds: Seconds): ReadonlyArray<ReadonlyArray<string>> => {
  const { project } = request
  if (project === 'system' || project === 'acceptance') return Array.chunksOf(request.files, heavyFilesPerRun).map(chunk => [project, ...chunk])

  return bySeconds(request.files, seconds).map(run => ['unit', ...run])
}

/** The runs of the detached queue that answer this request. */
export const queuedRuns = (request: TestRequest, seconds: Seconds = {}): ReadonlyArray<ReadonlyArray<string>> => {
  const whole = [
    ...(request.typecheck ? ['typecheck'] : []),
    ...(request.project === 'handover' ? ['handover'] : []),
    // The small check picks its own few files on the host, so it is one run in one place of the queue.
    ...(request.project === 'preflight' ? [request.full === true ? 'preflight' : 'precheck'] : []),
  ]
  const runs = [...testRuns(request, seconds), ...whole.map(name => [name])]

  return request.fresh === true ? runs.map(run => [...run, '--fresh']) : runs
}

type Route = { readonly _tag: 'Local'; readonly note: string } | { readonly _tag: 'Refuse'; readonly message: string; readonly hint: string }

/** `--allow-local` or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1|true|yes|on`: the explicit opt-in for local fallback. */
export const allowLocalFrom = (input: { readonly flag?: boolean | undefined; readonly env?: string | undefined }): boolean =>
  input.flag === true || ['1', 'true', 'yes', 'on'].includes((input.env ?? '').trim().toLowerCase())

const retryHint = 'Fix the worker connection, then rerun the same `node --run test:remote` command.'
const localOptInHint = 'To run it on this machine instead, pass `--allow-local` or set `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1`.'

export const routeWithoutWorkers = (input: {
  readonly request: TestRequest
  readonly reason: string
  readonly workersTried?: ReadonlyArray<string> | undefined
  /** The source of the worker list: the workers config hint when none is configured, or the SSH setup hint. */
  readonly contextHint?: string | undefined
  /** Whether the local fallback was explicitly allowed (`--allow-local` or its env var). */
  readonly allowLocal?: boolean | undefined
}): Route => {
  const tried = input.workersTried ?? []
  const named = tried.length === 0 ? '' : ` (workers tried: ${tried.join(', ')})`
  const prefix = `${input.reason}${named}`
  const baseHint = input.contextHint === undefined ? retryHint : `${input.contextHint}\n${retryHint}`
  if (input.request.project === 'preflight' || input.request.project === 'handover')
    return {
      _tag: 'Refuse',
      message: `${prefix}; the ${input.request.project === 'handover' ? 'handover check' : 'preflight'} never runs on this machine`,
      hint: baseHint,
    }
  if (input.request.project === 'system' || input.request.project === 'acceptance') {
    // Heavy by default: a system run drives browsers and served processes, so it stays on the fleet unless the person
    // explicitly allowed this machine (`--allow-local`), which is what the refusal hint promises (2026-12-20).
    if (input.allowLocal === true) return { _tag: 'Local', note: `[remote] ${prefix}: running here instead (local fallback explicitly allowed)` }
    return {
      _tag: 'Refuse',
      message: `${prefix}; ${input.request.project} tests do not run on this machine by default`,
      hint: `${baseHint}\n${localOptInHint}`,
    }
  }
  if (input.allowLocal === true) return { _tag: 'Local', note: `[remote] ${prefix}: running here instead (local fallback explicitly allowed)` }

  return {
    _tag: 'Refuse',
    message: `${prefix}; no worker answered and local fallback is off`,
    hint: `${baseHint}\n${localOptInHint}`,
  }
}
interface LocalStep {
  readonly label: string
  readonly binary: string
  readonly args: ReadonlyArray<string>
}

/** The fallback runs what `node --run check` would: the typecheck of what changed, then the selected unit files. */
export const localSteps = (request: TestRequest): ReadonlyArray<LocalStep> => [
  ...(request.typecheck ? [{ label: 'typecheck', binary: 'node', args: ['tooling/typecheck/main.ts', '--allow-local'] }] : []),
  ...(request.project === 'none' || request.project === 'preflight' || request.project === 'handover'
    ? []
    : [{ label: request.project, binary: 'node', args: ['node_modules/vitest/vitest.mjs', 'run', '--project', request.project, ...request.files] }]),
]
