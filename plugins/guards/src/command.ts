import { captureProcess } from '@notrecode/kernel/bounded-output'
import { ContentHash } from '@notrecode/kernel/hash'
import { redactText } from '@notrecode/runtime-contracts/text'
import { Effect, Result, Schema } from 'effect'
import type { CommandRead } from './contracts.ts'

type Json = typeof Schema.Json.Type

/**
 * The read-only subcommands a `Command` read may run, by program: the first argument (two for a nested verb) must be one
 * of these, so no global option (`git -c`, `jj --config`) and no writing verb can come first.
 */
const readOnly = new Map<CommandRead['program'], ReadonlyArray<ReadonlyArray<string>>>([
  [
    'gh',
    [
      ...['view', 'list', 'checks', 'status', 'diff'].map(verb => ['pr', verb]),
      ...['view', 'list', 'status'].map(verb => ['issue', verb]),
      ...['view', 'list'].flatMap(verb => [
        ['run', verb],
        ['release', verb],
        ['workflow', verb],
      ]),
      ['repo', 'view'],
      ['api'],
    ],
  ],
  ['jj', [['log'], ['show'], ['status'], ['diff'], ['evolog'], ['op', 'log'], ['op', 'show'], ['bookmark', 'list'], ['file', 'show'], ['file', 'list']]],
  [
    'git',
    ['log', 'show', 'status', 'diff', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'for-each-ref', 'cat-file', 'merge-base', 'describe', 'blame'].map(
      verb => [verb],
    ),
  ],
])

/** Flags that write a file, run another program, open a browser or change the configuration, by program. */
const refusedFlags = new Map<CommandRead['program'], ReadonlyArray<string>>([
  ['gh', ['--web', '-w', '-f', '-F', '--field', '--raw-field', '--input']],
  ['jj', ['--config', '--config-toml', '--config-file', '--tool']],
  ['git', ['--output', '--ext-diff', '--textconv', '--exec', '--upload-pack', '--receive-pack', '--open-files-in-pager']],
])

/** Options every run gets, so it never pages, prompts, takes a lock or snapshots the working copy. */
const pinned = (read: CommandRead) => {
  if (read.program === 'git') return ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', ...read.args]
  if (read.program === 'jj') return [...read.args, '--ignore-working-copy', '--color=never', '--no-pager']

  return read.args
}

const quietEnv = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', PAGER: 'cat' }
const maxOutputBytes = 1_048_576
const defaultTimeoutSeconds = 30

const matchesFlag = (arg: string, flag: string) => arg === flag || arg.startsWith(`${flag}=`) || (flag.length === 2 && arg.startsWith(flag))

/** `gh api` reads with GET only, and never through `graphql`, whose queries may be mutations. */
const apiProblem = (args: ReadonlyArray<string>) => {
  if (args.includes('graphql')) return '`gh api graphql` may run a mutation'
  const method = args.flatMap((arg, index) => {
    if (arg === '-X' || arg === '--method') return [args[index + 1] ?? '']
    if (arg.startsWith('--method=')) return [arg.slice('--method='.length)]
    return arg.startsWith('-X') && arg.length > 2 ? [arg.slice(2)] : []
  })

  return method.every(name => name.toUpperCase() === 'GET') ? null : `\`gh api\` reads with GET only, not ${method.join(', ')}`
}

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json))

const resultOf = (read: CommandRead, stdout: string): Result.Result<Json, string> => {
  if (read.output === 'lines') return Result.succeed(stdout.split('\n').filter((line, index, lines) => line !== '' || index < lines.length - 1))
  return Result.mapError(decodeJson(stdout), () => 'output is not JSON')
}

/**
 * A pinned command a guard reads (plan 32 §6.10 R4): a read-only `gh`, `jj` or `git` argv, run with no shell, a timeout
 * and an output cap. A person approves the exact argv; a changed one needs approval again.
 */
export class Command {
  /** How the command shows in a verdict and an approval: the argv as written, never the pinned options. */
  static readonly shown = (read: CommandRead) => `${read.program} ${read.args.join(' ')}`

  /** Why the argv may not run, or null. */
  static readonly problem = (read: CommandRead): string | null => {
    const verbs = readOnly.get(read.program) ?? []
    const allowed = verbs.some(verb => verb.every((word, index) => read.args[index] === word))
    if (!allowed) return `${read.as}: \`${Command.shown(read)}\` is not a read-only ${read.program} command`
    const flag = read.args.find(arg => (refusedFlags.get(read.program) ?? []).some(refused => matchesFlag(arg, refused)))
    if (flag !== undefined) return `${read.as}: \`${flag}\` may write, run a program or change the configuration`
    const api = read.program === 'gh' && read.args[0] === 'api' ? apiProblem(read.args) : null

    return api === null ? null : `${read.as}: ${api}`
  }

  /** What an approval covers: every command read's argv, directory and output form, in order. */
  static readonly fingerprint = (reads: ReadonlyArray<CommandRead>) =>
    ContentHash.long(JSON.stringify(reads.map(read => ({ program: read.program, args: read.args, cwd: read.cwd, output: read.output }))))

  /** The decoded output, or why there is none: a failed, timed out or cut run proves nothing. */
  static readonly run = Effect.fn('guard command')(function* (read: CommandRead) {
    const captured = yield* Effect.result(
      captureProcess({
        command: read.program,
        args: pinned(read),
        cwd: read.cwd,
        env: quietEnv,
        timeout: `${read.timeoutSeconds ?? defaultTimeoutSeconds} seconds`,
        maxBytes: maxOutputBytes,
      }),
    )
    if (Result.isFailure(captured))
      return Result.fail(captured.failure._tag === 'OutputCut' ? `printed more than ${maxOutputBytes} bytes` : `could not start: ${captured.failure.message}`)
    const run = captured.success
    if (run.timedOut) return Result.fail(`timed out after ${read.timeoutSeconds ?? defaultTimeoutSeconds} seconds`)
    if (run.exitCode !== 0) return Result.fail(`exit ${run.exitCode ?? 'by signal'}: ${redactText(run.stderr.trim().slice(-400)).text}`)

    return resultOf(read, run.stdout)
  })
}
