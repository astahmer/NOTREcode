import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, FileSystem, Option, Path, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type QueueConfig, QueueConfigRules } from '../src/landing-config.ts'
import { BaseStatusRules, DeferredSystemRules, MainCheckRules, MainSystemRules, makeLandingHostSteps } from '../src/landing-host-steps.ts'
import { PostMergeRules } from '../src/post-merge.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'

/**
 * The thin launcher (integration-queue-step2): `landq.conf` decoded as setup-lander.ts writes it, the queue host's steps
 * that need no lander (legacy intake, a choice with every lander down), and `tooling/land-queue/landq.sh` itself, which
 * only finds the TypeScript tool. These are the checks of the retired `test/landq-stub.sh` that the module tests do not
 * already cover.
 */

const conf = [
  '# landq.conf — written by setup-lander.ts',
  'fleet=/srv/fleet',
  'state=/srv/fleet/landq/state',
  'repo=/srv/fleet/landq/git',
  'stats_cmd=ssh\\ -n\\ m1\\ \\"cd\\ /x\\ \\&\\&\\ node\\ gates-main.ts\\ stats\\"',
  "retake_main=ssh\\ m1\\ \\'cd\\ ~/fleet\\ \\&\\&\\ PATH=\\$PATH:/opt/bin\\ nohup\\ bash\\ retake.sh\\ \\&\\'",
  'never=wsl-box\\ emi',
  'origin=git@example.com:o/r.git',
  'host m1,config=/m1/lander.conf,cmd=bash /m1/bin/land-git.sh',
  'host wsl-box,ssh=wsl,config=/w/lander.conf,cmd=bash /w/land-git.sh',
  'host cachy,ssh=cachy-alias,config=/c/lander.conf,cmd=bash /c/bin/land-git.sh --x a,b',
].join('\n')

const decode = (text: string, env: Record<string, string> = {}) =>
  QueueConfigRules.decode('/srv/fleet/landq.conf', text, name => Option.fromNullishOr(env[name]))

