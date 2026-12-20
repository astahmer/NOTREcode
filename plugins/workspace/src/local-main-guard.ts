import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { shellGuard, shellRun, workspaceRoot } from '@notrecode/tools-core/contracts'
import { Config, Effect, type FileSystem, Option, type Path } from 'effect'

/**
 * Agents land through the landing queue; the local `main` bookmark is the repository's landed line, never theirs to
 * move. Another thread's workspace shares the same repository (jj bookmarks are repository-wide), so one `jj bookmark
 * set main` or `git update-ref refs/heads/main` in an agent's shell conflicts every other thread's base. The guard reads
 * the command text before `shell.run` spawns it and names the queue as the way to land.
 *
 * Only a repository the landing queue lands into is guarded: one whose root carries the queue's own
 * `tooling/land-queue/landq.sh`. Any other repository (a dotfiles checkout, a client project) keeps its own `main`.
 */

const separators = ['&&', '||', ';', '|', '\n']
const wrappers = new Set(['sudo', 'command', 'exec', 'env'])
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/u
const programOf = (token: string): string => token.split(/[\\/]/u).at(-1) ?? token

const jjGlobalWithArgument = new Set(['-R', '--repository', '--config', '--color', '--at-op', '--at-operation'])
const jjOptionWithArgument = new Set([
  '-r',
  '--revision',
  '--to',
  '-t',
  '--from',
  '--into',
  '--name',
  '-m',
  '--message',
  '-T',
  '--template',
  '--remote',
  '--branch',
  '-b',
  '-s',
  '--source',
])
const jjBookmarkActions = new Map([
  ['set', 'set'],
  ['s', 'set'],
  ['move', 'move'],
  ['m', 'move'],
  ['create', 'create'],
  ['c', 'create'],
  ['delete', 'delete'],
  ['d', 'delete'],
  ['rename', 'rename'],
  ['forget', 'forget'],
  ['track', 'track'],
  ['untrack', 'untrack'],
])

const jjRevisionOptions = new Set(['-r', '--revision', '--to', '-t', '--from', '--into', '--source', '-s', '--branch', '-b'])

/** Whether a jj command's arguments name `main` as a revision (not as an option value of another kind). */
const jjNamesMain = (args: ReadonlyArray<string>): boolean => {
  for (let argIndex = 0; argIndex < args.length; argIndex++) {
    const arg = args[argIndex]
    if (arg === undefined) continue
    if (jjOptionWithArgument.has(arg)) {
      const value = args[argIndex + 1]
      if (jjRevisionOptions.has(arg) && (value === 'main' || value?.startsWith('main,') === true)) return true
      argIndex += 1
      continue
    }
    if (arg === 'main' || arg === '--revision=main' || arg === '--source=main' || arg === '--branch=main' || arg === '--into=main' || arg === '--to=main')
      return true
  }
  return false
}

