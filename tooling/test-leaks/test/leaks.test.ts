import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { TestLeaks } from '../leaks.ts'

const roots = ['/var/folders/x/T', '/tmp']

const snapshot = [
  '  501 node /repo/plugins/processes/src/supervisor/daemon.ts --home /var/folders/x/T/notrecode-cli-JehgtG/home',
  '  502 node /repo/apps/cli/src/main.ts threads list',
  '  503 /bin/sh -c DSH=1 node /repo/cli.mjs serve',
].join('\n')

/**
 * One recorded teardown shape. The run created the mkdtemp directory `/tmp/notre-test-abcd` and removed it; a daemon it left
 * names that directory's `home` child. Beside it sit a directory whose name only starts with the temporary root's
 * (`/tmp-old`), an existing installation in the user's home directory, and a pid that names no home at all.
 */
const recordedRun = {
  snapshot: [
    '  601 node /repo/plugins/processes/src/supervisor/daemon.ts --home /tmp/notre-test-abcd/home',
    '  602 node /repo/plugins/processes/src/supervisor/daemon.ts --home /tmp-old/notre-test-abcd/home',
    '  603 node /repo/plugins/processes/src/supervisor/daemon.ts --home /Users/someone/.notrecode',
    '  604 node /repo/node_modules/.bin/vitest run tooling/test-leaks',
  ].join('\n'),
  created: new Set(['/tmp/notre-test-abcd']),
  prefixes: ['notre-test-'],
}

