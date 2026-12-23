import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Path, Schema } from 'effect'
import { buildCli, freePort, installation, notreOk, platform, serve } from './support/installation.ts'
import { type LongRunning, run, spawnLongRunning, succeeded } from './support/processes.ts'

/**
 * Taking a second machine out of the fleet: its worker joins over ssh, both machines are listed, and
 * `notre fleet drain <worker> --confirm` ends that worker with no process left on its machine. Moving the work a machine
 * holds to another one is not built; plans/31-deferred.md ("Fleet machine moves") lists what it has to prove.
 *
 * Opt-in, on the pattern `plugins/compute-ssh/test/ssh.system.test.ts` set: `pnpm test:acceptance` never reaches a second
 * machine, so without `NOTRECODE_HANDOFF_TARGET` (user@host, key in the ssh agent) this file returns before it touches one.
 * `NOTRECODE_HANDOFF_CALLBACK_HOST` is this machine's address as the other one dials it.
 */

const Drained = Schema.Struct({ workerId: Schema.String, outstanding: Schema.Number })

/** The `notre worker join <url> --token <t>` line `notre fleet enroll` prints. */
const joinCommandOf = (stdout: string) => {
  const line = stdout
    .trim()
    .split('\n')
    .find(candidate => candidate.startsWith('notre worker join '))
  assert.isDefined(line, `fleet enroll printed a join command:\n${stdout}`)
  const [, , , url, , enrollmentToken] = (line ?? '').split(' ')
  assert.isDefined(url)
  assert.isDefined(enrollmentToken)
  return { url: url ?? '', token: enrollmentToken ?? '' }
}