/** Whether one jj segment moves the local `main` bookmark or pushes it. */
const jjTouchesMain = (rest: ReadonlyArray<string>): boolean => {
  let index = 0
  while (index < rest.length) {
    const token = rest[index]
    if (token === undefined) break
    if (jjGlobalWithArgument.has(token)) {
      index += 2
      continue
    }
    if (token.startsWith('-')) {
      index += 1
      continue
    }
    break
  }
  const subcommand = rest[index]
  if (subcommand === undefined) return false
  const args = rest.slice(index + 1)
  if (subcommand === 'bookmark' || subcommand === 'b') {
    let actionAt = -1
    for (let argIndex = 0; argIndex < args.length; argIndex++) {
      const arg = args[argIndex]
      if (arg === undefined) continue
      if (jjOptionWithArgument.has(arg)) {
        argIndex += 1
        continue
      }
      if (arg.startsWith('-')) continue
      if (jjBookmarkActions.has(arg)) actionAt = argIndex
      break
    }
    if (actionAt < 0) return false
    for (let argIndex = actionAt + 1; argIndex < args.length; argIndex++) {
      const arg = args[argIndex]
      if (arg === undefined) continue
      if (jjOptionWithArgument.has(arg)) {
        argIndex += 1
        continue
      }
      if (arg.startsWith('-')) continue
      if (arg === 'main' || arg === 'refs/heads/main') return true
    }
    return false
  }
  if (subcommand === 'rebase') {
    for (let argIndex = 0; argIndex < args.length; argIndex++) {
      const arg = args[argIndex]
      if (arg === undefined) continue
      if (!['-s', '--source', '-b', '--branch', '-r', '--revision'].includes(arg)) continue
      const target = args[argIndex + 1]
      if (target === 'main' || target?.startsWith('main,') === true) return true
    }
    return false
  }
  if (subcommand === 'squash' || subcommand === 'abandon' || subcommand === 'describe' || subcommand === 'duplicate') return jjNamesMain(args)
  if (subcommand === 'git') {
    const action = args.find(arg => !arg.startsWith('-'))
    if (action !== 'push') return false
    return args.some(
      arg =>
        arg === '--all' ||
        arg === '--mirror' ||
        arg === '--bookmark=main' ||
        arg === '--branch=main' ||
        arg === '-bmain' ||
        arg === 'main' ||
        arg === 'refs/heads/main' ||
        arg === 'main:main' ||
        arg.startsWith('main:') ||
        arg.endsWith(':main') ||
        arg.endsWith(':refs/heads/main'),
    )
  }
  return false
}

const gitGlobalWithArgument = new Set(['-C', '-c', '--git-dir', '--work-tree'])

/** Whether one git segment moves or pushes `refs/heads/main`. */
const gitTouchesMain = (rest: ReadonlyArray<string>): boolean => {
  let index = 0
  while (index < rest.length) {
    const token = rest[index]
    if (token === undefined) break
    if (gitGlobalWithArgument.has(token)) {
      index += 2
      continue
    }
    if (token.startsWith('-')) {
      index += 1
      continue
    }
    break
  }
  const subcommand = rest[index]
  if (subcommand === undefined) return false
  const args = rest.slice(index + 1)
  if (subcommand === 'update-ref') return args.some(arg => arg === 'refs/heads/main' || arg === 'main' || arg.startsWith('refs/heads/main '))
  if (subcommand === 'push')
    return args.some(
      arg =>
        arg === '--all' ||
        arg === '--mirror' ||
        arg === 'main' ||
        arg === 'refs/heads/main' ||
        arg.startsWith('main:') ||
        arg.endsWith(':main') ||
        arg.endsWith(':refs/heads/main'),
    )
  if (subcommand === 'branch') {
    if (
      args.includes('--list') ||
      args.includes('-l') ||
      args.some(
        arg =>
          arg === '--contains' ||
          arg === '--no-contains' ||
          arg === '--merged' ||
          arg === '--no-merged' ||
          arg === '--points-at' ||
          arg === '--show-current' ||
          arg.startsWith('--format') ||
          arg.startsWith('--sort'),
      )
    )
      return false
    if (!args.includes('main')) return false
    if (args.some(arg => /^-[A-Za-z]*[fFmMcCdDuU]/u.test(arg) || arg === '--force' || arg === '--move' || arg === '--copy' || arg === '--delete')) return true
    const positional = args.filter(arg => !arg.startsWith('-'))
    return positional[0] === 'main'
  }
  if (subcommand === 'checkout' || subcommand === 'switch') {
    for (let argIndex = 0; argIndex < args.length; argIndex++) {
      const arg = args[argIndex]
      if (arg === undefined) continue
      if (arg === '-B' || arg === '-C' || arg === '--force-create') {
        if (args[argIndex + 1] === 'main') return true
      }
      if (arg === '-Bmain' || arg === '-Cmain') return true
    }
  }
  return false
}

/** One command of a line: its text, and its shell words with quotes peeled. */
interface ShellSegment {
  readonly segment: string
  readonly words: ReadonlyArray<string>
}