describe('test-leak scan', () => {
  it('reads pid and command from a `ps` snapshot, one process per line', () => {
    assert.deepStrictEqual(TestLeaks.namedProcesses(snapshot), [
      { pid: 501, command: 'node /repo/plugins/processes/src/supervisor/daemon.ts --home /var/folders/x/T/notrecode-cli-JehgtG/home' },
      { pid: 502, command: 'node /repo/apps/cli/src/main.ts threads list' },
      { pid: 503, command: '/bin/sh -c DSH=1 node /repo/cli.mjs serve' },
    ])
    assert.deepStrictEqual(TestLeaks.namedProcesses('  PID COMMAND\n\n   \n'), [])
  })

  it('reads the `--home` value in its three spellings, and no other flag', () => {
    assert.deepStrictEqual(TestLeaks.homesNamed('node daemon.ts --home /tmp/h1'), ['/tmp/h1'])
    assert.deepStrictEqual(TestLeaks.homesNamed('node daemon.ts --home=/tmp/h2'), ['/tmp/h2'])
    assert.deepStrictEqual(TestLeaks.homesNamed('node daemon.ts --home "/tmp/with space/h3"'), ['/tmp/with space/h3'])
    assert.deepStrictEqual(TestLeaks.homesNamed('node daemon.ts --homepage /tmp/h4'), [])
  })

  it('keeps the literal start of a temp prefix, so a template still matches a mkdtemp directory', () => {
    assert.deepStrictEqual(
      TestLeaks.tempPrefixesNamed("fs.makeTempDirectoryScoped({ prefix: 'notrecode-cli-' })\nfs.makeTempDirectory({ prefix: `notre-share-${name}-` })"),
      ['notrecode-cli-', 'notre-share-'],
    )
    assert.deepStrictEqual(TestLeaks.tempPrefixesNamed("makeTempDirectory({ prefix: 'verify-periodic-' })"), ['verify-periodic-'])
  })

  it('takes no `prefix:` that is no temp prefix, so a directory from another program is never a test home', () => {
    // A palette scope's key, not a directory name: `m` once made every `/tmp/m…` directory this run's leftover.
    assert.deepStrictEqual(TestLeaks.tempPrefixesNamed("const messages: PaletteScope = { prefix: 'm', rank: 20 }"), [])
    assert.deepStrictEqual(TestLeaks.tempPrefixesNamed("const stamp = { when: [{ param: 'threadId', prefix: '' }] }"), [])
    assert.deepStrictEqual(TestLeaks.tempPrefixesNamed("makeTempDirectory({ prefix: 'worker' })"), [])
    assert.isFalse(
      TestLeaks.isTestTemporaryHome({
        home: '/tmp/mistralai-vibe-login-shell-2nu6gB',
        roots,
        prefixes: TestLeaks.tempPrefixesNamed("const messages: PaletteScope = { prefix: 'm', rank: 20 }"),
      }),
    )
  })

  it('recognizes a test home by the mkdtemp directory or the home leaf, never by a prefix inside the path', () => {
    const prefixes = ['notrecode-cli-', 'notrecode-verify-']
    assert.isTrue(TestLeaks.isTestTemporaryHome({ home: '/var/folders/x/T/notrecode-cli-JehgtG/home', roots, prefixes }))
    assert.isTrue(TestLeaks.isTestTemporaryHome({ home: '/tmp/notrecode-verify-abc/deep/home', roots, prefixes }))
    assert.isTrue(TestLeaks.isTestTemporaryHome({ home: '/tmp/random/notrecode-verify-abc', roots, prefixes }))
    // A real installation lives in the home directory, not under the temp root the harnesses use.
    assert.isFalse(TestLeaks.isTestTemporaryHome({ home: '/Users/someone/.notrecode', roots, prefixes }))
    // A temp directory whose name merely contains a prefix is not one the harnesses named with it.
    assert.isFalse(TestLeaks.isTestTemporaryHome({ home: '/tmp/xnotrecode-cli-JehgtG/home', roots, prefixes }))
    // The temporary root itself is not a home.
    assert.isFalse(TestLeaks.isTestTemporaryHome({ home: '/tmp', roots, prefixes }))
  })

  it('matches a temporary root on a whole path segment, never on a string prefix', () => {
    const prefixes = ['notre-test-']
    // `/tmp-old` merely starts with the characters of `/tmp`: a directory beside the temporary root is not below it.
    assert.isFalse(TestLeaks.isTestTemporaryHome({ home: '/tmp-old/notre-test-abcd/home', roots, prefixes }))
    assert.isFalse(TestLeaks.isTestTemporaryHome({ home: '/tmp-old/notre-test-abcd', roots, prefixes }))
    assert.isTrue(TestLeaks.isTestTemporaryHome({ home: '/tmp/notre-test-abcd/home', roots, prefixes }))
    // The same boundary where the separator is a backslash, and where the root and the home spell it differently.
    assert.isFalse(TestLeaks.isTestTemporaryHome({ home: 'C:\\tmp-old\\notre-test-abcd', roots: ['C:\\tmp'], prefixes }))
    assert.isTrue(TestLeaks.isTestTemporaryHome({ home: 'C:\\tmp\\notre-test-abcd\\home', roots: ['C:\\tmp'], prefixes }))
    assert.isTrue(TestLeaks.isTestTemporaryHome({ home: 'C:/tmp/notre-test-abcd/home', roots: ['C:\\tmp'], prefixes }))
  })

  it('blames a pid naming a home inside a directory this run created, not only the directory itself', () => {
    const leaked = TestLeaks.leakedOf({
      output: recordedRun.snapshot,
      roots,
      prefixes: recordedRun.prefixes,
      gone: () => false,
      createdByRun: recordedRun.created,
    })
    assert.deepStrictEqual(
      leaked.map(named => [named.pid, named.home]),
      [[601, '/tmp/notre-test-abcd/home']],
    )
  })

  it('names the nested home alone in a recorded run, and only reports it', () => {
    // Every directory in the record still exists: the run's own directory was not removed either, and the daemon names its
    // `home` child. Only the run's record of what it created separates that child from a live test's home.
    const leaked = TestLeaks.leakedOf({
      output: recordedRun.snapshot,
      roots,
      prefixes: recordedRun.prefixes,
      gone: () => false,
      createdByRun: recordedRun.created,
    })
    assert.deepStrictEqual(
      leaked.map(named => named.pid),
      [601],
    )
    const report = TestLeaks.leakReport(leaked)
    assert.include(report, '601')
    assert.include(report, '/tmp/notre-test-abcd/home')
    assert.notInclude(report, '602', 'a directory whose name starts with the temporary root is not below it')
    assert.notInclude(report, '603', 'an existing installation in the user home directory is not a test home')
    assert.notInclude(report, '604', 'a pid that names no home is not a leak')
    assert.notInclude(report, 'tmp-old')
    assert.notInclude(report, 'kill 6', 'the report never carries a pid to kill')
    assert.include(report, 'kill <pid>', 'the recovery names the placeholder the reader fills in')
    assert.include(report, 'only reports')
  })

  it('reports a process whose test home is gone, and keeps the ones whose home still exists', () => {
    const leaked = TestLeaks.leakedOf({
      output: snapshot,
      roots,
      prefixes: ['notrecode-cli-'],
      gone: home => home === '/var/folders/x/T/notrecode-cli-JehgtG/home',
    })
    assert.deepStrictEqual(
      leaked.map(named => named.pid),
      [501],
    )
    assert.deepStrictEqual(
      TestLeaks.leakedOf({
        output: snapshot,
        roots,
        prefixes: ['notrecode-cli-'],
        gone: () => false,
      }),
      [],
      'a home that still exists belongs to a test that is still running',
    )
  })

  it('skips a pid that was already running, because another run left it behind', () => {
    assert.deepStrictEqual(
      TestLeaks.leakedOf({
        output: snapshot,
        roots,
        prefixes: ['notrecode-cli-'],
        gone: () => true,
        known: new Set([501]),
      }),
      [],
    )
  })

  it('reports a pid whose home this run created even while the directory still exists', () => {
    const home = '/var/folders/x/T/notrecode-cli-JehgtG/home'
    const lookup = { output: snapshot, roots, prefixes: ['notrecode-cli-'], gone: () => false, createdByRun: new Set([home]) }
    assert.deepStrictEqual(
      TestLeaks.leakedOf(lookup).map(named => named.pid),
      [501],
    )
    // Without the run's own record of the home, a live directory is a live test: not a leak.
    assert.deepStrictEqual(TestLeaks.leakedOf({ output: snapshot, roots, prefixes: ['notrecode-cli-'], gone: () => false }), [])
  })

  /**
   * The shape a refused landing recorded (2026-12-01): a run of this checkout and, beside it, another agent's worktree
   * whose web tests start `dev.ts` servers naming `notrecode-web-…` homes. Both homes appeared during the run, so the
   * scan saw them both; only the process running this checkout's files is this run's leak.
   */
  const parallelAgent = {
    snapshot: [
      '  701 node /work/ours/plugins/processes/src/supervisor/daemon.ts --home /tmp/notrecode-cli-ours/home',
      '  702 node /work/theirs/apps/web/src/dev.ts --port 0 --home /tmp/notrecode-web-theirs/home',
      '  703 /bin/sh -c DSH=1 node daemon.ts --home /tmp/notrecode-cli-shell/home',
    ].join('\n'),
    checkouts: {
      root: '/work/ours',
      of: (command: string) => (command.includes('/work/theirs') ? '/work/theirs' : command.includes('/work/ours') ? '/work/ours' : undefined),
    },
  }

  it('blames the pids running this checkout, and names another checkout’s as foreign', () => {
    const lookup = {
      output: parallelAgent.snapshot,
      roots,
      prefixes: ['notrecode-cli-', 'notrecode-web-'],
      gone: () => true,
      checkouts: parallelAgent.checkouts,
    }
    assert.deepStrictEqual(
      TestLeaks.leakedOf(lookup).map(named => named.pid),
      [701, 703],
      'without a root to go by, the command that names no checkout counts as this run’s',
    )
    assert.deepStrictEqual(
      TestLeaks.foreignOf(lookup).map(named => named.pid),
      [702],
    )
    const report = TestLeaks.leakReport(TestLeaks.leakedOf(lookup))
    assert.notInclude(report, '702', 'another agent’s dev server is not this run’s failure')
  })

  it('blames a pid that names no checkout only for a home in this run’s own root', () => {
    const lookup = {
      output: [
        '  801 node /srv/tree-without-git/apps/web/src/dev.ts --home /tmp/notrecode-web-theirs/home',
        '  802 /bin/sh -c exec daemon --home /tmp/mtr-ours/notrecode-cli-a/home',
        '  803 node /work/ours/apps/web/src/dev.ts --home /tmp/notrecode-web-ours/home',
        '  804 /bin/sh -c exec daemon --home /tmp/mtr-ours-too/notrecode-cli-a/home',
      ].join('\n'),
      roots: ['/tmp/mtr-ours', '/tmp/mtr-ours-too', '/tmp'],
      prefixes: ['notrecode-cli-', 'notrecode-web-'],
      gone: () => true,
      runRoot: '/tmp/mtr-ours',
      checkouts: parallelAgent.checkouts,
    }
    const { leaked, foreign, unplaced } = TestLeaks.attributedOf(lookup)
    assert.deepStrictEqual(
      leaked.map(named => named.pid),
      [802, 803],
    )
    assert.deepStrictEqual(foreign, [])
    assert.deepStrictEqual(
      unplaced.map(named => named.pid),
      [801, 804],
    )
  })

  it.effect('counts a folder in the run’s own root as the run’s, and one elsewhere only as one to mention once it is old', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-leaks-outlived-' })
      const runRoot = path.join(scratch, 'mtr-ours')
      const own = path.join(runRoot, 'notrecode-cli-a')
      // What refused a green landing: a gate check beside the run held this folder for as long as it ran.
      const gateStep = path.join(scratch, 'notrecode-gate-reads-B2YipX')
      const besideOwn = path.join(scratch, 'mtr-ours-too')
      const young = path.join(scratch, 'notrecode-cli-young')
      yield* Effect.forEach([own, gateStep, besideOwn, young], folder => fs.makeDirectory(folder, { recursive: true }))
      const longAgo = new Date('2026-01-01T00:00:00Z')
      yield* Effect.forEach([gateStep, besideOwn], folder => fs.utimes(folder, longAgo, longAgo))

      const removed = [path.join(runRoot, 'notrecode-cli-removed'), path.join(scratch, 'notrecode-cli-removed')]
      const outlived = yield* TestLeaks.outlived({ fresh: [own, gateStep, besideOwn, young, ...removed], runRoot })
      assert.deepStrictEqual([...outlived.own], [own])
      assert.deepStrictEqual([...outlived.elsewhere], [gateStep, besideOwn])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('blames every pid until a command can be traced to a checkout', () => {
    assert.deepStrictEqual(
      TestLeaks.leakedOf({ output: parallelAgent.snapshot, roots, prefixes: ['notrecode-cli-', 'notrecode-web-'], gone: () => true }).map(named => named.pid),
      [701, 702, 703],
      'a scan that cannot tell the checkouts apart fails closed',
    )
  })

  it('keeps only the temporary directories whose name carries a harness prefix', () => {
    const homes = TestLeaks.temporaryHomes({
      entries: [
        { root: '/tmp', name: 'notrecode-cli-JehgtG' },
        { root: '/tmp', name: 'notrecode-verify-abc' },
        { root: '/tmp', name: 'someone-else' },
        { root: '/tmp', name: 'xnotrecode-cli-JehgtG' },
      ],
      prefixes: ['notrecode-cli-', 'notrecode-verify-'],
    })
    assert.deepStrictEqual(
      homes.map(home => home.path),
      ['/tmp/notrecode-cli-JehgtG', '/tmp/notrecode-verify-abc'],
    )
  })

  it('needs the harness prefixes only when a process names a home under a temporary root', () => {
    assert.isTrue(TestLeaks.namesTemporaryHome({ output: '601 node daemon.ts --home /tmp/anything/home', roots }))
    assert.isTrue(TestLeaks.namesTemporaryHome({ output: '602 node daemon.ts --home="/var/folders/x/T/a b/home"', roots }))
    assert.isFalse(TestLeaks.namesTemporaryHome({ output: '603 node daemon.ts --home /Users/someone/.notrecode', roots }))
    assert.isFalse(TestLeaks.namesTemporaryHome({ output: '604 node daemon.ts --home /tmp-old/x/home', roots }))
    assert.isFalse(TestLeaks.namesTemporaryHome({ output: '605 node vitest.mjs run /tmp/x', roots }))
  })

  it.effect('lists a directory under the temporary root once, also when that root is its own real path', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const made = yield* fs.makeTempDirectoryScoped({ prefix: 'listed-once-' })
      const { entries } = yield* TestLeaks.entries
      const listed = entries.filter(entry => entry.name === path.basename(made)).map(entry => entry.root)

      assert.isAbove(listed.length, 0)
      assert.strictEqual(new Set(listed).size, listed.length)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('counts a root the run can neither list nor write as empty, and fails on one it can write but not list', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const closed = yield* fs.makeTempDirectoryScoped({ prefix: 'closed-root-' })
      const hidden = yield* fs.makeTempDirectoryScoped({ prefix: 'hidden-root-' })
      yield* Effect.acquireRelease(Effect.all([fs.chmod(closed, 0o000), fs.chmod(hidden, 0o300)]), () =>
        Effect.all([fs.chmod(closed, 0o700), fs.chmod(hidden, 0o700)]).pipe(Effect.ignore),
      )

      assert.deepStrictEqual(yield* TestLeaks.namesIn(closed), [])
      const refused = yield* TestLeaks.namesIn(hidden).pipe(Effect.flip)
      assert.include(refused.message, `could not list the temporary root ${hidden}`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('names every leftover directory with its test, and a recovery for exactly the ones that stay', () => {
    const inRoot = { path: '/tmp/mtr-abc/notrecode-cli-a', holds: ['home', 'project'], madeBy: ['apps/cli/test/a.test.ts'] }
    const outside = { path: '/tmp/notrecode-cli-b', holds: [], madeBy: ['1', '2', '3', '4', '5', '6', '7'] }
    const report = TestLeaks.homeReport({ homes: [inRoot, outside], removedWith: '/tmp/mtr-abc' })
    assert.include(report, inRoot.path)
    assert.include(report, 'holds home, project')
    assert.include(report, 'made by apps/cli/test/a.test.ts')
    assert.include(report, 'made by 1, 2, 3, 4, 5 and 2 more')
    assert.include(report, 'NOTRECODE_TEST_KEEP_TMP=1')
    assert.match(report, /rm -rf <path>.*never a prefix or a wildcard: \/tmp\/notrecode-cli-b$/mu)
    assert.notInclude(TestLeaks.homeReport({ homes: [inRoot], removedWith: '/tmp/mtr-abc' }), 'rm -rf')
  })

  it('names every pid, the reason and a recovery that stops exactly those pids', () => {
    const report = TestLeaks.leakReport([{ pid: 501, command: 'node daemon.ts --home /tmp/notrecode-cli-x/home', home: '/tmp/notrecode-cli-x/home' }])
    assert.include(report, '501')
    assert.include(report, 'kill <pid>')
    assert.include(report, 'never a pattern or a wildcard')
    assert.include(report, 'only reports')
  })

  it.layer(NodeServices.layer)(it => {
    it.effect(
      'reads the checkout a command’s files sit in, and none for a command that names no checkout',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // A worktree's `.git` is a file and a clone's is a directory: both mark the root the files below belong to.
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-leaks-checkouts-' })
          const ours = path.join(scratch, 'ours')
          const theirs = path.join(scratch, 'theirs')
          yield* Effect.forEach([ours, theirs], root => fs.makeDirectory(path.join(root, 'apps/web/src'), { recursive: true }), { concurrency: 2 })
          yield* fs.writeFileString(path.join(ours, '.git'), 'gitdir: /somewhere/.git/worktrees/ours\n')
          yield* fs.makeDirectory(path.join(theirs, '.git'), { recursive: true })
          const checkouts = yield* TestLeaks.checkoutsOf({
            root: ours,
            commands: [
              `node ${path.join(ours, 'apps/web/src/dev.ts')} --port 0 --home /tmp/notrecode-web-a/home`,
              `node ${path.join(theirs, 'apps/web/src/dev.ts')} --port 0 --home /tmp/notrecode-web-b/home`,
              '/bin/sh -c DSH=1 exec daemon --home /tmp/notrecode-cli-c/home',
            ],
          })
          assert.strictEqual(checkouts.root, ours)
          assert.strictEqual(checkouts.of(`node ${path.join(ours, 'apps/web/src/dev.ts')} --port 0 --home /tmp/notrecode-web-a/home`), ours)
          assert.strictEqual(checkouts.of(`node ${path.join(theirs, 'apps/web/src/dev.ts')} --port 0 --home /tmp/notrecode-web-b/home`), theirs)
          assert.isUndefined(checkouts.of('/bin/sh -c DSH=1 exec daemon --home /tmp/notrecode-cli-c/home'))
        }),
      20_000,
    )

    it.effect(
      'reads the prefixes the harnesses really use from their sources',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const repoRoot = path.resolve(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '../../..')
          const prefixes = yield* TestLeaks.prefixes(repoRoot)
          assert.include(prefixes, 'notrecode-cli-', 'the CLI test harness temp home')
          assert.include(prefixes, 'notrecode-verify-', 'the verification scratch temp home')
          // `recordedGate` (tooling/gate-cache/cache.ts) makes this folder beside the system tests of the same landing gate.
          assert.deepStrictEqual(
            prefixes.filter(prefix => 'gate-cache-reads-AbCdEf'.startsWith(prefix)),
            [],
            'the recording folder of a gate check carries no name a test gives its home',
          )
          // One entry per distinct prefix, each the literal head of one temp-directory prefix value: a fixed count would only track how
          // many tests exist, so the check names the two ways the scan can go wrong instead.
          assert.strictEqual(new Set(prefixes).size, prefixes.length, 'one entry per distinct prefix, not one per call site or line')
          for (const prefix of prefixes) assert.match(prefix, /^[^\n]{1,64}$/u, 'a prefix is one short literal, not a match that ran across source lines')
        }),
      20_000,
    )
  })
})
