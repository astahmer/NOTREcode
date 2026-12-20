import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { DeployLanderRules } from '../deploy-lander.ts'

/**
 * `tooling/land-queue/deploy-lander.ts` reads hosts only from its environment or landq.conf, so the consumer's drift
 * gate and auto-deploy run from the versioned checkout. Stub `jj` and `ssh` stand in for main@origin and the landers.
 */

const script = new URL('../deploy-lander.ts', import.meta.url).pathname

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const fixture = (input: { readonly source: string; readonly remote: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-deploy-lander-' })
    const bin = path.join(dir, 'bin')
    yield* fs.makeDirectory(bin)
    yield* fs.writeFileString(path.join(dir, 'source.sh'), input.source)
    yield* fs.writeFileString(path.join(dir, 'remote.sh'), input.remote)
    yield* fs.writeFileString(path.join(bin, 'jj'), `#!/usr/bin/env bash\ncat '${path.join(dir, 'source.sh')}'\n`)
    // ssh <opts…> <host> <command>: `true` answers for every host but "down"; the sha256 command hashes remote.sh.
    yield* fs.writeFileString(
      path.join(bin, 'ssh'),
      [
        '#!/usr/bin/env bash',
        `echo "$*" >>'${path.join(dir, 'ssh.log')}'`,
        'host=${@: -2:1}; cmd=${@: -1}',
        '[ "$host" = down ] && exit 255',
        `case "$cmd" in *sha256*) shasum -a 256 '${path.join(dir, 'remote.sh')}' ;; true) exit 0 ;; *) exit 1 ;; esac`,
      ].join('\n'),
    )
    yield* fs.chmod(path.join(bin, 'jj'), 0o755)
    yield* fs.chmod(path.join(bin, 'ssh'), 0o755)
    const run = (argv: ReadonlyArray<string>, hosts: string) =>
      captureProcess({
        command: process.execPath,
        args: [script, ...argv],
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          LANDER_DEPLOY_REPO: dir,
          LANDER_DEPLOY_FLEET: dir,
          LANDER_DEPLOY_HOSTS: hosts,
          LANDQ_CONFIG: '',
        },
        timeout: '30 seconds',
        maxBytes: 1024 * 1024,
      }).pipe(
        Effect.map(value => ({ code: value.exitCode ?? -1, stdout: value.stdout, stderr: value.stderr })),
        Effect.provide(NodeServices.layer),
      )
    const sshLog = fs.readFileString(path.join(dir, 'ssh.log')).pipe(Effect.orElseSucceed(() => ''))

    return { run, sshLog }
  })

describe('deploy-lander rules', () => {
  it('reads hosts from the environment, else landq.conf minus never=', () => {
    assert.deepStrictEqual(DeployLanderRules.hosts({ specs: ' a,ssh=x,dest=/d/land-git.sh b,dest=/e local,dest=/f a,dest=/g', conf: 'host z,cmd=bash /z' }), [
      { name: 'a', ssh: 'a', dest: '/g' },
      { name: 'b', ssh: 'b', dest: '/e' },
    ])
    const conf = 'never=c\\ d\nhost a,ssh=s,config=/x,cmd=bash /a/land-git.sh --flag\nhost c,cmd=bash /c/land-git.sh\nhost e\n'
    assert.deepStrictEqual(DeployLanderRules.hosts({ specs: '', conf }), [{ name: 'a', ssh: 's', dest: '/a/land-git.sh' }])
  })

  it('reads the landers a batch runs on and the drift exit code', () => {
    const status = 'lane 1: m (2s) 3:l-x\n 3  2026-12-20 l-x  running  batch of 1 on m (lane 1) mode=selected\n 4  2026-12-20 l-y  queued  by=me\n'
    assert.deepStrictEqual(DeployLanderRules.running(status), ['m'])
    assert.strictEqual(DeployLanderRules.driftCode({ matched: 1, answered: 2 }), 0)
    assert.strictEqual(DeployLanderRules.driftCode({ matched: 0, answered: 2 }), 3)
    assert.strictEqual(DeployLanderRules.driftCode({ matched: 0, answered: 0 }), 4)
  })
})

describe('deploy-lander', () => {
  it.effect('--drift names the matching, the stale and the unreachable lander', () =>
    live(
      Effect.gen(function* () {
        const f = yield* fixture({ source: 'true\n', remote: 'true\n' })
        const result = yield* f.run(['--drift'], 'ok,dest=/l/land-git.sh down,dest=/l/land-git.sh')
        assert.strictEqual(result.code, 0, result.stderr)
        assert.match(result.stdout, /^main [0-9a-f]{64}\nok ok\nskip down: unreachable\n$/u)

        const stale = yield* fixture({ source: 'true\n', remote: 'false\n' })
        const answer = yield* stale.run(['--drift'], 'old,dest=/l/land-git.sh')
        assert.strictEqual(answer.code, 3)
        assert.match(answer.stdout, /skip old: land-git\.sh [0-9a-f]{12} != main [0-9a-f]{12}/u)
      }),
    ),
  )

  it.effect('--dry-run plans every host and never opens ssh; a source failing bash -n refuses first', () =>
    live(
      Effect.gen(function* () {
        const f = yield* fixture({ source: 'true\n', remote: 'true\n' })
        const plan = yield* f.run(['--dry-run'], 'a,dest=/a/land-git.sh')
        assert.strictEqual(plan.code, 0, plan.stderr)
        assert.match(plan.stdout, /a: would copy to \/a\/land-git\.sh/u)
        assert.strictEqual(yield* f.sshLog, '')

        const broken = yield* fixture({ source: 'if then fi (\n', remote: 'true\n' })
        const refused = yield* broken.run([], 'a,dest=/a/land-git.sh')
        assert.strictEqual(refused.code, 2)
        assert.match(refused.stderr, /bash -n/u)
        assert.strictEqual(yield* broken.sshLog, '')
      }),
    ),
  )

  it.effect('refuses an unknown flag and --drift mixed with a deploy flag', () =>
    live(
      Effect.gen(function* () {
        const f = yield* fixture({ source: 'true\n', remote: 'true\n' })
        assert.strictEqual((yield* f.run(['--drift', '--dry-run'], '')).code, 64)
        assert.strictEqual((yield* f.run(['--what'], '')).code, 64)
      }),
    ),
  )
})
