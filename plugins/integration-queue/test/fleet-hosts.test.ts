import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Result, Schema, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { type LanderHost, FleetHost, hostFromSetting, makeLandingHosts, ProbeRules } from '../src/landing-hosts.ts'

/**
 * Transport (integration-queue-step2 S5): the lander probe the shell's `probe_lander` makes, with its cache, its reasons
 * and the env file every later ssh reads; one case runs the real remote script in bash against a scratch lander.
 */
const host: LanderHost = { name: 'host-a', config: '/conf/lander.conf', command: 'bash /fleet/bin/land-git.sh', local: false }

const fixture = (answers: { reachable?: boolean; ok?: boolean; output?: string }, requirePush = false) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000_000_000_000)
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-hosts-' })
    const calls: Array<string> = []
    const hosts = yield* makeLandingHosts({
      directory,
      conf: '/fleet/landq.conf',
      ttlSeconds: 600,
      requirePush,
      transport: {
        reachable: target => Effect.sync(() => (calls.push(`reach ${target.name}`), answers.reachable ?? true)),
        run: target => Effect.sync(() => (calls.push(`run ${target.name}`), { ok: answers.ok ?? true, output: answers.output ?? '' })),
      },
    })
    const read = (file: string) => fs.readFileString(path.join(directory, file))

    return { hosts, calls, read }
  })

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('fleet hosts', () => {
  it.effect('keeps a passing probe and its paths for the TTL, then probes again', () =>
    run(
      Effect.gen(function* () {
        const { hosts, calls, read } = yield* fixture({ output: '@env LANDER_CLONE=/c\n@env LANDER_WT=/w' })
        assert.isTrue(Option.isNone(yield* hosts.probe(host, false)))
        assert.strictEqual(yield* read('host-a.env'), 'LANDER_CLONE=/c\nLANDER_WT=/w\n')
        assert.strictEqual(yield* read('host-a'), '1000000000|ok\n')
        assert.isTrue(Option.isNone(yield* hosts.probe(host, false)))
        assert.deepStrictEqual(calls, ['reach host-a', 'run host-a'], 'a fresh ok is not probed again')
        yield* TestClock.adjust('601 seconds')
        yield* hosts.probe(host, false)
        assert.strictEqual(calls.length, 4)
        yield* hosts.probe(host, true)
        assert.strictEqual(calls.length, 6, 'force skips the cache')
        yield* hosts.forget('host-a')
        assert.isTrue(Option.isNone(yield* hosts.last('host-a')))
      }),
    ),
  )

  it.effect('caches an unreachable host and names every reason as the shell does', () =>
    run(
      Effect.gen(function* () {
        const down = yield* fixture({ reachable: false })
        assert.deepStrictEqual(yield* down.hosts.probe(host, false), Option.some('unreachable'))
        assert.deepStrictEqual(yield* down.hosts.probe(host, false), Option.some('unreachable'))
        assert.deepStrictEqual(down.calls, ['reach host-a'])
        const key = yield* fixture({ ok: false, output: 'missing-config:LANDER_WT' })
        assert.deepStrictEqual(
          yield* key.hosts.probe(host, false),
          Option.some(
            'missing-config:LANDER_WT (write /conf/lander.conf on host-a with node tooling/land-queue/setup-lander.ts, and name it in /fleet/landq.conf: host host-a,config=…,cmd=…)',
          ),
        )
        const silent = yield* fixture({ ok: false, output: '' })
        assert.deepStrictEqual(yield* silent.hosts.probe(host, false), Option.some('cannot-fetch'))
        const push = yield* fixture({ ok: false, output: '' }, true)
        assert.deepStrictEqual(yield* push.hosts.probe(host, false), Option.some('cannot-push'))
        const unnamed = yield* fixture({})
        assert.isTrue(Option.exists(yield* unnamed.hosts.probe({ ...host, config: '' }, false), why => why.startsWith('missing-config (write its lander.conf')))
        assert.deepStrictEqual(unnamed.calls, ['reach host-a'], 'a host line without config= runs nothing there')
      }),
    ),
  )

  it('reads the land script from the command and explains what to deploy', () => {
    assert.strictEqual(ProbeRules.script('LANDER_X=1 bash /fleet/bin/land-git.sh'), '/fleet/bin/land-git.sh')
    assert.strictEqual(
      ProbeRules.explain('missing-scripts:tooling/land-shard/shard-unit.ts', host, 'c'),
      'missing-scripts:tooling/land-shard/shard-unit.ts (deploy main: the gate runs its helpers from the gated tree)',
    )
    assert.strictEqual(ProbeRules.explain('no-origin-main', host, 'c'), 'no-origin-main')
    assert.strictEqual(
      ProbeRules.explain('old-node:v24.21.0, main pins v24.22.3', host, 'c'),
      'old-node:v24.21.0, main pins v24.22.3 (update Node on host-a, or point its LANDER_PATH at a current one with node tooling/land-queue/setup-lander.ts --path)',
    )
  })

  it('rejects an invalid fleet host setting and fills the probe fields it leaves unset', () => {
    const decoded = Schema.decodeUnknownResult(FleetHost)({ name: 'host-a', config: '/conf/lander.conf' })
    assert.isTrue(Result.isSuccess(decoded))
    if (Result.isFailure(decoded)) return assert.fail(decoded.failure.message)
    assert.deepStrictEqual(hostFromSetting({ host: decoded.success, landerConfig: '/fallback.conf', landCommand: 'bash /fallback.sh' }), {
      name: 'host-a',
      ssh: 'host-a',
      config: '/conf/lander.conf',
      command: 'bash /fallback.sh',
    })
    assert.isTrue(Result.isFailure(Schema.decodeUnknownResult(FleetHost)({ name: '../host' })))
    assert.isTrue(Result.isFailure(Schema.decodeUnknownResult(FleetHost)({ name: 'host-a', config: 'relative/lander.conf' })))
    assert.isTrue(Result.isFailure(Schema.decodeUnknownResult(FleetHost)({ name: 'host-a', ssh: 'host a' })))
  })

  it.effect('probes a host resolved from the fleet setting', () =>
    run(
      Effect.gen(function* () {
        const decoded = Schema.decodeUnknownResult(FleetHost)({ name: 'host-a', config: '/conf/lander.conf', command: 'bash /fleet/bin/land-git.sh' })
        assert.isTrue(Result.isSuccess(decoded))
        if (Result.isFailure(decoded)) return assert.fail(decoded.failure.message)
        const { hosts, calls, read } = yield* fixture({ output: '@env LANDER_CLONE=/c' })
        const settingHost: LanderHost = {
          ...hostFromSetting({ host: decoded.success, landerConfig: '', landCommand: '' }),
          local: false,
        }
        assert.isTrue(Option.isNone(yield* hosts.probe(settingHost, false)))
        assert.deepStrictEqual(calls, ['reach host-a', 'run host-a'])
        assert.strictEqual(yield* read('host-a.env'), 'LANDER_CLONE=/c\n')
      }),
    ),
  )

  it.live('passes on a scratch lander when the remote script runs in bash, and names the first thing missing', () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-probe-' })
        const sh = (cwd: string, args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(args[0] ?? 'true', args.slice(1), {
                cwd,
                stdin: 'ignore',
                env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
                extendEnv: true,
              }),
            )
            const output = yield* Stream.mkString(Stream.decodeText(handle.stdout))

            return { ok: (yield* handle.exitCode) === 0, output: output.trim() }
          }).pipe(Effect.scoped)
        const origin = path.join(root, 'origin.git')
        const work = path.join(root, 'work')
        const clone = path.join(root, 'clone')
        yield* sh(root, ['git', 'init', '-q', '--bare', origin])
        yield* sh(root, ['git', 'init', '-q', '-b', 'main', work])
        for (const file of [
          'tooling/land-queue/gates-main.ts',
          'tooling/land-shard/shard-unit.ts',
          'tooling/land-shard/rerun-alone.ts',
          'tooling/land-line/set-budgets.ts',
        ]) {
          yield* fs.makeDirectory(path.dirname(path.join(work, file)), { recursive: true })
          yield* fs.writeFileString(path.join(work, file), '#\n')
        }
        yield* sh(work, ['git', 'add', '-A'])
        yield* sh(work, ['git', 'commit', '-qm', 'helpers'])
        yield* sh(work, ['git', 'push', '-q', origin, 'main'])
        yield* sh(root, ['git', 'clone', '-q', origin, clone])
        const script = path.join(root, 'land-git.sh')
        yield* fs.writeFileString(script, '#\n')
        const conf = path.join(root, 'lander.conf')
        const keys = [
          'LANDER_CLONE',
          'LANDER_WT',
          'LANDER_GATES',
          'LANDER_GATE_LOGS',
          'LANDER_TEST_MAP',
          'LANDER_KNOWN_REDS',
          'LANDER_FLAKES',
          'LANDER_GATES_FILE',
          'LANDER_SHARD_HOSTS',
        ]
        yield* fs.writeFileString(conf, keys.map(key => `${key}=${key === 'LANDER_CLONE' ? clone : `${root}/${key.toLowerCase()}`}`).join('\n') + '\n')
        const local: LanderHost = { name: 'local', config: conf, command: `bash ${script}`, local: true }
        const passed = yield* sh(root, ['bash', '-c', ProbeRules.remote(local, false)])
        assert.isTrue(passed.ok, passed.output)
        assert.include(passed.output, `@env LANDER_CLONE=${clone}`)
        const pin = Effect.fnUntraced(function* (version: string) {
          yield* fs.writeFileString(path.join(work, '.node-version'), `${version}\n`)
          yield* sh(work, ['git', 'add', '-A'])
          yield* sh(work, ['git', 'commit', '-qm', `node ${version}`])
          yield* sh(work, ['git', 'push', '-q', origin, 'main'])
          yield* sh(clone, ['git', 'fetch', '-q', 'origin'])

          return yield* sh(root, ['bash', '-c', ProbeRules.remote(local, false)])
        })
        const node = (yield* sh(root, ['node', '-v'])).output
        assert.isTrue((yield* pin(node.slice(1))).ok, 'the pinned Node itself can gate')
        assert.isTrue((yield* pin('9.99.0')).ok, 'a newer Node than the pin can gate: 9 is below 24 as a number, not as text')
        assert.deepStrictEqual(yield* pin('999.0.0'), { ok: false, output: `old-node:${node}, main pins v999.0.0` })
        yield* fs.remove(script)
        const missing = yield* sh(root, ['bash', '-c', ProbeRules.remote(local, false)])
        assert.deepStrictEqual(missing, { ok: false, output: `missing-scripts:${script}` })
      }),
    ),
  )
})