/**
 * A command line split as a shell reads it: quotes group a word and are peeled, a backslash escapes the next character,
 * and a separator counts only outside quotes, so `-m "keep main green; land"` is one word and one segment.
 */
const shellSegmentsOf = (command: string): ReadonlyArray<ShellSegment> => {
  const segments: Array<ShellSegment> = []
  let start = 0
  let words: Array<string> = []
  let word: string | undefined
  let quote: string | undefined
  const endWord = () => {
    if (word !== undefined) words.push(word)
    word = undefined
  }
  const endSegment = (end: number) => {
    endWord()
    const [first, ...others] = words
    const program = first?.replace(/^\(+/u, '')
    const kept = program === undefined || program === '' ? others : [program, ...others]
    if (kept.length > 0) segments.push({ segment: command.slice(start, end).trim().replace(/^\(+/u, ''), words: kept })
    words = []
  }
  for (let index = 0; index < command.length; index++) {
    const char = command.charAt(index)
    if (quote === "'") {
      if (char === "'") quote = undefined
      else word = `${word ?? ''}${char}`
      continue
    }
    if (char === '\\' && index + 1 < command.length) {
      index += 1
      word = `${word ?? ''}${command.charAt(index)}`
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = undefined
      else word = `${word ?? ''}${char}`
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      word = word ?? ''
      continue
    }
    const separator = separators.find(candidate => command.startsWith(candidate, index))
    if (separator !== undefined) {
      endSegment(index)
      index += separator.length - 1
      start = index + 1
      continue
    }
    if (/\s/u.test(char)) endWord()
    else word = `${word ?? ''}${char}`
  }
  endSegment(command.length)

  return segments
}

/** One segment that would move local main, and the directory it runs in (`undefined`: the text does not say). */
interface LocalMainMove {
  readonly segment: string
  readonly directory: string | undefined
}

/** A directory word the guard can follow: no expansion but a leading `~`. */
const resolveDirectory = (input: {
  readonly base: string | undefined
  readonly word: string | undefined
  readonly home: string | undefined
  readonly path: Path.Path | undefined
}): string | undefined => {
  if (input.path === undefined) return undefined
  const word = input.word
  if (word === undefined || word === '~') return input.home
  if (word === '-' || /[$`*?]/u.test(word)) return undefined
  if (word.startsWith('~/')) return input.home === undefined ? undefined : input.path.join(input.home, word.slice(2))
  if (input.path.isAbsolute(word)) return input.path.normalize(word)

  return input.base === undefined ? undefined : input.path.resolve(input.base, word)
}

/** The repository a jj (`-R`, `--repository`) or git (`-C`, before the subcommand) segment names instead of its directory. */
const repositoryWordOf = (name: string, rest: ReadonlyArray<string>): Option.Option<string> => {
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index]
    if (token === undefined) break
    if (name === 'jj' && (token === '-R' || token === '--repository')) return Option.fromNullishOr(rest[index + 1])
    if (name === 'jj' && token.startsWith('--repository=')) return Option.some(token.slice('--repository='.length))
    if (name === 'git' && token === '-C') return Option.fromNullishOr(rest[index + 1])
    if (name === 'git' && gitGlobalWithArgument.has(token)) index += 1
    else if (name === 'git' && !token.startsWith('-')) break
  }
  return Option.none()
}

/**
 * Each command-line segment that would move or publish the local `main` bookmark, with the directory it runs in. Split
 * like the git guard (separators, wrappers, `NAME=value`); a `cd` earlier on the line moves the directory of the later
 * segments, so `cd ~/dev/other && jj git push -b main` is read in `~/dev/other`.
 */
const localMainMovesOf = (input: {
  readonly command: string
  readonly cwd: string | undefined
  readonly home: string | undefined
  /** Absent: only which segments move main matters, and every directory reads `undefined`. */
  readonly path: Path.Path | undefined
}): ReadonlyArray<LocalMainMove> => {
  const moves: Array<LocalMainMove> = []
  let directory = input.cwd
  for (const { segment, words } of shellSegmentsOf(input.command)) {
    const tokens = [...words]
    while (tokens.length > 0) {
      const first = tokens[0]
      if (first !== undefined && (wrappers.has(first) || assignment.test(first))) tokens.shift()
      else break
    }
    const [program, ...rest] = tokens
    if (program === undefined) continue
    const name = programOf(program)
    if (name === 'cd' || name === 'pushd') {
      directory = resolveDirectory({ base: directory, word: rest[0], home: input.home, path: input.path })
      continue
    }
    const touches = (name === 'jj' && jjTouchesMain(rest)) || (name === 'git' && gitTouchesMain(rest))
    if (!touches) continue
    const named = repositoryWordOf(name, rest)
    moves.push({
      segment: segment.slice(0, 120),
      directory: Option.isSome(named) ? resolveDirectory({ base: directory, word: named.value, home: input.home, path: input.path }) : directory,
    })
  }
  return moves
}

/** The first segment that would move or publish the local `main` bookmark, wherever it runs, or `undefined` when none does. */
export const localMainMoveOf = (command: string): string | undefined =>
  localMainMovesOf({ command, cwd: undefined, home: undefined, path: undefined })[0]?.segment

const refusal = (segment: string): string =>
  `\`${segment}\` would move or publish the local main bookmark, which is the repository's landed line: changes land through the landing queue. Leave local main alone; land this thread with \`landing.enqueue\`, or keep work on a bookmark of its own with \`jj bookmark create <name> -r @\`.`

/** The file whose presence at a repository's root says the landing queue lands into it. */
export const landingQueueMarker = ['tooling', 'land-queue', 'landq.sh'] as const

interface LocalMainGuardOptions {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
}

/**
 * On `shell.run` and on `shell.guard`, the hook a launched Claude Code or Codex session runs before its own shell tool,
 * so their commands meet the same rule.
 */
export const localMainGuardContributions = (options: LocalMainGuardOptions) => {
  /**
   * Whether the repository holding `directory` lands through the queue: the first `.jj` or `.git` walking up, and
   * whether that root carries the queue's script. Outside any repository jj and git fail by themselves.
   */
  const landsThroughQueue = (directory: string) =>
    Effect.gen(function* () {
      let current = directory
      while (true) {
        const atRoot = (yield* options.fs.exists(options.path.join(current, '.jj'))) || (yield* options.fs.exists(options.path.join(current, '.git')))
        if (atRoot) return yield* options.fs.exists(options.path.join(current, ...landingQueueMarker))
        const parent = options.path.dirname(current)
        if (parent === current) return false
        current = parent
      }
    }).pipe(Effect.orElseSucceed(() => true))

  /** A move whose directory is unknown stays refused: the guard cannot tell it is not the queue's repository. */
  const verdictOf = (command: string, cwd: string | undefined) =>
    Effect.gen(function* () {
      if (localMainMoveOf(command) === undefined) return Verdict.allow
      const home = Option.getOrUndefined(yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>())))
      for (const move of localMainMovesOf({ command, cwd, home, path: options.path }))
        if (move.directory === undefined || (yield* landsThroughQueue(move.directory))) return Verdict.deny(refusal(move.segment))

      return Verdict.allow
    })

  return [
    whenLoaded(
      contribute(shellRun).admit({
        name: 'local-main-guard',
        guard: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const root = yield* kernel.invoke(workspaceRoot, {}).pipe(Effect.option)
            const cwd = Option.getOrUndefined(Option.map(root, found => options.path.resolve(found.root, input.cwd ?? '.')))

            return yield* verdictOf(input.command, cwd)
          }),
      }),
    ),
    whenLoaded(
      contribute(shellGuard).admit({
        name: 'local-main-guard',
        guard: input => (input._tag === 'Claim' ? verdictOf(input.command, input.cwd) : Effect.succeed(Verdict.allow)),
      }),
    ),
  ]
}
