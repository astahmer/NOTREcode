import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { WorkStamp } from '../src/work-stamp.ts'

/**
 * WH25 through the queue CLI: `landq.sh enqueue <branch> --by thread-<id>` reads the work that thread is linked to and
 * leaves it beside the ledger, as `landing.enqueue` does, so the lander stamps `Work-Item` on each revision that names
 * none. `LANDQ_WORK_LINKS` stands in for `notre workstream thread --remote`: a command that prints the thread's links.
 */

const exec = (input: { readonly cwd?: string; readonly command: string; readonly args: ReadonlyArray<string>; readonly env?: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* captureProcess({ ...input, timeout: '2 minutes', maxBytes: 256 * 1024 }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    )
  })

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(exec({ cwd, command: 'git', args: ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args] }), ran =>
    ran.exitCode === 0 ? Effect.succeed(ran.stdout.trim()) : Effect.die(`git ${args.join(' ')}: ${ran.stderr}`),
  )

const queueLine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-work-' })
  const repo = path.join(root, 'git')
  yield* fs.makeDirectory(repo, { recursive: true })
  yield* git(repo, ['init', '-q', '-b', 'main'])
  yield* fs.writeFileString(path.join(repo, 'a.txt'), 'a\n')
  yield* git(repo, ['add', 'a.txt'])
  yield* git(repo, ['commit', '-q', '-m', 'a'])
  const main = yield* git(repo, ['rev-parse', 'HEAD'])
  yield* fs.writeFileString(path.join(repo, 'b.txt'), 'b\n')
  yield* git(repo, ['add', 'b.txt'])
  yield* git(repo, ['commit', '-q', '-m', 'feat: b\n\nChangelog: none'])
  yield* git(repo, ['update-ref', 'refs/remotes/origin/main', main])
  yield* git(repo, ['update-ref', 'refs/remotes/origin/l-line', yield* git(repo, ['rev-parse', 'HEAD'])])
  const conf = path.join(root, 'landq.conf')
  yield* fs.writeFileString(
    conf,
    [`fleet=${root}`, `state=${path.join(root, 'state')}`, `repo=${repo}`, 'host host-a,config=/h/lander.conf,cmd=bash /h/land-git.sh', ''].join('\n'),
  )
  const links = path.join(root, 'links.sh')
  // Prints the links of the thread it is asked about, and records which one that was.
  yield* fs.writeFileString(links, `echo "$1" > "${path.join(root, 'asked')}"\necho '{"threadId":"t","nodes":[{"id":"aaaa0001"},{"id":"ws-not-an-id"}]}'\n`)
  const cli = path.resolve(import.meta.dirname, '../src/landing-ledger-main.ts')
  // `LANDQ_NO_START=1`: `enqueue` starts the consumer when `landq.sh` exported `LANDQ_LAUNCHER`, and the child inherits
  // this process's environment (`captureProcess` extends it). A consumer started here writes its log and state into
  // `landq/`, which is this test's temp root: removing it then fails with ENOTEMPTY, as it did on a lander's own run.
  const enqueue = (input: { readonly by: string; readonly linksCommand: string }) =>
    exec({
      command: 'node',
      args: [cli, '--conf', conf, 'enqueue', 'l-line', '--by', input.by],
      env: { LANDQ_WORK_LINKS: input.linksCommand, LANDQ_NO_START: '1' },
    })
  const sidecar = WorkStamp.file({ join: path.join, directory: path.join(root, 'landq'), branch: 'l-line' })

  return { root, repo, links, enqueue, sidecar, message: yield* git(repo, ['log', '-1', '--format=%B', 'refs/remotes/origin/l-line']) }
})

describe('landq.sh enqueue stamps the queuing thread’s work', () => {
  it.live(
    'leaves the linked ids for the lander, which adds Work-Item to the revision that names none',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const t = yield* queueLine
        const ran = yield* t.enqueue({ by: 'thread-0b952ad3', linksCommand: `sh ${t.links}` })
        assert.strictEqual(ran.exitCode, 0, ran.stderr)
        assert.match(ran.stdout, /^QUEUED \d+ l-line$/mu)
        assert.strictEqual((yield* fs.readFileString(path.join(t.root, 'asked'))).trim(), '0b952ad3', 'the thread named by --by')
        const items = WorkStamp.read(yield* fs.readFileString(t.sidecar))
        assert.deepStrictEqual(items, ['aaaa0001'])
        // What the lander writes while it replays the line (carry-change-ids): the commit now names its work.
        assert.match(WorkStamp.stamp(t.message, items), /^Changelog: none\nWork-Item: aaaa0001$/mu)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'queues the line unstamped, with a warning, when the links cannot be read',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const t = yield* queueLine
        const ran = yield* t.enqueue({ by: 'thread-0b952ad3', linksCommand: 'false' })
        assert.strictEqual(ran.exitCode, 0, ran.stderr)
        assert.match(ran.stdout, /^QUEUED \d+ l-line$/mu)
        assert.include(ran.stdout, '1 of 1 revisions of l-line name no work')
        assert.isFalse(yield* fs.exists(t.sidecar))
        const other = yield* t.enqueue({ by: 'astahmer', linksCommand: `sh ${t.links}` })
        assert.strictEqual(other.exitCode, 0, other.stderr)
        assert.isFalse(yield* fs.exists(t.sidecar), 'no thread queued it, so nothing to stamp')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )
})
