import { ParsedCommand } from '@notrecode/host'
import { forgetBookmarks } from '@notrecode/workspace/bookmark-removal'
import { Clock, Duration, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Line staging: one finished line, named by its tip commit id, put on today's `main@origin` with the routine conflicts
 * resolved, its size budgets set from the integrated build, and pushed as a fleet branch the queue can take. The queue
 * CLI's `stage` command runs it, then enqueues the branch the way `enqueue` does (one landing path). The resolver
 * scripts stay in `tooling/land-line` (`classify.ts`, `resolve.ts`, `set-budgets.ts`), run from the landing workspace.
 */
class StagingRefused extends Schema.TaggedError<StagingRefused>()('StagingRefused', {
  message: Schema.String,
  hint: Schema.String,
  /** The shell's exit: 1 for a tip it cannot read, 2 for a conflict a person resolves, 4 for a refused push. */
  code: Schema.Number,
}) {}

interface StagedLine {
  readonly bookmark: string
  readonly commit: string
  /** One line per note the shell printed: a removed stale lock, a forgotten workspace, a budget commit, a warning. */
  readonly notes: ReadonlyArray<string>
}

/** A git index.lock older than this has no live owner (2026-12-13: a 05:11 lock read as "no revision" for every line). */
const staleLockMillis = 10 * 60 * 1000
const conflictRounds = 12

export const makeLandingStaging = Effect.fn('landing staging make')(function* (input: {
  /** The landing workspace (a jj workspace of the repository). */
  readonly repo: string
  /** The folder holding `classify.ts`, `resolve.ts` and `set-budgets.ts`; `<repo>/tooling/land-line` by default. */
  readonly tools?: string | undefined
  /** Seconds between the three reads of a tip a concurrent ref writer can briefly hide. */
  readonly retrySeconds?: number | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const tools = input.tools ?? path.join(input.repo, 'tooling/land-line')

  const answer = (command: ChildProcess.Command) =>
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(command)
      const [out, err, code] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
        { concurrency: 'unbounded' },
      )

      return { ok: code === 0, out: out.trim(), err: err.trim() }
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => ({ ok: false, out: '', err: '' })),
    )
  const run = (program: string, argv: ReadonlyArray<string>) => answer(ChildProcess.make(program, [...argv], { cwd: input.repo, stdin: 'ignore' }))
  // Every jj call is scripted: never a pager, never color. A read an unrecorded edit cannot change skips the snapshot.
  const jj = (...argv: ReadonlyArray<string>) => run('jj', ['--no-pager', '--color=never', ...argv])
  const jjr = (...argv: ReadonlyArray<string>) => jj('--ignore-working-copy', ...argv)
  const node = (script: string, ...argv: ReadonlyArray<string>) => run('node', [path.join(tools, script), ...argv])

  const removeStaleLock = Effect.gen(function* () {
    const gitDir = yield* run('git', ['rev-parse', '--absolute-git-dir'])
    if (!gitDir.ok || gitDir.out === '') return []
    const lock = path.join(gitDir.out, 'index.lock')
    const info = yield* fs.stat(lock).pipe(Effect.option)
    if (info._tag === 'None') return []
    const now = yield* Clock.currentTimeMillis
    const modified = info.value.mtime._tag === 'Some' ? info.value.mtime.value.getTime() : now
    if (now - modified < staleLockMillis) return []
    yield* fs.remove(lock).pipe(Effect.ignore)

    return [`removed stale ${lock}`]
  })

  const forget = Effect.fnUntraced(function* (name: string) {
    const dir = path.join(path.dirname(input.repo), name)
    if (!(yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false)))) return `no workspace folder ${dir}`
    const cwds = yield* answer(ParsedCommand.make('lsof', ['-a', '-d', 'cwd', '-Fn'], { cwd: input.repo, stdin: 'ignore' }))
    if (cwds.out.split('\n').some(line => line === `n${dir}` || line.startsWith(`n${dir}/`))) return `workspace ${name} kept: a process runs in it`
    if ((yield* jj('log', '-r', `${name}@`, '--no-graph', '-T', 'empty')).out !== 'true') return `workspace ${name} kept: its @ is not empty`
    const empty = (yield* jj('log', '-r', `${name}@`, '--no-graph', '-T', 'commit_id.short(12)')).out
    if (!(yield* jj('workspace', 'forget', name)).ok) return `workspace ${name} kept: jj workspace forget failed`
    yield* fs.remove(dir, { recursive: true }).pipe(Effect.ignore)
    yield* jj('abandon', empty)

    return `forgot workspace ${name}`
  })

  const unpin = (pin: string) =>
    forgetBookmarks({
      cwd: input.repo,
      names: [pin],
      jj: argv => Effect.flatMap(jj(...argv), ran => (ran.ok ? Effect.succeed(ran.out) : Effect.fail(ran.err))),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

  const refuse = (code: number, message: string, hint: string) => new StagingRefused({ code, message, hint })

  /** Resolves each routine conflict, first commit first; a path no rule covers leaves the workspace on main and refuses. */
  const resolveConflicts = Effect.fnUntraced(function* (pin: string, bookmark: string) {
    for (let round = 0; round < conflictRounds; round++) {
      const first =
        (yield* jjr('log', '-r', `main@origin::${pin} & conflicts()`, '--reversed', '--no-graph', '-T', 'commit_id.short(12)++"\\n"')).out.split('\n')[0] ?? ''
      if (first === '') return
      const listed = yield* jjr('resolve', '--list', '-r', first)
      const files = listed.out
        .split('\n')
        .flatMap(line => line.split(/\s+/u)[0] ?? [])
        .filter(file => file !== '')
      if (files.length === 0) continue
      yield* jj('new', first)
      for (const file of files) {
        const kind = (yield* node('classify.ts', file)).out
        const unhandled = (why: string) =>
          Effect.gen(function* () {
            yield* jj('new', 'main@origin')
            return yield* refuse(2, `${bookmark}: UNHANDLED ${file} in ${first}${why}`, 'A real conflict: resolve it on the line, then stage it again.')
          })
        if (kind === 'main' || kind === 'main-regen') yield* jj('restore', '--from', 'main@origin', file)
        // A lockfile alone is derived from the manifests: main's copy, rebuilt from the line's merged package.json files.
        else if (kind === 'lockfile' && files.length === 1) {
          yield* jj('restore', '--from', 'main@origin', file)
          if (!(yield* run('pnpm', ['install', '--lockfile-only', '--prefer-offline'])).ok) return yield* unhandled(' (pnpm install --lockfile-only failed)')
        }
        // Main's picture no longer matches the line's stamps: they go back to main's, and main retakes the group.
        else if (kind === 'capture') yield* jj('restore', '--from', 'main@origin', file, 'apps/web/artifacts/capture-stamps')
        else if (kind === 'line') yield* jj('resolve', '-r', first, '--tool', ':theirs', file)
        else if (kind === 'merge') {
          if (!(yield* node('resolve.ts', file)).ok) return yield* unhandled(' (a side changes lines, not only adds)')
        } else return yield* unhandled('')
      }
      yield* jj('squash', '--into', first, '-m', (yield* jjr('log', '-r', first, '--no-graph', '-T', 'description')).out)
    }
  })

  /** Stages one line and pushes it as `bookmark`; refuses with the shell's exit code and the reason. */
  const stage = Effect.fn('landing staging stage')(function* (line: {
    readonly tip: string
    readonly bookmark: string
    readonly forgetWorkspace?: string | undefined
  }) {
    const bookmark = line.bookmark
    const notes: Array<string> = (yield* removeStaleLock).map(note => `${bookmark}: ${note}`)
    yield* jj('git', 'fetch')
    // Land from commit ids: a bookmark moves under you (editor extensions, other workspaces, a fixer's push).
    if ((yield* jjr('bookmark', 'list', line.tip)).out !== '')
      return yield* refuse(
        1,
        `${bookmark}: '${line.tip}' is a bookmark; name the tip by its commit id`,
        'Pass the tip commit id: jj log -r <bookmark> -T commit_id.',
      )
    for (let attempt = 1; ; attempt++) {
      if ((yield* jjr('log', '-r', line.tip, '--no-graph', '-T', 'commit_id.short(12)')).out !== '') break
      if (attempt === 3) return yield* refuse(1, `${bookmark}: no revision ${line.tip}`, 'Check the commit id, then fetch: jj git fetch.')
      yield* Effect.sleep(Duration.seconds(input.retrySeconds ?? 20))
    }
    // A private bookmark follows the tip; only these rewrites move it. Never by change id: a fixer's git rebase keeps
    // jj's change-id header, so its copy would read as the line's newest version (2026-12-06, l-r38-share).
    const pin = `land-line-${bookmark}`
    if (!(yield* jj('bookmark', 'set', pin, '-r', line.tip, '--allow-backwards')).ok)
      return yield* refuse(1, `${bookmark}: cannot pin ${line.tip}`, 'Check the commit id.')

    return yield* Effect.gen(function* () {
      if (line.forgetWorkspace !== undefined) notes.push(`${bookmark}: ${yield* forget(line.forgetWorkspace)}`)
      const roots = (yield* jjr('log', '-r', `roots(main@origin..${pin})`, '--no-graph', '-T', 'commit_id.short(12)++" "')).out
        .split(' ')
        .filter(root => root !== '')
      for (const root of roots) yield* jj('rebase', '-s', root, '-d', 'main@origin')
      // classify.ts imports effect: a node workspace needs its dependencies before resolving.
      const nodeRepo = yield* fs.exists(path.join(input.repo, 'pnpm-lock.yaml')).pipe(Effect.orElseSucceed(() => false))
      const installed = yield* fs.exists(path.join(input.repo, 'node_modules/effect')).pipe(Effect.orElseSucceed(() => false))
      if (nodeRepo && !installed && !(yield* run('pnpm', ['install', '--offline', '--frozen-lockfile'])).ok)
        return yield* refuse(1, `${bookmark}: pnpm install failed`, 'Run pnpm install --offline --frozen-lockfile in the landing workspace.')
      yield* resolveConflicts(pin, bookmark)
      const left = (yield* jjr('log', '-r', `main@origin::${pin} & conflicts()`, '--no-graph', '-T', 'change_id.short()')).out
      if (left !== '') return yield* refuse(2, `${bookmark}: CONFLICTS left [${left}]`, 'Resolve them on the line, then stage it again.')
      let commit = (yield* jjr('log', '-r', pin, '--no-graph', '-T', 'commit_id.short(12)')).out
      yield* jj('new', commit)
      // The lander repairs derived files on the batch: only refresh dependencies when the line moved them.
      const deps = yield* jjr('diff', '--from', 'main@origin', '--to', commit, '--name-only', 'pnpm-lock.yaml', 'pnpm-workspace.yaml')
      if (nodeRepo && deps.out !== '' && !(yield* run('pnpm', ['install', '--offline', '--frozen-lockfile'])).ok)
        return yield* refuse(1, `${bookmark}: pnpm install failed`, 'Run pnpm install --offline --frozen-lockfile in the landing workspace.')
      // Size budgets: helpers never edit them; the measured build on the integrated tree decides.
      const raises = nodeRepo ? (yield* node('set-budgets.ts')).out : ''
      if (raises !== '') {
        yield* jj('describe', '-m', `build: size budgets for ${bookmark} on today's main\n\n${raises}\n\nChangelog: none`)
        commit = (yield* jj('log', '-r', '@', '--no-graph', '-T', 'commit_id.short(12)')).out
        notes.push(`${bookmark}: size budgets set on the integrated build`)
        yield* jj('new')
      }
      // Every revision decides its changelog line at landing (WH29): warned, not refused.
      if (nodeRepo) {
        const checked = yield* run('node', ['tooling/plans-check/main.ts', '--revset', `main@origin..${commit}`])
        const missing = `${checked.out}\n${checked.err}`.split('\n').filter(text => text.includes('missing-changelog')).length
        if (missing > 0)
          notes.push(
            `${bookmark}: WARNING ${String(missing)} revision(s) without a Changelog: line (node tooling/plans-check/main.ts --revset 'main@origin..${commit}' lists them)`,
          )
      }
      yield* jj('new', 'main@origin')
      yield* jj('bookmark', 'set', bookmark, '-r', commit, '--allow-backwards')
      if (!(yield* jj('git', 'push', '-b', bookmark)).ok)
        return yield* refuse(4, `${bookmark}: push refused`, `Push it by hand to see why: jj git push -b ${bookmark}.`)

      return { bookmark, commit, notes } satisfies StagedLine
    }).pipe(Effect.ensuring(Effect.ignore(unpin(pin))))
  })

  return { stage }
})
