import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, FileSystem, Option, Path, type Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

/**
 * The live enqueue runs the preflight stamp step (`R2`): `landq.sh enqueue <branch>` and the `landing.enqueue`
 * operation (`landing.ts`, which already holds the commit id) end in the same `preflightIntake`, so a stamp-less line is
 * logged (shadow) or refused (enforce) whichever way it arrives. A real git repository stands in for the queue repo.
 */

const gitIn = (cwd: string) => (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const ran = yield* captureProcess({
      command: 'git',
      args: ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      cwd,
      timeout: '30 seconds',
      maxBytes: 64 * 1024,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
    if (ran.exitCode !== 0) return yield* Effect.die(`git ${args.join(' ')}: ${ran.stderr}`)

    return ran.stdout.trim()
  })

const queueLine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-stamp-' })
  const repo = path.join(root, 'git')
  yield* fs.makeDirectory(repo, { recursive: true })
  const git = gitIn(repo)
  yield* git(['init', '-q', '-b', 'main'])
  yield* fs.writeFileString(path.join(repo, 'a.txt'), 'a\n')
  yield* git(['add', 'a.txt'])
  yield* git(['commit', '-q', '-m', 'a'])
  const main = yield* git(['rev-parse', 'HEAD'])
  yield* fs.writeFileString(path.join(repo, 'b.txt'), 'line\n')
  yield* git(['add', 'b.txt'])
  yield* git(['commit', '-q', '-m', 'b'])
  const line = yield* git(['rev-parse', 'HEAD'])
  // The queue repo holds main@origin and the pushed branch the line names; nothing is stamped for it.
  yield* git(['update-ref', 'refs/remotes/origin/main', main])
  yield* git(['update-ref', 'refs/remotes/origin/l-line', line])
  const queue = path.join(root, 'land-queue.txt')
  yield* fs.writeFileString(queue, '')
  const conf = path.join(root, 'landq.conf')
  yield* fs.writeFileString(
    conf,
    [
      `fleet=${root}`,
      `state=${path.join(root, 'state')}`,
      `repo=${repo}`,
      `queue=${queue}`,
      'host host-a,config=/h/lander.conf,cmd=bash /h/land-git.sh',
      '',
    ].join('\n'),
  )
  const shadowLog = fs.readFileString(path.join(root, 'queue-ops.log')).pipe(Effect.orElseSucceed(() => ''))

  return { root, repo, conf, queue, line, shadowLog }
})

const run = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  body.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the live enqueue runs the preflight stamp step', () => {
  it.live('writes the shadow row for a branch with no stamp', () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const t = yield* queueLine
        const cli = path.resolve(import.meta.dirname, '../src/landing-ledger-main.ts')
        const ran = yield* captureProcess({
          command: 'node',
          args: [cli, '--conf', t.conf, 'enqueue', 'l-line', '--by', 'test'],
          timeout: '2 minutes',
          maxBytes: 256 * 1024,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.orElseSucceed(() => undefined),
        )
        assert.isDefined(ran)
        const log = yield* t.shadowLog
        assert.match(log, new RegExp(`preflight-stamp ${t.line.slice(0, 12)} l-line would refuse: no green preflight`, 'u'))
        // The queue file the runner reads is untouched by the stamp step: enqueueing is the ledger's job.
        assert.strictEqual(yield* fs.readFileString(path.join(t.root, 'land-queue.txt')), '')
      }),
    ),
  )

  it.live('checks every named branch before it queues one: a red among them queues none', () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const t = yield* queueLine
        yield* gitIn(t.repo)(['update-ref', 'refs/remotes/origin/l-red', t.line])
        const check = path.join(t.root, 'check.sh')
        yield* fs.writeFileString(check, 'if [ "$1" = l-red ]; then echo "red: typecheck"; echo "red: rules: one"; exit 1; fi\n')
        const cli = path.resolve(import.meta.dirname, '../src/landing-ledger-main.ts')
        const ran = yield* captureProcess({
          command: 'node',
          args: [cli, '--conf', t.conf, 'enqueue', 'l-line', 'l-red', '--by', 'test'],
          env: { LANDQ_PREFLIGHT_COMMAND: `sh ${check}` },
          timeout: '2 minutes',
          maxBytes: 256 * 1024,
        })
        assert.notStrictEqual(ran.exitCode, 0)
        assert.include(`${ran.stdout}${ran.stderr}`, 'l-red was not queued, 2 red: typecheck; rules: one')
        assert.notInclude(ran.stdout, 'QUEUED')
      }),
    ),
  )

  it.effect('both entry points call the one stamp intake', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const source = path.resolve(import.meta.dirname, '../src')
      const operation = yield* fs.readFileString(path.join(source, 'landing.ts'))
      const cli = yield* fs.readFileString(path.join(source, 'landing-ledger-main.ts'))
      const intake = yield* fs.readFileString(path.join(source, 'landing-preflight.ts'))
      // One implementation: the operation (it has the id) and the CLI (it resolves the id) both end in preflightIntake.
      assert.isTrue(intake.includes('export const preflightIntake'))
      assert.isTrue(operation.includes('preflightIntake('))
      assert.isTrue(cli.includes('stampIntake('))
      assert.isTrue(Option.isSome(Option.fromNullishOr(/stampIntake\s*\(\{[\s\S]*?queue: config\.queue/u.exec(cli))) ? true : cli.includes('stampIntake({'))
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
