import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { captureProcess } from '@notrecode/kernel/bounded-output'

/**
 * `tooling/land-queue/setup-lander.ts` writes the two config files nothing else guesses paths from. It refuses a lander
 * config without its required paths, writes every key the consumers read (vitestCacheDir, shard hosts, rerun keys), and
 * writes a queue config whose host order is the failover order — including hosts whose dirs live elsewhere and quoted
 * values that bash sources literally.
 */

const script = new URL('../setup-lander.ts', import.meta.url).pathname
const repoRoot = new URL('../../..', import.meta.url).pathname

interface Ran {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const run = (argv: ReadonlyArray<string>, command = process.execPath, args = [script, ...argv]): Effect.Effect<Ran> =>
  captureProcess({
    command,
    args,
    cwd: repoRoot,
    timeout: '30 seconds',
    maxBytes: 1024 * 1024,
  }).pipe(
    Effect.map(value => ({ code: value.exitCode ?? -1, stdout: value.stdout, stderr: value.stderr })),
    Effect.orElseSucceed(() => ({ code: -1, stdout: '', stderr: 'command did not start' })),
    Effect.provide(NodeServices.layer),
  )

const shellValue = (file: string, name: string): Effect.Effect<string> =>
  run([], 'bash', ['-c', 'grep -v "^host " "$1" > "$1.vars" && . "$1.vars" && printf %s "${!2}"', '_', file, name]).pipe(
    Effect.map(result => {
      assert.strictEqual(result.code, 0, result.stderr)
      return result.stdout
    }),
  )

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('setup-lander', () => {
  it.effect('refuses a lander config without its required paths', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-setup-lander-' })
        const conf = path.join(dir, 'l.conf')
        const result = yield* run(['--config', conf, '--clone', path.join(dir, 'c')])
        assert.strictEqual(result.code, 64)
        assert.match(result.stderr, /--wt is required on a lander/u)
        assert.isFalse(yield* fs.exists(conf))

        const unknown = yield* run(['--config', conf, 'what'])
        assert.strictEqual(unknown.code, 64)
        assert.match(unknown.stderr, /unknown argument what/u)
        const missing = yield* run([])
        assert.strictEqual(missing.code, 64)
        assert.match(missing.stderr, /--config <path> is required/u)
      }),
    ),
  )

  it.effect('writes every lander key the consumers read, keeps $ and spaces literal, and leaves optional keys out', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-setup-lander-' })
        const conf = path.join(dir, 'conf', 'lander.conf')
        const gates = path.join(dir, 'elsewhere', 'nested', 'gates')
        const result = yield* run([
          '--config',
          conf,
          '--clone',
          path.join(dir, 'elsewhere', 'clone'),
          '--wt',
          path.join(dir, 'elsewhere', 'wt', '_lander'),
          '--main-wt',
          path.join(dir, 'elsewhere', 'wt', '_lander-main'),
          '--gates',
          gates,
          '--gate-logs',
          path.join(dir, 'elsewhere', 'gate-logs'),
          '--test-map',
          path.join(dir, 'elsewhere', 'test-map'),
          '--known-reds',
          path.join(dir, 'elsewhere', 'known-reds.txt'),
          '--flakes',
          path.join(dir, 'elsewhere', 'flakes.txt'),
          '--gates-file',
          path.join(dir, 'elsewhere', 'gates.jsonl'),
          '--shard-hosts',
          path.join(dir, 'elsewhere', 'shard-hosts.tsv'),
          '--vitest-cache',
          path.join(dir, 'elsewhere', 'vitest-cache'),
          '--shard-remote-path',
          '$HOME/.nix-profile/bin:/opt/my dir/bin',
          '--path',
          path.join(dir, 'elsewhere', 'bin'),
        ])
        assert.strictEqual(result.code, 0, result.stderr)
        assert.include(result.stdout, `setup-lander: wrote ${conf}`)
        assert.isTrue(yield* fs.exists(path.dirname(gates)))

        assert.strictEqual(yield* shellValue(conf, 'LANDER_CLONE'), path.join(dir, 'elsewhere', 'clone'))
        assert.strictEqual(yield* shellValue(conf, 'LANDER_WT'), path.join(dir, 'elsewhere', 'wt', '_lander'))
        assert.strictEqual(yield* shellValue(conf, 'LANDER_VITEST_CACHE_DIR'), path.join(dir, 'elsewhere', 'vitest-cache'))
        assert.strictEqual(yield* shellValue(conf, 'LANDER_SHARD_HOSTS'), path.join(dir, 'elsewhere', 'shard-hosts.tsv'))
        assert.strictEqual(yield* shellValue(conf, 'LANDER_SHARD_REMOTE_PATH'), '$HOME/.nix-profile/bin:/opt/my dir/bin')
        assert.strictEqual(yield* shellValue(conf, 'LANDER_PATH'), path.join(dir, 'elsewhere', 'bin'))
        const text = yield* fs.readFileString(conf)
        assert.notInclude(text, 'LANDER_CACHE_ENV')
        assert.match(text, /^# lander\.conf — written by setup-lander\.ts \d{4}-\d\d-\d\d \d\d:\d\d:\d\d; read by land-git\.sh/u)
      }),
    ),
  )

  it.effect('refuses a queue config without its required paths or hosts', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-setup-lander-' })
        const conf = path.join(dir, 'landq.conf')
        const base = ['--queue', '--config', conf, '--fleet', path.join(dir, 'fleet'), '--state', path.join(dir, 'state'), '--repo', path.join(dir, 'repo')]
        const noCheckout = yield* run(base)
        assert.strictEqual(noCheckout.code, 64)
        assert.match(noCheckout.stderr, /setup-lander --queue: --checkout is required/u)
        const noHost = yield* run([...base, '--checkout', path.join(dir, 'checkout')])
        assert.strictEqual(noHost.code, 64)
        assert.match(noHost.stderr, /at least one --host is required/u)
      }),
    ),
  )

  it.effect('writes the queue keys, keeps host lines in failover order, and quotes values bash reads back literally', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-setup-lander-' })
        const conf = path.join(dir, 'landq.conf')
        const landerConf = path.join(dir, 'lander.conf')
        const retake = "ssh -n host 'cd /x && echo $HOME'"
        const stats = 'ssh host "echo \'hi\'"'
        const result = yield* run([
          '--queue',
          '--config',
          conf,
          '--fleet',
          path.join(dir, 'fleet'),
          '--state',
          path.join(dir, 'state'),
          '--repo',
          path.join(dir, 'repo'),
          '--checkout',
          path.join(dir, 'checkout'),
          '--delete-landed',
          path.join(dir, 'delete-landed.ts'),
          '--delete-landed-jj',
          path.join(dir, 'jj'),
          '--main-check',
          path.join(dir, 'fleet', 'main-check.ts'),
          '--main-check-wt',
          path.join(dir, 'wt'),
          '--main-check-out',
          path.join(dir, 'out'),
          '--main-check-reserve',
          'm1|m2',
          '--main-check-leads',
          'lead-a lead-b',
          '--main-check-total-minutes',
          '45',
          '--main-system-workers',
          path.join(dir, 'workers.json'),
          '--retake-main',
          retake,
          '--stats-cmd',
          stats,
          '--never',
          'wsl-box wsl-box',
          '--origin',
          'git@example.invalid:org/repo.git',
          '--hold-on-red',
          'shadow',
          '--post-merge',
          'revert',
          '--batch',
          '4',
          '--queue-file',
          path.join(dir, 'land-queue.txt'),
          '--host',
          `elsewhere,ssh=elsewhere,config=/srv/lander.conf,cmd=bash /srv/run-land-git.sh`,
          '--host',
          `local,config=${landerConf}`,
        ])
        assert.strictEqual(result.code, 0, result.stderr)
        assert.include(result.stdout, `setup-lander: wrote ${conf} (2 candidate(s))`)

        const text = yield* fs.readFileString(conf)
        const hosts = text
          .split('\n')
          .filter(line => line.startsWith('host '))
          .map(line => line.slice('host '.length))
        assert.deepStrictEqual(hosts, [`elsewhere,ssh=elsewhere,config=/srv/lander.conf,cmd=bash /srv/run-land-git.sh`, `local,config=${landerConf}`])
        assert.match(text, /^# landq\.conf — written by setup-lander\.ts /u)
        assert.strictEqual(yield* shellValue(conf, 'fleet'), path.join(dir, 'fleet'))
        assert.strictEqual(yield* shellValue(conf, 'state'), path.join(dir, 'state'))
        assert.strictEqual(yield* shellValue(conf, 'repo'), path.join(dir, 'repo'))
        assert.strictEqual(yield* shellValue(conf, 'checkout'), path.join(dir, 'checkout'))
        assert.strictEqual(yield* shellValue(conf, 'delete_landed'), path.join(dir, 'delete-landed.ts'))
        assert.strictEqual(yield* shellValue(conf, 'delete_landed_jj'), path.join(dir, 'jj'))
        assert.strictEqual(yield* shellValue(conf, 'main_check'), path.join(dir, 'fleet', 'main-check.ts'))
        assert.strictEqual(yield* shellValue(conf, 'main_check_wt'), path.join(dir, 'wt'))
        assert.strictEqual(yield* shellValue(conf, 'main_check_out'), path.join(dir, 'out'))
        assert.strictEqual(yield* shellValue(conf, 'main_check_reserve'), 'm1|m2')
        assert.strictEqual(yield* shellValue(conf, 'main_check_leads'), 'lead-a lead-b')
        assert.strictEqual(yield* shellValue(conf, 'main_check_total_minutes'), '45')
        assert.strictEqual(yield* shellValue(conf, 'main_system_workers'), path.join(dir, 'workers.json'))
        assert.strictEqual(yield* shellValue(conf, 'retake_main'), retake)
        assert.strictEqual(yield* shellValue(conf, 'stats_cmd'), stats)
        assert.strictEqual(yield* shellValue(conf, 'never'), 'wsl-box wsl-box')
        assert.strictEqual(yield* shellValue(conf, 'origin'), 'git@example.invalid:org/repo.git')
        assert.strictEqual(yield* shellValue(conf, 'hold_on_red'), 'shadow')
        assert.strictEqual(yield* shellValue(conf, 'post_merge'), 'revert')
        assert.strictEqual(yield* shellValue(conf, 'batch'), '4')
        assert.strictEqual(yield* shellValue(conf, 'queue'), path.join(dir, 'land-queue.txt'))
      }),
    ),
  )
})