const configOf = (text: string, env: Record<string, string> = {}) => {
  const decoded = decode(text, env)
  if (QueueConfigRules.problem(decoded)) throw new Error(decoded.message)
  return decoded
}

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('fleet launcher config', () => {
  it('reads the printf %q values and keeps the host order', () => {
    const config = configOf(conf)
    assert.deepStrictEqual(config.landers, ['m1', 'wsl-box', 'cachy'])
    assert.deepStrictEqual(config.never, ['wsl-box', 'emi'])
    assert.deepStrictEqual(config.limits.lanes, 2)
    assert.deepStrictEqual(configOf(`${conf}\nlanes=3`).limits.lanes, 3)
    assert.deepStrictEqual(configOf(`${conf}\nlanes=0`).limits.lanes, 2)
    assert.deepStrictEqual(Option.getOrNull(config.statsCommand), 'ssh -n m1 "cd /x && node gates-main.ts stats"')
    assert.deepStrictEqual(Option.getOrNull(config.retakeMain), "ssh m1 'cd ~/fleet && PATH=$PATH:/opt/bin nohup bash retake.sh &'")
    assert.deepStrictEqual(config.hosts.get('cachy'), {
      name: 'cachy',
      ssh: 'cachy-alias',
      config: '/c/lander.conf',
      command: 'bash /c/bin/land-git.sh --x a,b',
    })
    assert.deepStrictEqual(config.hosts.get('m1')?.ssh, 'm1')
    assert.deepStrictEqual(config.directory, '/srv/fleet/landq')
    assert.deepStrictEqual([config.directory, config.state, config.repo], ['/srv/fleet/landq', '/srv/fleet/landq/state', '/srv/fleet/landq/git'])
  })

  it('lets a LANDQ_* variable override a key, the candidates and a limit for one run', () => {
    const config = configOf(conf, { LANDQ_LANDERS: 'cachy wsl-box', LANDQ_DIR: '/tmp/q', LANDQ_LANE_TRY: '0', LANDQ_MAX_SELECTED: '480', LANDQ_GUARD: '0' })
    assert.deepStrictEqual(config.landers, ['cachy', 'wsl-box'])
    assert.deepStrictEqual([config.directory, config.repo], ['/tmp/q', '/srv/fleet/landq/git'])
    assert.deepStrictEqual([config.limits.laneTry, config.limits.maxSelected], [0, 480])
    assert.strictEqual(configOf(conf).limits.maxSelected, 600)
    assert.isFalse(config.guard.on)
  })

  it('batches every queued line by default, so only the gate-time budget and a red bisection cut a batch; LANDQ_BATCH still caps it', () => {
    const config = configOf(conf)
    assert.deepStrictEqual([config.limits.batch, config.limits.laneScan], [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY])
    assert.strictEqual(config.limits.batchSeconds, 900)
    const capped = configOf(conf, { LANDQ_BATCH: '4', LANDQ_LANE_SCAN: '16' })
    assert.deepStrictEqual([capped.limits.batch, capped.limits.laneScan], [4, 16])
  })

  it('reads the lines per batch from batch= in landq.conf, LANDQ_BATCH first, and ignores a value that is no count', () => {
    const batch = (line: string, env: Readonly<Record<string, string>> = {}) => configOf(`${conf}\n${line}`, env).limits.batch
    assert.deepStrictEqual(
      [batch('batch=4'), batch('batch=4', { LANDQ_BATCH: '2' }), batch('batch='), batch('batch=0'), batch('batch=many')],
      [4, 2, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
    )
  })

  it('starts the deferred system run while a list or an unanswered start waits, once per retry', () => {
    const due = (names: ReadonlyArray<string>, last = 0) => DeferredSystemRules.due({ names, last, now: 1000, retry: 60 })
    const list = 'a'.repeat(40)
    assert.deepStrictEqual(
      [due([]), due(['unlanded', 'reds.txt', '.lock', '.paused']), due([list]), due(['.pending']), due([list], 941), due([list], 940)],
      [false, false, true, true, false, true],
    )
  })

  it('reads the hold on a red main from hold_on_red, and no longer from LANDQ_HOLD_ON_RED', () => {
    assert.deepStrictEqual(configOf(conf).hold.mode, 'off')
    assert.deepStrictEqual(configOf(`${conf}\nhold_on_red=shadow`).hold.mode, 'shadow')
    assert.deepStrictEqual(configOf(`${conf}\nhold_on_red=on`).hold.mode, 'on')
    assert.deepStrictEqual(configOf(`${conf}\nhold_on_red=#nonsense`).hold.mode, 'off')
    assert.deepStrictEqual(configOf(conf, { LANDQ_HOLD_ON_RED: '1' }).hold.mode, 'off')
  })

  it('opts the consumer into the nightly system baseline from main_system_workers, with its launcher', () => {
    assert.isTrue(Option.isNone(configOf(conf).mainSystem))
    const config = configOf(`${conf}\nmain_system_workers=/srv/fleet/test-workers.json`, { LANDQ_LAUNCHER: '/x/landq.sh' })
    assert.deepStrictEqual(Option.getOrNull(config.mainSystem), { workers: '/srv/fleet/test-workers.json', every: 21_600, moved: 20, retry: 3_600 })
    assert.deepStrictEqual(Option.getOrNull(config.launcher), '/x/landq.sh')
    assert.isTrue(Option.isNone(configOf(conf, { LANDQ_LAUNCHER: '/x/landq.sh' }).mainSystem))
    const tuned = configOf(`${conf}\nmain_system_workers=/w.json`, { LANDQ_MAIN_SYSTEM_EVERY: '3600', LANDQ_MAIN_SYSTEM_LINES: '3' })
    assert.deepStrictEqual(Option.getOrNull(tuned.mainSystem), { workers: '/w.json', every: 3600, moved: 3, retry: 3_600 })
  })

  it('retries a baseline that is still due after an hour, not after the whole six-hour window', () => {
    const wall = (every: number, retry: number) => MainSystemRules.retryWall(every, retry)
    assert.deepStrictEqual([wall(21_600, 3_600), wall(1_800, 3_600), wall(3_600, 3_600)], [3_600, 1_800, 3_600])
    assert.deepStrictEqual(Option.getOrNull(configOf(`${conf}\nmain_system_workers=/w.json`, { LANDQ_MAIN_SYSTEM_RETRY: '900' }).mainSystem), {
      workers: '/w.json',
      every: 21_600,
      moved: 20,
      retry: 900,
    })
  })

  it('starts the system baseline when it is missing, older than its window, or main moved past it', () => {
    const due = (baseline: boolean, ageSeconds: number, moved: number | null) =>
      MainSystemRules.due({ baseline, ageSeconds, moved: Option.fromNullishOr(moved), every: 21_600, lines: 20 })
    assert.deepStrictEqual(
      [due(false, 0, 0), due(true, 21_599, 0), due(true, 21_600, 0), due(true, 0, 19), due(true, 0, 20), due(true, 0, null)],
      [true, false, true, false, true, false],
    )
  })

  it('reads the post-merge backstop mode from post_merge, shadow by default, and its window and red-minute cap', () => {
    assert.deepStrictEqual(configOf(conf).postMerge, { mode: 'shadow', every: 300, maxRedMinutes: 30 })
    assert.deepStrictEqual(configOf(`${conf}\npost_merge=off`).postMerge.mode, 'off')
    assert.deepStrictEqual(configOf(`${conf}\npost_merge=revert`).postMerge.mode, 'revert')
    assert.deepStrictEqual(configOf(`${conf}\npost_merge=#nonsense`).postMerge.mode, 'shadow')
    assert.deepStrictEqual(configOf(conf, { LANDQ_POST_MERGE: 'off' }).postMerge.mode, 'off')
    assert.deepStrictEqual(configOf(`${conf}\npost_merge=shadow`, { LANDQ_POST_MERGE_EVERY: '60', LANDQ_POST_MERGE_RED_MINUTES: '45' }).postMerge, {
      mode: 'shadow',
      every: 60,
      maxRedMinutes: 45,
    })
  })

  it('starts the post-merge job on the first turn, then once per window, and never when its mode is off', () => {
    const due = (last: number, now: number, every: number, mode: 'off' | 'shadow' | 'revert' = 'shadow') => PostMergeRules.due({ last, now, every, mode })
    assert.deepStrictEqual([due(0, 1000, 300), due(1000, 1299, 300), due(1000, 1300, 300), due(0, 1000, 300, 'off')], [true, false, true, false])
  })

  it("starts the static-only base-status run when main's tip has no record, once per tip every retry, sooner while a gate holds it up", () => {
    const due = (input: {
      readonly sha?: string
      readonly recorded?: boolean
      readonly last?: { sha: string; at: number }
      readonly now?: number
      readonly waiting?: boolean
    }) =>
      BaseStatusRules.due({
        sha: input.sha ?? 'abc',
        recorded: input.recorded ?? false,
        last: input.last ?? { sha: '', at: 0 },
        now: input.now ?? 1000,
        retry: 900,
        waiting: input.waiting ?? false,
        look: 60,
      })
    assert.deepStrictEqual(
      [
        due({}),
        due({ recorded: true }),
        due({ sha: '' }),
        due({ last: { sha: 'abc', at: 500 } }),
        due({ last: { sha: 'abc', at: 100 } }),
        due({ last: { sha: 'old', at: 999 } }),
        due({ waiting: true, last: { sha: 'abc', at: 941 } }),
        due({ waiting: true, last: { sha: 'abc', at: 940 } }),
      ],
      [true, false, false, false, true, true, false, true],
    )
  })

  it('starts main-check on the first turn, then once per LANDQ_MAIN_CHECK_EVERY seconds', () => {
    assert.deepStrictEqual(configOf(conf).limits.mainCheckEvery, 300)
    assert.deepStrictEqual(configOf(conf, { LANDQ_MAIN_CHECK_EVERY: '60' }).limits.mainCheckEvery, 60)
    assert.deepStrictEqual([MainCheckRules.due(0, 1000, 300), MainCheckRules.due(1000, 1299, 300), MainCheckRules.due(1000, 1300, 300)], [true, false, true])
  })

  it('runs the versioned deploy-lander.ts beside this checkout unless LANDQ_DEPLOY_LANDER names another', () => {
    assert.strictEqual(configOf(conf).deployLander, `${import.meta.dirname.split('/').slice(0, -3).join('/')}/tooling/land-queue/deploy-lander.ts`)
    assert.strictEqual(configOf(conf, { LANDQ_DEPLOY_LANDER: '/x/deploy-lander.ts' }).deployLander, '/x/deploy-lander.ts')
  })

  it('names the setup step when the fleet folder or every candidate is missing', () => {
    const noFleet = decode('host m1,config=/c,cmd=bash /l.sh')
    assert.isTrue(QueueConfigRules.problem(noFleet) && noFleet.message.includes('setup-lander.ts --queue'))
    const noHost = decode('fleet=/srv/fleet')
    assert.isTrue(QueueConfigRules.problem(noHost) && noHost.message.includes('no lander candidates'))
  })

  it('treats a hand-written when= pair as an ignored pair rather than a last resort', () => {
    const config = configOf(`${conf}\nhost spare,config=/s/lander.conf,when=unreachable,cmd=bash /s/land-git.sh`)
    assert.deepStrictEqual(config.hosts.get('spare'), { name: 'spare', ssh: 'spare', config: '/s/lander.conf', command: 'bash /s/land-git.sh' })
    assert.deepStrictEqual(config.landers, ['m1', 'wsl-box', 'cachy', 'spare'])
  })
})

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fleet = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-launcher-' })
  const base = configOf(`fleet=${fleet}\nhost m1,config=/m1/lander.conf,cmd=bash /m1/land-git.sh\nhost cachy,config=/c/lander.conf,cmd=bash /c/land-git.sh`)
  const config: QueueConfig = { ...base, landGitDrift: false, guard: { ...base.guard, on: false } }
  yield* fs.makeDirectory(config.directory, { recursive: true })
  const ledger = yield* makeLandingLedger({ directory: config.directory })
  const steps = yield* makeLandingHostSteps({ config, ledger, pid: '4242', hostname: 'queue-host' })

  return { fs, path, fleet, config, ledger, steps }
})

