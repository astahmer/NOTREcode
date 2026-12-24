import { withoutMaintenance } from '@notrecode/kernel-test/ready-folder'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, FileSystem, Hash, Path, Record, Sink, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

/**
 * git, jj, the shell and Node answered from memory, for a test of what this plugin decides from their answers (AGENTS.md,
 * Toolchain 6). `answered-programs.test.ts` runs the same cases against the real programs, so a new command or a new
 * case of one is added there first. A command nobody answers fails the test: it never reads as an ordinary failure.
 */

interface Asked {
  readonly program: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string | undefined
  /** What the caller set for this process, without the variables it inherits. */
  readonly env: Readonly<Record<string, string | undefined>>
}

interface Answer {
  readonly code?: number
  readonly stdout?: string
  readonly stderr?: string
}

/** What a program prints and exits with when asked. */
export type Answering = (asked: Asked) => Effect.Effect<Answer>

const unanswered = (asked: Asked, why: string) =>
  Effect.die(
    new Error(
      `${asked.program} ${asked.args.join(' ')}: ${why}. Answer it in test/answered-programs.ts with a case in its contract test, or use the real program.`,
    ),
  )

/**
 * A spawner that answers the named programs and starts nothing for them. `real` names the ones that still start: any program
 * outside the four above.
 */
export const answeredPrograms = (programs: Readonly<Record<string, Answering>>, real: ReadonlyArray<string> = []) =>
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    ChildProcessSpawner.make(command => {
      if (command._tag !== 'StandardCommand') return Effect.die(new Error('a pipeline is not answered from memory: use the real programs'))
      if (real.includes(command.command)) return spawner.spawn(command)
      const asked: Asked = {
        program: command.command,
        // A redacted word prints as `<redacted>`: an answer never sees a secret.
        args: command.args.map(String),
        cwd: command.options.cwd,
        env: Record.map(command.options.env ?? {}, value => (value === undefined ? undefined : String(value))),
      }
      const answering = programs[asked.program]
      if (answering === undefined) return unanswered(asked, 'no answer for this program')

      return Effect.gen(function* () {
        // The caller gets its handle at once, as from a started process, and waits on the exit.
        const answered = yield* Effect.cached(answering(asked))
        const running = yield* Effect.forkScoped(answered)
        const printed = (text: (answer: Answer) => string | undefined) =>
          Stream.unwrap(Effect.map(answered, answer => Stream.encodeText(Stream.make(text(answer) ?? ''))))
        const stdout = printed(answer => answer.stdout)
        const stderr = printed(answer => answer.stderr)
        const exitCode = Effect.map(answered, answer => ChildProcessSpawner.ExitCode(answer.code ?? 0))

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          exitStatus: Effect.map(exitCode, code => ({ _tag: 'Exited', code })),
          isRunning: Effect.sync(() => running.pollUnsafe() === undefined),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout,
          stderr,
          all: Stream.merge(stdout, stderr),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        })
      })
    }),
  )

interface CommitInput {
  /** The commit it builds on; none starts the history. */
  readonly parent?: string
  /** The files it adds or rewrites. */
  readonly files: Readonly<Record<string, string>>
  readonly message: string
}

/** A queue repo a test fills, in real git and jj or in memory: `<branch>@origin` is what a push or a fetch leaves in it. */
export interface History {
  readonly repo: string
  /** Answers the commit's full id. */
  readonly commit: (input: CommitInput) => Effect.Effect<string>
  /** Puts `branch` at `id` on origin, and `refs/remotes/origin/<branch>` with it. */
  readonly push: (branch: string, id: string) => Effect.Effect<void>
  /** The full id of the commit's tree. */
  readonly treeOf: (id: string) => Effect.Effect<string>
}

interface HistoryInput {
  /** A folder of the test's own. */
  readonly root: string
  /** Whether the repo has an `origin` remote to ask. */
  readonly origin: boolean
}

