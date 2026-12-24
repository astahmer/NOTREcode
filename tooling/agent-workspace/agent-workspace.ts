import { Duration, Effect, Exit, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * One jj workspace per agent, at `<repo-parent>/agent-<name>`: its own `@`, its own files, its own `node_modules`.
 * Every jj call goes through `run`, so a test can point the tool at a scratch repository and its own jj config.
 */

class AgentWorkspaceError extends Schema.TaggedError<AgentWorkspaceError>()('AgentWorkspaceError', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const workspacePrefix = 'agent-'

const namePattern = /^[a-z0-9][a-z0-9-]{0,47}$/

/** A commit that only this workspace keeps: reachable from its `@`, from no bookmark, remote bookmark or other workspace. */
interface HeldChange {
  readonly changeId: string
  readonly commitId: string
  readonly description: string
  readonly workingCopy: boolean
}

interface AgentWorkspace {
  readonly name: string
  readonly root: string
  readonly changeId: string
  readonly held: ReadonlyArray<HeldChange>
}

interface Context {
  /** Any directory inside the repository's current workspace. */
  readonly cwd: string
  /** Extra environment for every spawned command (tests set `JJ_CONFIG`). */
  readonly env?: Record<string, string> | undefined
}

interface Command {
  readonly context: Context
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd?: string | undefined
}

const run = (input: Command) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make(input.command, [...input.args], { cwd: input.cwd ?? input.context.cwd, env: input.context.env, extendEnv: true }),
      )
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 3 },
      )
      if (Number(exitCode) !== 0) {
        return yield* new AgentWorkspaceError({
          message: `\`${input.command} ${input.args.join(' ')}\` exited ${Number(exitCode)}: ${stderr.trim() || stdout.trim()}`,
          hint: `Run the same command in ${input.cwd ?? input.context.cwd} to see the full error.`,
        })
      }

      return stdout
    }),
  ).pipe(
    Effect.catchTag('PlatformError', error =>
      Effect.fail(
        new AgentWorkspaceError({
          message: `Could not start \`${input.command}\`: ${error.message}`,
          hint: `Check that \`${input.command}\` is on PATH.`,
        }),
      ),
    ),
    Effect.withSpan('process run', { attributes: { command: input.command, subcommand: input.args.find(arg => !arg.startsWith('-')) ?? '' } }),
  )

const jj = (context: Context, args: ReadonlyArray<string>, cwd?: string) =>
  run({ context, command: 'jj', args: ['--no-pager', '--color', 'never', ...args], cwd })

/**
 * A read of a revision, a bookmark or the workspace list: none of it changes with an edit jj has not recorded, so it takes
 * `--ignore-working-copy` and writes no operation. The held-work read below keeps its snapshot, because a workspace's
 * unrecorded edits are exactly what it must see before someone forgets that workspace.
 */
const jjRead = (context: Context, args: ReadonlyArray<string>, cwd?: string) => jj(context, ['--ignore-working-copy', ...args], cwd)

const validateName = (name: string) =>
  namePattern.test(name)
    ? Effect.succeed(name)
    : Effect.fail(
        new AgentWorkspaceError({
          message: `Invalid agent name "${name}".`,
          hint: 'Use lowercase letters, digits and dashes, starting with a letter or digit (at most 48 characters).',
        }),
      )

/** The current workspace's root and the directory agent workspaces are created in (its parent). */
const locate = Effect.fn('agent-workspace locate')(function* (context: Context) {
  const path = yield* Path.Path
  const root = (yield* jj(context, ['workspace', 'root'])).trim()

  return { root, parent: path.dirname(root) }
})

const fieldSeparator = '\u001f'

const listTemplate = `name ++ "${fieldSeparator}" ++ root ++ "${fieldSeparator}" ++ target.change_id().short(12) ++ "\\n"`

const heldTemplate = `change_id.short(12) ++ "${fieldSeparator}" ++ commit_id.short(12) ++ "${fieldSeparator}" ++ description.first_line() ++ "\\n"`

const parseLines = (output: string) =>
  output
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => line.split(fieldSeparator))

/** Where agents integrate: a new workspace starts there, not on whatever local line the caller's `@` sits on. */
const trunkBookmark = 'main@origin'

const fallbackBase = 'trunk()'

/** A missing remote bookmark makes `jj log -r main@origin` fail; finding out whether it exists is a probe, not an error. */
const revsetExists = (context: Context, revset: string) =>
  Effect.map(Effect.exit(jjRead(context, ['log', '--no-graph', '-r', revset, '-T', 'commit_id'])), Exit.isSuccess)

/**
 * The base every new workspace is created on: `main@origin` when that bookmark exists, else jj's `trunk()`, else the
 * `--base` revset. Resolved before the workspace exists, so its change id and description can be printed.
 */
const resolveBase = Effect.fn('base resolve')(function* (input: { readonly context: Context; readonly base?: string | undefined }) {
  const revision = input.base ?? ((yield* revsetExists(input.context, trunkBookmark)) ? trunkBookmark : fallbackBase)
  const lines = parseLines(yield* jjRead(input.context, ['log', '--no-graph', '-r', revision, '-T', heldTemplate]))
  if (lines.length !== 1) {
    return yield* new AgentWorkspaceError({
      message: `The base revset \`${revision}\` matched ${lines.length} commits; it must match exactly one.`,
      hint: 'Pass a single revision, for example `--base main@origin` or `--base <change id>`.',
    })
  }

  const [changeId = '', commitId = '', description = ''] = lines[0] ?? []
  return { revision, changeId, commitId, description }
})

/**
 * Snapshots the workspace (a jj command run inside it records its files), then lists the non-empty commits that would
 * become unreachable work if the workspace were forgotten: nothing but its `@` keeps them.
 */
