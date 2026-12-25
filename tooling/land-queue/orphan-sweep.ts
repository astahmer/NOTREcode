import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Config, Console, Duration, Effect, FileSystem, Option, Stdio } from 'effect'

/**
 * `node tooling/land-queue/orphan-sweep.ts --root PATH [--root PATH]... [--budget-seconds N] [--ps-file FILE]
 * [--cwd-file FILE] [--pids]` — the ONE rule for "a process a gate left behind" (rule 15). Two callers, one selection:
 * the gate ends what it selects (`land-git.sh` sweep_gate_children) and the periodic check reports what it selects
 * (`verification/src/checks/lander.ts`, `pnpm run verify:periodic --only lander/orphans`). A record of why: a landing
 * step ends by fail_fast or a kill, runs no finalizer, and the servers its tests started are reparented to init and
 * stay — seven `apps/web/src/dev.ts --port 0` processes under m1-perso's lander clone did that for days (2026-12-12).
 *
 * The rule: the process's parent is gone (ppid 1), its command line or cwd is under a lander root, and it is at least
 * the gate budget old. Nothing else is touched, and nothing here signals a process: the gate signals what `--pids`
 * prints, the check only reports it.
 *
 * Paths come from the caller: this file names no machine, no home and no clone. A missing `--root` is a refusal, never
 * an empty answer that reads as "clean".
 *
 * Exit codes: 0 the selection answered (nothing printed = nothing matched), 2 a refusal that names the flag, 3 a stage
 * of the selection is missing or failed. A caller reads 0 with no output as "clean", so a stage that dies must never
 * leave that shape behind.
 */

interface OrphanProcess {
  readonly pid: string
  readonly ageSeconds: number
  readonly command: string
}

interface PsRow {
  readonly pid: string
  readonly ppid: string
  readonly ageSeconds: number
  readonly command: string
}

interface Options {
  readonly roots: ReadonlyArray<string>
  readonly budgetSeconds: number
  readonly psFile: string
  readonly cwdFile: string | undefined
  readonly pids: boolean
}

type Parsed =
  | { readonly _tag: 'Help' }
  | { readonly _tag: 'Refused'; readonly message: string; readonly usage: boolean }
  | { readonly _tag: 'Run'; readonly options: Options }

const usage = [
  'orphan-sweep: usage: orphan-sweep.ts --root PATH [--root PATH]... [--budget-seconds N] [--ps-file FILE] [--cwd-file FILE] [--pids]',
  '  --root is the lander clone (or the gate worktree) a leftover has to name; there is no default.',
].join('\n')

const toNumber = (text: string | undefined): number => {
  const value = Number(text)
  return Number.isFinite(value) ? value : 0
}

/** Every shape `etime` prints (`MM:SS`, `HH:MM:SS`, `DD-HH:MM:SS`), as whole seconds. */
const ageSeconds = (etime: string): number => {
  let days = 0
  let rest = etime
  const dash = rest.indexOf('-')
  if (dash > 0) {
    const parts = rest.split('-')
    days = toNumber(parts[0])
    rest = parts[1] ?? ''
  }
  const parts = rest.split(':')
  if (parts.length === 3) return Math.trunc(days * 86400 + toNumber(parts[0]) * 3600 + toNumber(parts[1]) * 60 + toNumber(parts[2]))
  if (parts.length === 2) return Math.trunc(days * 86400 + toNumber(parts[0]) * 60 + toNumber(parts[1]))
  return Math.trunc(days * 86400 + toNumber(rest))
}

const trimRoot = (root: string): string => root.replace(/\/+$/u, '')

const under = (path: string, roots: ReadonlyArray<string>): boolean =>
  roots.some(root => {
    const trimmed = trimRoot(root)
    return path === trimmed || path.includes(`${trimmed}/`)
  })

const psLine = /^[ \t]*([^ \t]+)[ \t]+([^ \t]+)[ \t]+([^ \t]+)[ \t]+([\s\S]*)$/u

/** What `ps -A -ww -o pid=,ppid=,etime=,command=` printed, one row per process. */
const parsePs = (text: string): ReadonlyArray<PsRow> =>
  text
    .split('\n')
    .filter(line => line !== '')
    .flatMap(line => {
      const match = psLine.exec(line)
      if (match === null) return []
      return [
        {
          pid: match[1] ?? '',
          ppid: match[2] ?? '',
          ageSeconds: ageSeconds(match[3] ?? ''),
          command: match[4] ?? '',
        },
      ]
    })