describe('fleet launcher host steps', () => {
  it.effect('imports each land-remote.txt line as an enqueue and empties the file', () =>
    run(
      Effect.gen(function* () {
        const { fs, path, fleet, ledger, steps } = yield* scratch
        yield* fs.writeFileString(path.join(fleet, 'land-remote.txt'), 'l-one\n\nl-two\n')
        yield* steps.ports.importLegacy
        const rows = yield* ledger.latest
        assert.deepStrictEqual(
          rows.map(row => `${row.branch} ${row.state} ${row.detail}`),
          ['l-one queued by=land-remote.txt', 'l-two queued by=land-remote.txt'],
        )
        assert.isFalse(yield* fs.exists(path.join(fleet, 'land-remote.txt')))
      }),
    ),
  )

  it.effect('finds no lander when every candidate is down, writes the skips for status and never reaches a host', () =>
    run(
      Effect.gen(function* () {
        const { fs, path, config, ledger, steps } = yield* scratch
        yield* fs.makeDirectory(path.join(config.directory, 'down'), { recursive: true })
        for (const host of ['m1', 'cachy']) yield* fs.writeFileString(path.join(config.directory, 'down', host), '1 ssh 255\n')
        const chosen = yield* steps.ports.chooseFirst(7, 'l-x', Option.none(), [])
        assert.isTrue(Option.isNone(chosen))
        assert.deepStrictEqual((yield* fs.readFileString(path.join(config.directory, 'lander'))).trim(), 'none')
        assert.deepStrictEqual(
          (yield* fs.readFileString(path.join(config.directory, 'lander.skipped'))).trim(),
          'm1 (down after a failed batch), cachy (down after a failed batch)',
        )
        assert.deepStrictEqual(
          (yield* ledger.rows).map(row => row.detail),
          ['lander m1 skipped: down after a failed batch', 'lander cachy skipped: down after a failed batch'],
        )
      }),
    ),
  )
})