const heldChanges = Effect.fn('held changes')(function* (context: Context, input: { readonly name: string; readonly root: string; readonly changeId: string }) {
  const fs = yield* FileSystem.FileSystem
  const revset = `(::${input.name}@ ~ ::(bookmarks() | remote_bookmarks() | (working_copies() ~ ${input.name}@))) ~ empty()`
  // A folder deleted by hand cannot be snapshotted: read its last recorded state from the caller's workspace.
  const cwd = (yield* fs.exists(input.root)) ? input.root : undefined
  const output = yield* jj(context, ['log', '--no-graph', '-r', revset, '-T', heldTemplate], cwd)

  return parseLines(output).map(([changeId = '', commitId = '', description = '']): HeldChange => ({
    changeId,
    commitId,
    description,
    workingCopy: changeId === input.changeId,
  }))
})

const describeHeld = (held: ReadonlyArray<HeldChange>) =>
  held
    .map(change => `${change.changeId} ${change.description || '(no description)'}${change.workingCopy ? ' [uncommitted, in @]' : ' [not on any bookmark]'}`)
    .join('; ')

const list = Effect.fn('agent-workspace list')(function* (context: Context) {
  const workspaces = parseLines(yield* jjRead(context, ['workspace', 'list', '-T', listTemplate])).filter(([name = '']) => name.startsWith(workspacePrefix))
  return yield* Effect.forEach(workspaces, ([name = '', root = '', changeId = '']) =>
    Effect.map(heldChanges(context, { name, root, changeId }), (held): AgentWorkspace => ({ name, root, changeId, held })),
  )
})

interface Created {
  readonly name: string
  readonly root: string
  readonly base: { readonly revision: string; readonly changeId: string; readonly commitId: string; readonly description: string }
  readonly createMillis: number
  readonly installMillis: number | undefined
}

const create = Effect.fn('agent-workspace create')(function* (input: {
  readonly context: Context
  readonly name: string
  readonly base?: string | undefined
  readonly install: boolean
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const name = `${workspacePrefix}${yield* validateName(input.name)}`
  const { parent } = yield* locate(input.context)
  const root = path.join(parent, name)
  if (yield* fs.exists(root)) {
    return yield* new AgentWorkspaceError({
      message: `${root} already exists.`,
      hint: `Reuse it, pick another name, or run \`pnpm run agent:workspace --remove ${input.name}\` first.`,
    })
  }
  const base = yield* resolveBase({ context: input.context, base: input.base })
  const add = ['workspace', 'add', '--name', name, '--revision', base.revision, root]
  // `workspace add` holds the repository's lock until its last file is written; `sparse reset` writes them under the new
  // workspace's own lock (plugins/workspace/src/checkout.ts). A sparse checkout passes its own patterns on.
  const whole = (yield* jjRead(input.context, ['sparse', 'list'])).trim() === '.'
  const [created] = yield* Effect.timed(
    whole ? Effect.andThen(jj(input.context, [...add, '--sparse-patterns', 'empty']), jj(input.context, ['sparse', 'reset'], root)) : jj(input.context, add),
  )
  const installMillis = input.install && (yield* fs.exists(path.join(root, 'pnpm-lock.yaml'))) ? yield* install(input.context, root) : undefined

  return {
    name,
    root,
    base,
    createMillis: Duration.toMillis(created),
    installMillis,
  } satisfies Created
})

/**
 * The same install the thread setup script runs: pnpm clones every package from the shared store (APFS clonefile with
 * `packageImportMethod: clone-or-copy`), so a full `node_modules` costs seconds and tens of megabytes, not gigabytes.
 */
const install = (context: Context, root: string) =>
  Effect.map(Effect.timed(run({ context, command: 'pnpm', args: ['install', '--frozen-lockfile', '--prefer-offline'], cwd: root })), ([duration]) =>
    Duration.toMillis(duration),
  )

const remove = Effect.fn('agent-workspace remove')(function* (input: { readonly context: Context; readonly name: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const name = `${workspacePrefix}${yield* validateName(input.name)}`
  const { parent } = yield* locate(input.context)
  const workspace = (yield* list(input.context)).find(entry => entry.name === name)
  if (workspace === undefined) {
    return yield* new AgentWorkspaceError({
      message: `No jj workspace named ${name}.`,
      hint: 'Run `pnpm run agent:workspace --list` to see the agent workspaces of this repository.',
    })
  }
  if (workspace.held.length > 0) {
    return yield* new AgentWorkspaceError({
      message: `${name} holds ${workspace.held.length} change(s) nothing else keeps: ${describeHeld(workspace.held)}.`,
      hint: `Land them first (squash or rebase onto a bookmark, or let another workspace build on them), or abandon them in ${workspace.root}; then remove again.`,
    })
  }
  yield* jj(input.context, ['workspace', 'forget', name])
  const expected = path.join(parent, name)
  // Delete only the folder this tool would have created; a workspace added elsewhere by hand is forgotten, not deleted.
  if (workspace.root === expected || (yield* realPathOrSelf(workspace.root)) === (yield* realPathOrSelf(expected))) {
    yield* fs
      .remove(expected, { recursive: true })
      .pipe(
        Effect.mapError(
          error =>
            new AgentWorkspaceError({ message: `Forgot ${name} but could not delete ${expected}: ${error.message}`, hint: `Delete ${expected} by hand.` }),
        ),
      )
    return { name, root: workspace.root, deleted: true }
  }

  return { name, root: workspace.root, deleted: false }
})

const realPathOrSelf = Effect.fn('real path or self')(function* (target: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => target))
})

export class AgentWorkspaces {
  static readonly create = create
  static readonly list = list
  static readonly remove = remove
  static readonly describeHeld = describeHeld
}