const parseCwdFile = (text: string): Map<string, string> => {
  const cwd = new Map<string, string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const tab = line.indexOf('\t')
    if (tab === -1) {
      const [pid, path] = line.split(/[ \t]+/u)
      if (pid !== undefined && path !== undefined) cwd.set(pid, path)
      continue
    }
    cwd.set(line.slice(0, tab).trim(), line.slice(tab + 1))
  }
  return cwd
}

const parseLsof = (text: string): Map<string, string> => {
  const cwd = new Map<string, string>()
  let pid = ''
  let found = false
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) {
      pid = line.slice(1)
      found = false
      continue
    }
    if (line.startsWith('n') && pid !== '' && !found) {
      cwd.set(pid, line.slice(1))
      found = true
    }
  }
  return cwd
}

const capture = (input: { readonly command: string; readonly args: ReadonlyArray<string> }) =>
  captureProcess({
    command: input.command,
    args: input.args,
    timeout: Duration.seconds(15),
    maxBytes: 8 * 1024 * 1024,
  }).pipe(
    Effect.map(Option.some),
    Effect.catchTag('PlatformError', () => Effect.succeedNone),
  )

const lsofCwds = Effect.fn('orphan-sweep lsof')(function* (pids: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const args = ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn']
  const found = yield* capture({ command: 'lsof', args })
  if (Option.isSome(found)) return parseLsof(found.value.stdout)
  if (!(yield* fs.exists('/usr/sbin/lsof'))) return new Map<string, string>()
  const fallback = yield* capture({ command: '/usr/sbin/lsof', args })

  return Option.isSome(fallback) ? parseLsof(fallback.value.stdout) : new Map<string, string>()
})

interface CapturedText {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}

type Selection = { readonly _tag: 'Selected'; readonly rows: ReadonlyArray<OrphanProcess> } | { readonly _tag: 'Failed'; readonly message: string }

const select = Effect.fn('orphan-sweep select')(function* (input: {
  readonly roots: ReadonlyArray<string>
  readonly budgetSeconds: number
  readonly psFile: string
  readonly cwdFile: string | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const captured: Option.Option<CapturedText> = yield* Effect.gen(function* () {
    if (input.psFile === '') {
      const live = yield* capture({ command: 'ps', args: ['-A', '-ww', '-o', 'pid=,ppid=,etime=,command='] })
      if (Option.isNone(live)) return Option.none<CapturedText>()
      return Option.some({ exitCode: live.value.exitCode, stdout: live.value.stdout, stderr: live.value.stderr })
    }
    const text = yield* Effect.option(fs.readFileString(input.psFile))
    if (Option.isNone(text)) return Option.none<CapturedText>()

    return Option.some({ exitCode: 0, stdout: text.value, stderr: '' })
  })
  if (Option.isNone(captured))
    return { _tag: 'Failed', message: 'orphan-sweep: required tool(s) not on PATH: ps (an empty selection would read as clean)' } satisfies Selection
  if (captured.value.exitCode !== 0)
    return {
      _tag: 'Failed',
      message: `orphan-sweep: the process table failed (stage: ps): ${captured.value.stderr.trim()}`,
    } satisfies Selection

  let cwd = new Map<string, string>()
  const useLsof = input.cwdFile === undefined || input.cwdFile === ''
  if (!useLsof) {
    const text = yield* fs.readFileString(input.cwdFile ?? '').pipe(
      Effect.map(value => Option.some(value)),
      Effect.orElseSucceed(() => Option.none<string>()),
    )
    if (Option.isNone(text))
      return { _tag: 'Failed', message: `orphan-sweep: the cwd record ${input.cwdFile ?? ''} could not be read (stage: cwd)` } satisfies Selection
    cwd = parseCwdFile(text.value)
  }

  const rows = parsePs(captured.value.stdout)
  const chosen = new Set<number>()
  const candidates: Array<string> = []
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (row === undefined) continue
    if (row.ppid !== '1' || row.ageSeconds < input.budgetSeconds) continue
    if (under(row.command, input.roots)) {
      chosen.add(index)
      continue
    }
    if (cwd.has(row.pid) || useLsof) candidates.push(row.pid)
  }
  if (useLsof && candidates.length > 0) {
    const live = yield* lsofCwds(candidates)
    for (const [pid, path] of live) cwd.set(pid, path)
  }
  const selected: Array<OrphanProcess> = []
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (row === undefined) continue
    if (chosen.has(index)) {
      selected.push({ pid: row.pid, ageSeconds: row.ageSeconds, command: row.command })
      continue
    }
    if (row.ppid !== '1' || row.ageSeconds < input.budgetSeconds) continue
    const path = cwd.get(row.pid)
    if (path !== undefined && under(path, input.roots)) selected.push({ pid: row.pid, ageSeconds: row.ageSeconds, command: row.command })
  }
  selected.sort((left, right) => toNumber(left.pid) - toNumber(right.pid))

  return { _tag: 'Selected', rows: selected } satisfies Selection
})