describe('fleet launcher notre versions', () => {
  const probated = (fleet: { m1: string; cachy: string }) =>
    `probated\t${'2'.repeat(40)}\t2026-12-17 23:00:00\tok\nm1\t${fleet.m1}\t2026-12-17 23:01:00\tok\ncachy\t${fleet.cachy}\t2026-12-17 23:02:00\tok\n`
  const probedOk = (directory: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const at = String(Math.floor((yield* Clock.currentTimeMillis) / 1000))
      yield* fs.makeDirectory(path.join(directory, 'probe'), { recursive: true })
      yield* Effect.forEach(
        ['m1', 'cachy'],
        host =>
          Effect.andThen(
            fs.writeFileString(path.join(directory, 'probe', host), `${at}|ok\n`),
            fs.writeFileString(path.join(directory, 'probe', `${host}.env`), `LANDER_CLONE=/clone/${host}\n`),
          ),
        { discard: true },
      )
    })

  it.effect('skips a lander whose notre is behind the probated sha, with a ledger row naming both shas', () =>
    run(
      Effect.gen(function* () {
        const { fs, path, config, ledger, steps } = yield* scratch
        yield* probedOk(config.directory)
        yield* fs.writeFileString(path.join(config.directory, 'fleet-versions.tsv'), probated({ m1: '1'.repeat(40), cachy: '2'.repeat(40) }))
        const chosen = yield* steps.ports.chooseFirst(7, 'l-x', Option.none(), [])
        assert.deepStrictEqual(
          Option.map(chosen, lane => lane.lander),
          Option.some('cachy'),
        )
        assert.deepStrictEqual(
          (yield* ledger.rows).map(row => row.detail),
          ['lander m1 skipped: notre 111111111111 behind 222222222222'],
        )
      }),
    ),
  )

  it.effect('lands on a behind lander, with a warning, when every lander is behind', () =>
    run(
      Effect.gen(function* () {
        const { fs, path, fleet, config, steps } = yield* scratch
        yield* probedOk(config.directory)
        yield* fs.writeFileString(path.join(config.directory, 'fleet-versions.tsv'), probated({ m1: '1'.repeat(40), cachy: '3'.repeat(40) }))
        const chosen = yield* steps.ports.chooseFirst(7, 'l-x', Option.none(), [])
        assert.deepStrictEqual(
          Option.map(chosen, lane => lane.lander),
          Option.some('m1'),
        )
        assert.include(
          yield* fs.readFileString(path.join(fleet, 'land-queue.log')),
          'WARNING every lander is behind the probated notre (m1: notre 111111111111 behind 222222222222, cachy: notre 333333333333 behind 222222222222); landing anyway on m1',
        )
      }),
    ),
  )
})