/** The queue repo made by git, with a jj repo over it. */
export const realHistory = Effect.fn('real history')(function* ({ root, origin }: HistoryInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const repo = path.join(yield* fs.realPath(root), 'git')
  const env = {
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
    JJ_CONFIG: path.join(root, 'jj-config.toml'),
  }
  const run = (command: string, ...args: ReadonlyArray<string>) =>
    captureProcess({ command, args, cwd: repo, env, timeout: '30 seconds', maxBytes: 64 * 1024 }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.orDie,
      Effect.flatMap(ran => (ran.exitCode === 0 ? Effect.succeed(ran.stdout.trim()) : Effect.die(new Error(`${command} ${args.join(' ')}: ${ran.stderr}`)))),
    )
  yield* fs.makeDirectory(repo, { recursive: true })
  yield* fs.writeFileString(env.JJ_CONFIG, '')
  yield* run('git', 'init', '-q', '--template=', '-b', 'main')
  yield* withoutMaintenance(path.join(repo, '.git', 'config'))
  yield* run('jj', 'git', 'init', '--colocate')
  if (origin) {
    yield* run('git', 'init', '-q', '--bare', '--template=', '../origin.git')
    yield* withoutMaintenance(path.join(root, 'origin.git', 'config'))
    yield* run('git', 'remote', 'add', 'origin', '../origin.git')
  }

  return {
    repo,
    commit: Effect.fn('real history commit')(function* ({ parent, files, message }: CommitInput) {
      if (parent !== undefined) yield* run('git', 'checkout', '-q', '--detach', parent)
      for (const [file, text] of Object.entries(files)) yield* Effect.orDie(fs.writeFileString(path.join(repo, file), text))
      yield* run('git', 'add', '--', ...Object.keys(files))
      yield* run('git', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message)

      return yield* run('git', 'rev-parse', 'HEAD')
    }),
    push: (branch, id) =>
      Effect.asVoid(origin ? run('git', 'push', '-q', 'origin', `${id}:refs/heads/${branch}`) : run('git', 'update-ref', `refs/remotes/origin/${branch}`, id)),
    treeOf: id => run('git', 'rev-parse', `${id}^{tree}`),
  } satisfies History
})

type Files = Readonly<Record<string, string>>

/** Forty hexadecimal digits of the content, as a git id looks; not the id git gives it. */
const idOf = (kind: string, content: string) =>
  [0, 1, 2, 3, 4].map(part => (Hash.string(`${part}${kind}${content}`) >>> 0).toString(16).padStart(8, '0')).join('')

const treeIdOf = (files: Files) => idOf('tree', JSON.stringify(Object.entries(files).toSorted(([a], [b]) => (a < b ? -1 : 1))))

const fatal = (stderr: string): Answer => ({ code: 128, stderr: `fatal: ${stderr}\n` })

