import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, type Scope } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre leftovers` on a scratch installation with one real leftover: a thread workspace whose thread was archived, so
 * the workspace owner lists it, the default grace period still leaves it alone, and a removal takes it only while a
 * fresh scan with the same threshold still lists it. Recorded under `apps/cli/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const identity = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
}

/** `git <args>` in `cwd`; a non-zero exit dies with what git printed. */
const git = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('git', args, { cwd, env: identity, extendEnv: true, stdin: 'ignore', stdout: 'ignore' }))
        return yield* handle.exitCode
      }),
    )
    if (Number(exitCode) !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')} exited ${Number(exitCode)}`))
  })

const idPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu

/** Ids, epochs and the scratch paths become placeholders, so two runs of a recording diff cleanly. */
const placeholders = (text: string, dirs: Scratch): ReadonlyArray<readonly [string, string]> => [
  [dirs.home, '<home>'],
  [dirs.project, '<project>'],
  ...(text.includes(`${dirs.project}-threads`) ? [[`${dirs.project}-threads`, '<project>-threads'] as const] : []),
  ...[...new Set([...text.matchAll(idPattern)].map(match => match[0]))].map((id, index): readonly [string, string] => [id, `<id${index + 1}>`]),
]

const scrub = (text: string) => text.replace(/\b1[6-9]\d{11}\b/gu, '<ms>')

const session = (dirs: Scratch) => {
  const lines: Array<string> = []
  return {
    lines,
    run: (args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args })

        // The dimmed second lines (`its thread … was archived on …`) go to stderr, so a transcript keeps both streams.
        const body = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(part => part !== '').join('\n')
        const rendered = result.failure === undefined ? body : `${body}\nerror: ${result.failure.message}\nhint: ${result.failure.hint}\n`
        lines.push(`$ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered.trimEnd()}`)
        return result
      }),
    text: () => scrub(lines.join('\n\n')),
  }
}

/** A project git repository with one commit: the workspace plugin reaches a git repository through a jj workspace. */
const projectRepo = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* git(['init', '-q', '-b', 'main', '.'], dirs.project)
    yield* fs.writeFileString(`${dirs.project}/README.md`, 'base\n')
    yield* git(['add', '.'], dirs.project)
    yield* git(['commit', '-qm', 'base'], dirs.project)
  })

describe('notre leftovers on a clean installation', () => {
  live(
    'prints `✓ nothing left over` first, with no blank lines from the kinds that have nothing to report',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const empty = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['leftovers'] })
        assert.isTrue(empty.success, empty.output)
        // The kind lines' dimmed message goes to stderr; a terminal shows both streams in order.
        const lines = empty.output.split('\n')
        assert.strictEqual(lines[0], '✓ nothing left over', empty.output)
        // A kind with a null message used to render its `  {message}` status template as two spaces: one blank line each.
        assert.deepStrictEqual(
          lines.filter(line => line.trim() === '' && line !== ''),
          [],
          `no whitespace-only line: ${JSON.stringify(empty.output)}`,
        )
      }).pipe(Effect.orDie),
    // One CLI boot on a fresh home.
    60_000,
  )
})

describe('notre leftovers: preview and removal', () => {
  live(
    'lists a workspace whose thread was archived (not before its grace period), removes it, then answers a stale id',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dirs = yield* scratch
        yield* projectRepo(dirs)
        const transcript = session(dirs)

        const created = yield* transcript.run(['threads', 'new', 'old workspace owner'])
        assert.isTrue(created.success, created.output)
        const thread = created.stdout.trim().split('\n')[0] ?? ''
        const workspace = yield* transcript.run(['workspaces', 'create', thread])
        assert.isTrue(workspace.success, workspace.output)
        const path = workspace.stdout.trim().split('\n')[0] ?? ''
        assert.match(path, /thread-/u, `workspaces create printed its path: ${workspace.output}`)
        // A script reads `--json` whole, stderr folded in or not: the human undo line belongs to the human rendering only.
        const scripted = yield* transcript.run(['threads', 'new', 'scripted workspace owner'])
        const scriptedThread = scripted.stdout.trim().split('\n')[0] ?? ''
        const json = yield* transcript.run(['workspaces', 'create', scriptedThread, '--json'])
        assert.isTrue(json.success, json.output)
        assert.strictEqual(JSON.parse(json.stdout).thread, scriptedThread)
        assert.strictEqual(json.output.trim(), json.stdout.trim(), `--json prints the workspace and nothing else: ${json.output}`)
        assert.isTrue((yield* transcript.run(['workspaces', 'remove', scriptedThread, '--yes'])).success)
        const archived = yield* transcript.run(['threads', 'archive', thread])
        assert.isTrue(archived.success, archived.output)

        // The default grace period is 7 days: a workspace archived a minute ago is not a leftover yet.
        const waiting = yield* transcript.run(['leftovers'])
        assert.include(waiting.stdout, '✓ nothing left over')

        // Nor is it due for the automatic clean-up, which is off: the list says so and removes nothing.
        const automatic = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['leftovers', '--automatic'] })
        assert.isTrue(automatic.success, automatic.output)
        assert.include(automatic.stdout, 'automatic clean-up: 0 would go now')

        const preview = yield* transcript.run(['leftovers', '--older-than-days', '0'])
        assert.isTrue(preview.success, preview.output)
        assert.include(preview.stdout, `workspace:${thread}`)
        assert.include(preview.output, 'was archived on')
        assert.include(preview.output, 'removing it deletes the workspace')
        assert.isTrue(yield* fs.exists(path), 'a preview deletes nothing')

        const previewText = transcript.text()
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'leftovers-preview',
          command: 'notre threads new|archive, workspaces create, leftovers (one session)',
          text: previewText,
          replace: placeholders(previewText, dirs),
        })

        transcript.lines.length = 0
        const removed = yield* transcript.run(['leftovers', 'remove', `workspace:${thread}`, '--older-than-days', '0', '--yes'])
        assert.isTrue(removed.success, removed.output)
        assert.include(removed.output, 'removed')
        assert.include(removed.output, 'Workspace forgotten and its folder deleted.')
        assert.isFalse(yield* fs.exists(path), 'a removal deletes the workspace folder')
        const stale = yield* transcript.run(['leftovers', 'remove', `workspace:${thread}`, '--older-than-days', '0', '--yes'])
        assert.isTrue(stale.success, 'a stale id is an outcome, not a failure')
        assert.include(stale.output, 'kept')
        assert.include(stale.output, 'Not a current leftover')
        const after = yield* transcript.run(['leftovers', '--older-than-days', '0'])
        assert.include(after.stdout, '✓ nothing left over')
        const list = yield* transcript.run(['workspaces', 'list'])
        assert.include(list.stdout, 'no thread workspaces yet')

        const removeText = transcript.text()
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'leftovers-remove',
          command: 'notre leftovers remove --older-than-days 0 --yes, then leftovers (one session)',
          text: removeText,
          replace: placeholders(removeText, dirs),
        })
      }),
    // A git repo, a jj workspace through the real plugin, and six CLI boots.
    90_000,
  )
})