describe('fleet launcher lane-2 auto-deploy', () => {
  // A stand-in for deploy-lander.ts: `--drift` compares each host's sha file to main's, a deploy writes main's sha to the
  // hosts LANDER_DEPLOY_HOSTS names (or fails when `fail` exists) and records which hosts it was given.
  const fakeDeploy = [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    'const dir = path.dirname(process.argv[1])',
    "const main = 'a'.repeat(64)",
    "const hosts = (process.env.LANDER_DEPLOY_HOSTS ?? '').trim().split(' ').map(spec => spec.split(',')[0])",
    "const shaOf = host => { const file = path.join(dir, `sha-${host}`); return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : 'b'.repeat(64) }",
    "if (process.argv[2] === '--drift') {",
    '  console.log(`main ${main}`)',
    '  const ok = hosts.filter(host => shaOf(host) === main)',
    '  for (const host of hosts) console.log(ok.includes(host) ? `ok ${host}` : `skip ${host}: land-git.sh ${shaOf(host).slice(0, 12)} != main ${main.slice(0, 12)}`)',
    '  process.exit(ok.length > 0 ? 0 : 3)',
    '}',
    "fs.appendFileSync(path.join(dir, 'deploys'), `${(process.env.LANDER_DEPLOY_HOSTS ?? '').trim()}\\n`)",
    "if (hosts.some(host => fs.existsSync(path.join(dir, `fail-${host}`)))) { console.error('deploy-lander: copy failed'); process.exit(1) }",
    'for (const host of hosts) fs.writeFileSync(path.join(dir, `sha-${host}`), main)',
  ].join('\n')

  const lane = (autoDeploy: boolean) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const fleet = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lane-deploy-' })
      const deployLander = path.join(fleet, 'deploy-lander.mjs')
      yield* fs.writeFileString(deployLander, fakeDeploy)
      // `.invalid` never resolves: the busy check's ssh fails at once and reads as idle.
      const base = configOf(
        `fleet=${fleet}\nhost m1,ssh=m1.invalid,config=/m1/lander.conf,cmd=bash /m1/land-git.sh\nhost cachy,ssh=cachy.invalid,config=/c/lander.conf,cmd=bash /c/land-git.sh`,
      )
      const config: QueueConfig = { ...base, landGitDrift: true, autoDeploy, deployLander, guard: { ...base.guard, on: false } }
      yield* fs.makeDirectory(path.join(config.directory, 'probe'), { recursive: true })
      const at = String(Math.floor((yield* Clock.currentTimeMillis) / 1000))
      for (const host of ['m1', 'cachy']) {
        yield* fs.writeFileString(path.join(config.directory, 'probe', host), `${at}|ok\n`)
        yield* fs.writeFileString(path.join(config.directory, 'probe', `${host}.env`), `LANDER_CLONE=/clone/${host}\n`)
      }
      const ledger = yield* makeLandingLedger({ directory: config.directory })
      const steps = yield* makeLandingHostSteps({ config, ledger, pid: '4242', hostname: 'queue-host' })
      const text = (name: string) => fs.readFileString(path.join(fleet, name)).pipe(Effect.orElseSucceed(() => ''))

      return { fs, path, fleet, ledger, steps, text }
    })

  it.effect("deploys main's land-git.sh to the idle drifted lander no lane holds, and lane 2 takes it", () =>
    run(
      Effect.gen(function* () {
        const t = yield* lane(true)
        const chosen = yield* t.steps.ports.chooseSecond(9, 'l-y', ['m1'])
        assert.deepStrictEqual(chosen, Option.some('cachy'))
        assert.deepStrictEqual(yield* t.text('deploys'), 'cachy,ssh=cachy.invalid,dest=/c/land-git.sh\n')
        assert.isFalse(yield* t.fs.exists(t.path.join(t.fleet, 'sha-m1')))
        assert.include(
          (yield* t.ledger.rows).map(row => row.detail),
          "auto-deployed main's land-git.sh; landing on cachy",
        )
      }),
    ),
  )

  it.effect('a failed deploy is tried and logged once per main sha, and lane 2 stays empty', () =>
    run(
      Effect.gen(function* () {
        const t = yield* lane(true)
        yield* t.fs.writeFileString(t.path.join(t.fleet, 'fail-cachy'), '1\n')
        assert.isTrue(Option.isNone(yield* t.steps.ports.chooseSecond(9, 'l-y', ['m1'])))
        assert.isTrue(Option.isNone(yield* t.steps.ports.chooseSecond(10, 'l-z', ['m1'])))
        assert.deepStrictEqual(
          (yield* t.text('deploys')).split('\n').filter(line => line !== ''),
          ['cachy,ssh=cachy.invalid,dest=/c/land-git.sh'],
        )
        assert.deepStrictEqual((yield* t.text('land-queue.log')).split('\n').filter(line => line.startsWith('WARNING auto-deploy to cachy exited 1')).length, 1)
      }),
    ),
  )

  it.effect('after the first idle host fails its one try, the next pass deploys the second', () =>
    run(
      Effect.gen(function* () {
        const t = yield* lane(true)
        yield* t.fs.writeFileString(t.path.join(t.fleet, 'fail-m1'), '1\n')
        assert.isTrue(Option.isNone(yield* t.steps.ports.chooseSecond(9, 'l-y', [])))
        assert.deepStrictEqual(yield* t.steps.ports.chooseSecond(10, 'l-z', []), Option.some('cachy'))
        assert.deepStrictEqual(
          (yield* t.text('deploys')).split('\n').filter(line => line !== ''),
          ['m1,ssh=m1.invalid,dest=/m1/land-git.sh', 'cachy,ssh=cachy.invalid,dest=/c/land-git.sh'],
        )
      }),
    ),
  )

  it.effect('with autoDeploy off a drifted idle lander is left as it is', () =>
    run(
      Effect.gen(function* () {
        const t = yield* lane(false)
        assert.isTrue(Option.isNone(yield* t.steps.ports.chooseSecond(9, 'l-y', ['m1'])))
        assert.deepStrictEqual(yield* t.text('deploys'), '')
      }),
    ),
  )
})