/** The same queue repo in memory, with the git and jj that answer for it. `repo` is a real folder: a stamp is written there. */
export const memoryHistory = Effect.fn('memory history')(function* ({ root, origin }: HistoryInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const repo = path.join(yield* fs.realPath(root), 'git')
  yield* fs.makeDirectory(repo, { recursive: true })
  const commits = new Map<string, { readonly parent: string | undefined; readonly files: Files; readonly message: string }>()
  const branches = new Map<string, string>()
  const known = (id: string) => commits.get(id) ?? { parent: undefined, files: {}, message: '' }

  /** The commit and everything below it, newest first. */
  const lineOf = (id: string): ReadonlyArray<string> => {
    const { parent } = known(id)

    return parent === undefined ? [id] : [id, ...lineOf(parent)]
  }
  /** The commit a name stands for: an id, its first digits, or a branch of origin. */
  const resolve = (name: string) => {
    const branch = /^(?:refs\/remotes\/)?origin\/(.+)$/u.exec(name)?.[1]
    if (branch !== undefined) return branches.get(branch)
    const ids = /^[0-9a-f]{4,40}$/u.test(name) ? [...commits.keys()].filter(id => id.startsWith(name)) : []

    return ids.length === 1 ? ids[0] : undefined
  }

  const mergeTree = (asked: Asked, args: ReadonlyArray<string>) => {
    const named = args.length === 5 && args[1] === '--name-only' && args[2] === '--no-messages'
    const [ours = '', theirs = ''] = args.slice(-2)
    if (args[0] !== '--write-tree' || (!named && args.length !== 3)) return unanswered(asked, 'only `--write-tree [--name-only --no-messages] <a> <b>`')
    const [a, b] = [resolve(ours), resolve(theirs)]
    // git's own answer for a commit it does not have: the exit code of a conflict, and nothing on stdout.
    if (a === undefined || b === undefined)
      return Effect.succeed({ code: 1, stderr: `merge-tree: ${a === undefined ? ours : theirs} - not something we can merge\n` })
    const base = lineOf(a).find(id => lineOf(b).includes(id))
    if (base === undefined) return unanswered(asked, 'the two commits share no history')
    const [from, mine, other] = [known(base).files, known(a).files, known(b).files]
    const merged: Record<string, string> = {}
    const conflicts: Array<string> = []
    for (const file of Object.keys({ ...mine, ...other }).toSorted()) {
      const [o, m, t] = [from[file], mine[file] ?? '', other[file] ?? '']
      if (m !== t && mine[file] !== o && other[file] !== o) {
        // git merges two edits of one file line by line; with one line each there is nothing to merge.
        if (m.trimEnd().includes('\n') || t.trimEnd().includes('\n')) return unanswered(asked, `both sides changed ${file}, which has several lines`)
        conflicts.push(file)
      }
      merged[file] = mine[file] === o ? t : m
    }
    if (conflicts.length === 0) return Effect.succeed({ stdout: `${treeIdOf(merged)}\n` })
    if (named) return Effect.succeed({ code: 1, stdout: `${idOf('conflicted', treeIdOf(merged))}\n${conflicts.join('\n')}\n` })

    return Effect.succeed({ code: 1, stderr: 'from memory: a conflict, without the stages git lists\n' })
  }

  const git: Answering = asked => {
    const at = asked.args[0] === '-C' || asked.args[0] === '--git-dir' ? asked.args[1] : asked.cwd
    const [command = '', ...args] = at === asked.cwd ? asked.args : asked.args.slice(2)
    if (at !== repo && at !== path.join(repo, '.git')) return Effect.succeed(fatal(`not a git repository: '${at ?? ''}'`))
    if (command === 'merge-tree') return mergeTree(asked, args)
    const [flag = '', name = ''] = args
    if (command === 'rev-parse' && args.length === 2 && (flag === '--verify' || flag === '--short=12')) {
      const id = resolve(name)

      return Effect.succeed(id === undefined ? fatal('Needed a single revision') : { stdout: `${flag === '--verify' ? id : id.slice(0, 12)}\n` })
    }
    if (command === 'ls-remote') {
      const strict = flag === '--exit-code'
      const [remote, ...refs] = strict ? args.slice(1) : args
      if (remote !== 'origin' || refs.length === 0 || !refs.every(ref => ref.startsWith('refs/heads/')))
        return unanswered(asked, 'only `ls-remote [--exit-code] origin refs/heads/<branch>…`')
      if (!origin) return Effect.succeed(fatal("'origin' does not appear to be a git repository"))
      const listed = [...branches].filter(([branch]) => refs.includes(`refs/heads/${branch}`)).toSorted(([a], [b]) => (a < b ? -1 : 1))

      return Effect.succeed({
        code: strict && listed.length === 0 ? 2 : 0,
        stdout: listed.map(([branch, id]) => `${id}\trefs/heads/${branch}\n`).join(''),
      })
    }
    if (
      command === 'for-each-ref' &&
      flag === '--format=%(objectname) %(refname:strip=3)' &&
      args.slice(1).every(ref => ref.startsWith('refs/remotes/origin/'))
    ) {
      const asked = args.slice(1).map(ref => ref.slice('refs/remotes/origin/'.length))
      const listed = [...branches].filter(([branch]) => asked.some(ref => branch === ref || branch.startsWith(`${ref}/`)))

      return Effect.succeed({
        stdout: listed
          .toSorted(([a], [b]) => (a < b ? -1 : 1))
          .map(([branch, id]) => `${id} ${branch}\n`)
          .join(''),
      })
    }
    if (command === 'log' && args.length === 2 && flag === '--format=%B%x00') {
      const [from, to] = name.split('..').map(resolve)
      if (from === undefined || to === undefined)
        return Effect.succeed(fatal(`ambiguous argument '${name}': unknown revision or path not in the working tree.`))
      const below = new Set(lineOf(from))

      return Effect.succeed({
        stdout: lineOf(to)
          .filter(id => !below.has(id))
          .map(id => `${known(id).message.trimEnd()}\n\0\n`)
          .join(''),
      })
    }

    return unanswered(asked, 'no answer for this git command')
  }

  const jj: Answering = asked =>
    asked.args.join(' ') === '--no-pager --color=never git root --ignore-working-copy'
      ? Effect.succeed(asked.cwd === repo ? { stdout: `${path.join(repo, '.git')}\n` } : { code: 1, stderr: 'Error: There is no jj repo in "."\n' })
      : unanswered(asked, 'no answer for this jj command')

  return {
    repo,
    commit: ({ parent, files, message }) =>
      Effect.sync(() => {
        const all = { ...(parent === undefined ? {} : known(parent).files), ...files }
        const id = idOf('commit', JSON.stringify([parent ?? '', treeIdOf(all), message]))
        commits.set(id, { parent, files: all, message })

        return id
      }),
    push: (branch, id) => Effect.sync(() => void branches.set(branch, id)),
    treeOf: id => Effect.sync(() => treeIdOf(known(id).files)),
    programs: { git, jj },
  } satisfies History & { readonly programs: Readonly<Record<string, Answering>> }
})

/** A program that answers as a test says, whatever it is asked. */
export const always =
  (answer: Answer): Answering =>
  () =>
    Effect.succeed(answer)