/** One command on the other machine, from this machine's shell. */
const ssh = (target: string, command: string, cwd: string) =>
  run('ssh', ['-4', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', target, command], { cwd, timeout: '3 minutes' })

const sshSucceeded = (target: string, command: string, cwd: string, what: string) =>
  Effect.flatMap(ssh(target, command, cwd), ran => succeeded(ran, `${what} (${target})`))

/** What runs on the other machine under `pid`, or an empty string: a worker replaces its command line with its title. */
const processOn = (target: string, pid: string, cwd: string) =>
  // `echo` answers for the machine: an ssh that never reached it must not read as "no process".
  Effect.map(sshSucceeded(target, `ps -ww -o command= -p ${pid}; echo asked`, cwd, `look for process ${pid}`), ran => {
    const lines = ran.stdout.trim().split('\n')
    assert.strictEqual(lines.at(-1), 'asked', `the other machine answered: ${ran.stdout}${ran.stderr}`)
    return lines.slice(0, -1).join('\n').trim()
  })

/**
 * Stops the worker this run started on the other machine, for a run that failed before the drain ended it: ending the ssh
 * client leaves it running there. The pid is the one its own ssh command printed, and the name is checked too, so a pid the
 * machine reused is never signalled.
 */
const stopRemoteWorker = (target: string, remote: LongRunning, workerId: string, cwd: string) =>
  Effect.gen(function* () {
    const pid = (yield* remote.lines).map(line => /^worker pid (\d+)$/u.exec(line)?.[1]).find(found => found !== undefined)
    if (pid === undefined) return
    yield* ssh(target, `ps -ww -o command= -p ${pid} | grep -q -- ${workerId} && kill ${pid}`, cwd)
    // Its ssh session ends with it, so this is the worker's own end and not only the signal being sent.
    yield* remote.exitCode.pipe(
      Effect.timeoutOrElse({
        duration: '30 seconds',
        orElse: () => Effect.die(new Error(`worker ${workerId} (pid ${pid}) on ${target} did not stop within 30 seconds of SIGTERM`)),
      }),
    )
  }).pipe(Effect.orDie)

describe('a second machine joins the fleet and leaves it', () => {
  it.live(
    'its worker joins over ssh, `notre fleet workers` lists both machines, and `notre fleet drain --confirm` ends it with no process left there',
    () =>
      Effect.gen(function* () {
        const settings = yield* Config.all({
          target: Config.String('NOTRECODE_HANDOFF_TARGET').pipe(Config.withDefault('')),
          callbackHost: Config.String('NOTRECODE_HANDOFF_CALLBACK_HOST').pipe(Config.withDefault('')),
          node: Config.String('NOTRECODE_HANDOFF_NODE').pipe(Config.withDefault('node')),
        })
        if (settings.target === '') {
          yield* Effect.log('machine-handoff: no second machine (set NOTRECODE_HANDOFF_TARGET=user@host)')
          return
        }

        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const cli = yield* buildCli
        const home = yield* installation()
        const secret = { NOTRECODE_SECRET_FLEET: 'handoff-token-7c2' }
        const remoteRoot = '.notrecode-handoff'

        // The home: the retained store. Each worker gets its own home, and the store is in neither of them.
        const port = yield* freePort
        yield* home.writeConfig({
          server: { host: '127.0.0.1', port, tokens: [{ token: 'secret:FLEET', participant: { id: 'owner', kind: 'human' } }] },
          plugins: { builtin: { fleet: { enabled: true, config: { listen: { host: '0.0.0.0', port: 0 }, leaseTtlMs: 4_000, heartbeatMs: 250 } } } },
        })
        const served = yield* serve(cli, home, secret)
        const enrolled = yield* notreOk(cli, home, ['fleet', 'enroll', '--remote-url', served.url], secret)
        const join = joinCommandOf(enrolled.stdout)
        // A worker dials out, so the join line names the address the coordinator bound: a wildcard here is the one to replace.
        const joinUrl = settings.callbackHost === '' ? join.url : join.url.replace(/0\.0\.0\.0|127\.0\.0\.1/u, settings.callbackHost)

        const localId = 'source-worker'
        const remoteId = 'target-worker'
        const local = yield* spawnLongRunning(
          'node',
          [cli, 'worker', 'join', joinUrl, '--token', join.token, '--id', localId, '--slots', '1', '--home', path.join(home.root, localId)],
          { cwd: home.root, env: home.env },
        )
        yield* local.waitFor(/^joined /)

        // The whole build, not only `notre.mjs`: that file loads the entry and the chunks next to it. An earlier run's copy goes
        // first, because `scp -r` into a directory that exists puts the build one level deeper.
        yield* Effect.addFinalizer(() => ssh(settings.target, `rm -rf ${remoteRoot}`, home.root).pipe(Effect.orDie))
        yield* sshSucceeded(settings.target, `rm -rf ${remoteRoot} && mkdir -p ${remoteRoot}`, home.root, 'prepare the target directory')
        yield* succeeded(
          yield* run('scp', ['-4', '-q', '-r', '-o', 'BatchMode=yes', path.dirname(cli), `${settings.target}:${remoteRoot}/cli`], { cwd: home.root }),
          'copy the CLI bundle to the target',
        )
        const remote: LongRunning = yield* spawnLongRunning(
          'ssh',
          [
            '-4',
            '-o',
            'BatchMode=yes',
            '-o',
            'ConnectTimeout=8',
            settings.target,
            `echo "worker pid $$"; exec ${settings.node} ${remoteRoot}/cli/notre.mjs worker join ${joinUrl} --token ${join.token} --id ${remoteId} --slots 1 --home ${remoteRoot}/home`,
          ],
          { cwd: home.root },
        )
        yield* Effect.addFinalizer(() => stopRemoteWorker(settings.target, remote, remoteId, home.root))
        const pid = (yield* remote.waitFor(/^worker pid \d+$/u)).replace('worker pid ', '')
        yield* remote.waitFor(/^joined /)
        assert.include(yield* processOn(settings.target, pid, home.root), remoteId, 'the pid the test follows is the worker')

        const listed = yield* notreOk(cli, home, ['fleet', 'workers', '--remote-url', served.url], secret)
        assert.include(listed.stdout, localId)
        assert.include(listed.stdout, remoteId)
        assert.isTrue(yield* fs.exists(path.join(home.home, 'data', 'notrecode.sqlite')), 'the home holds the store')
        assert.isFalse(yield* fs.exists(path.join(home.root, localId, 'data', 'notrecode.sqlite')), 'a worker must not hold a store of its own')
        const remoteStore = yield* sshSucceeded(
          settings.target,
          `if test -e ${remoteRoot}/home/data/notrecode.sqlite; then echo store; else echo none; fi`,
          home.root,
          'look for a store in the worker home',
        )
        assert.strictEqual(remoteStore.stdout.trim(), 'none', 'the worker on the other machine must not hold a store of its own')

        const drained = yield* notreOk(cli, home, ['fleet', 'drain', remoteId, '--confirm', '--json', '--remote-url', served.url], secret)
        assert.deepStrictEqual(
          yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Drained))(drained.stdout.trim()),
          { workerId: remoteId, outstanding: 0 },
          'an idle worker is drained with nothing outstanding',
        )
        yield* remote.exitCode
        assert.strictEqual(yield* processOn(settings.target, pid, home.root), '', 'the drained worker left no process on its machine')

        const after = yield* notreOk(cli, home, ['fleet', 'workers', '--remote-url', served.url], secret)
        assert.include(after.stdout, localId, 'the other worker still serves')
        assert.notInclude(after.stdout, remoteId, 'the drained worker is out of the fleet')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Two worker boots (one over ssh), a CLI copy to the other machine and one drain.
    300_000,
  )
})