/** `bash tooling/land-queue/landq.sh <args>` with a scratch landq.conf: its exit code and output. */
const launch = (env: Record<string, string>, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = path.resolve(import.meta.dirname, '../../..')
    const handle = yield* spawner.spawn(
      ChildProcess.make('bash', [path.join(root, 'tooling/land-queue/landq.sh'), ...args], {
        cwd: root,
        env: { ...env, LANDQ_NO_START: '1' },
        extendEnv: true,
        stdin: 'ignore',
      }),
    )
    const [out, err, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      {
        concurrency: 'unbounded',
      },
    )

    return { code: Number(code), out: out.trim(), err: err.trim() }
  })

describe('fleet launcher', () => {
  // Three node starts of the landing CLI from a bash launcher: the claim is the launcher's own process boundary.
  it.effect(
    'refuses without landq.conf or a checkout, naming the setup step, and hands every command to the TypeScript tool',
    () =>
      run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const fleet = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-launch-' })
          const file = path.join(fleet, 'landq.conf')
          const missing = yield* launch({ LANDQ_CONFIG: file }, ['status'])
          assert.deepStrictEqual(missing.code, 78)
          assert.include(missing.err, 'setup-lander.ts --queue')
          yield* fs.writeFileString(file, `fleet=${fleet}\nhost m1,config=/m1/lander.conf,cmd=bash /m1/land-git.sh\n`)
          const noCheckout = yield* launch({ LANDQ_CONFIG: file }, ['status'])
          assert.deepStrictEqual(noCheckout.code, 78)
          assert.include(noCheckout.err, '--checkout')
          const root = path.resolve(import.meta.dirname, '../../..')
          yield* fs.writeFileString(file, `fleet=${fleet}\ncheckout=${root}\nhost m1,config=/m1/lander.conf,cmd=bash /m1/land-git.sh\n`)
          const queued = yield* launch({ LANDQ_CONFIG: file }, ['enqueue', 'l-a', 'l-b', '--by', 'test'])
          assert.deepStrictEqual([queued.code, queued.out], [0, 'QUEUED 1 l-a\nQUEUED 2 l-b'])
          const cancelled = yield* launch({ LANDQ_CONFIG: file }, ['cancel', 'l-b'])
          assert.deepStrictEqual([cancelled.code, cancelled.out], [0, 'CANCELLED 2 l-b'])
          // `system-run` is main-system.ts's, not the queue's: the launcher hands it the config and the arguments.
          const checkout = path.join(fleet, 'checkout')
          yield* fs.makeDirectory(path.join(checkout, 'plugins/integration-queue/src'), { recursive: true })
          yield* fs.makeDirectory(path.join(checkout, 'tooling/land-queue'), { recursive: true })
          yield* fs.writeFileString(path.join(checkout, 'plugins/integration-queue/src/landing-ledger-main.ts'), '')
          yield* fs.writeFileString(
            path.join(checkout, 'tooling/land-queue/main-system.ts'),
            "console.log(`system-run ${process.env.LANDQ_CONFIG ?? ''} ${process.argv.slice(2).join(' ')}`)\n",
          )
          const system = yield* launch({ LANDQ_CONFIG: file, LANDQ_CHECKOUT: checkout }, ['system-run', '--x'])
          assert.deepStrictEqual([system.code, system.out], [0, `system-run ${file} --x`])
          // `base-status` is main-check.ts's static-only run.
          yield* fs.writeFileString(
            path.join(checkout, 'tooling/land-queue/main-check.ts'),
            "console.log(`main-check ${process.env.LANDQ_CONFIG ?? ''} ${process.argv.slice(2).join(' ')}`)\n",
          )
          const baseStatus = yield* launch({ LANDQ_CONFIG: file, LANDQ_CHECKOUT: checkout }, ['base-status'])
          assert.deepStrictEqual([baseStatus.code, baseStatus.out], [0, `main-check ${file} --static-only`])
        }),
      ),
    30_000,
  )
})