const parseArgs = (argv: ReadonlyArray<string>): Parsed => {
  let budget = '3600'
  let budgetGiven = false
  let psFile = ''
  let cwdFile: string | undefined
  let pids = false
  const roots: Array<string> = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
    if (arg === '--root') {
      roots.push(argv[++index] ?? '')
      continue
    }
    if (arg === '--budget-seconds') {
      budget = argv[++index] ?? ''
      budgetGiven = true
      continue
    }
    if (arg === '--ps-file') {
      psFile = argv[++index] ?? ''
      continue
    }
    if (arg === '--cwd-file') {
      cwdFile = argv[++index] ?? ''
      continue
    }
    if (arg === '--pids') {
      pids = true
      continue
    }
    if (arg === '-h' || arg === '--help') return { _tag: 'Help' }
    return { _tag: 'Refused', message: `orphan-sweep: unknown argument ${arg}`, usage: true }
  }
  if (roots.length === 0)
    return {
      _tag: 'Refused',
      message: 'orphan-sweep: --root is required (the lander clone or gate worktree a leftover has to name)',
      usage: true,
    }
  if ((budgetGiven && budget === '') || !/^[0-9]+$/u.test(budget))
    return {
      _tag: 'Refused',
      message: `orphan-sweep: --budget-seconds needs a whole number of seconds, got '${budget}'`,
      usage: false,
    }
  return {
    _tag: 'Run',
    options: { roots, budgetSeconds: Number(budget), psFile, cwdFile, pids },
  }
}

export const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const args = yield* (yield* Stdio.Stdio).args
  const parsed = parseArgs(args)
  if (parsed._tag === 'Help') {
    yield* Console.error(usage)
    return
  }
  if (parsed._tag === 'Refused') {
    process.exitCode = 2
    yield* Console.error(parsed.message)
    if (parsed.usage) yield* Console.error(usage)
    return
  }
  const options = parsed.options
  if (options.psFile !== '') {
    const info = yield* fs.stat(options.psFile).pipe(Effect.option)
    if (Option.isNone(info) || info.value.type !== 'File') {
      process.exitCode = 2
      yield* Console.error(`orphan-sweep: --ps-file ${options.psFile} does not exist`)
      return
    }
  }
  const envCwdFile = yield* Config.String('ORPHAN_SWEEP_CWD_FILE').pipe(Config.withDefault(''))
  const cwdFile = options.cwdFile !== undefined ? options.cwdFile : envCwdFile
  // `lsof` answers real folders, a command line the path it was started with: a root behind a link counts as both.
  const roots = yield* Effect.forEach(options.roots, root => fs.realPath(root).pipe(Effect.match({ onSuccess: real => [root, real], onFailure: () => [root] })))
  const selected = yield* select({
    roots: roots.flat(),
    budgetSeconds: options.budgetSeconds,
    psFile: options.psFile,
    cwdFile,
  }).pipe(
    Effect.catchTag('OutputCut', error =>
      Effect.succeed({ _tag: 'Failed', message: `orphan-sweep: ${error.message} (a part of the processes would read as all of them)` } satisfies Selection),
    ),
  )
  if (selected._tag === 'Failed') {
    process.exitCode = 3
    yield* Console.error(selected.message)
    return
  }
  for (const row of selected.rows) {
    yield* Console.log(options.pids ? row.pid : `${row.pid}\t${String(row.ageSeconds)}\t${row.command}`)
  }
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
