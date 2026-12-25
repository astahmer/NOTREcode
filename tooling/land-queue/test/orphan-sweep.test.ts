import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runProgram } from '../../vitest/run-program.ts'
import { program } from '../orphan-sweep.ts'

/**
 * `tooling/land-queue/orphan-sweep.ts` is the ONE rule for "a process a gate left behind": the gate sweeps what it
 * selects (`land-git.sh`) and the periodic check reports it (`verification/src/checks/lander.ts`). This test drives it
 * over recorded `ps` dumps, so the rule is proven without a real leak: pid 1 parent, the lander clone in the command
 * line or the cwd, and an age at or past the gate budget.
 */
const script = 'tooling/land-queue/orphan-sweep.ts'

const root = '/Users/me/wt/_lander'

/** What `ps -A -ww -o pid=,ppid=,etime=,command=` prints, cut to the rows that matter here. */
const dump = (...rows: ReadonlyArray<string>) => `${rows.join('\n')}\n`

interface Orphan {
  readonly pid: number
  readonly ageSeconds: number
  readonly command: string
}

interface ExecuteOptions {
  /** Starts the file by path, as the gate does, instead of running its program in this process. */
  readonly start?: boolean
  readonly path?: string
  readonly env?: Readonly<Record<string, string>>
  /**
   * Executables written into a `bin` directory that `{bin}` names, so a case can break or hide `ps` ahead of the host's
   * own: a rule that answers with nothing when a stage dies is what the gate reads as clean.
   */
  readonly bins?: Readonly<Record<string, string>>
}

const execute = (argv: ReadonlyArray<string>, files: Readonly<Record<string, string>> = {}, options: ExecuteOptions = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..')
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-orphan-sweep-' })
    const written: Record<string, string> = {}
    for (const [name, content] of Object.entries(files)) {
      written[name] = path.join(directory, name)
      yield* fs.writeFileString(written[name] ?? '', content)
    }
    const bin = options.bins === undefined ? undefined : path.join(directory, 'bin')
    if (bin !== undefined) {
      yield* fs.makeDirectory(bin)
      for (const [name, content] of Object.entries(options.bins ?? {})) {
        const file = path.join(bin, name)
        yield* fs.writeFileString(file, content)
        yield* fs.chmod(file, 0o755)
      }
    }
    const substitute = (value: string) => {
      const named = Object.entries(written).reduce((text, [name, file]) => text.replaceAll(`{${name}}`, file), value)
      return bin === undefined ? named : named.replaceAll('{bin}', bin)
    }
    const extraEnv: Record<string, string> = {}
    for (const [name, value] of Object.entries(options.env ?? {})) extraEnv[name] = substitute(value)
    const resolved = argv.map(substitute)
    const env = { ...(options.path === undefined ? {} : { PATH: substitute(options.path) }), ...extraEnv }
    if (options.start !== true) return yield* runProgram(program, { args: resolved, cwd: repoRoot, env })
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [script, ...resolved], {
        cwd: repoRoot,
        env,
        extendEnv: true,
        stdin: 'ignore',
      }),
    )
    const [code, stdout, stderr] = yield* Effect.all(
      [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
      { concurrency: 'unbounded' },
    )

    return { code: Number(code), stdout, stderr }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const run = (args: ReadonlyArray<string>, files: Readonly<Record<string, string>> = {}, options: ExecuteOptions = {}) => execute(args, files, options)

/** The default output: one `pid<TAB>ageSeconds<TAB>command` line per selected process. */
const readOrphans = (stdout: string): ReadonlyArray<Orphan> =>
  stdout
    .split('\n')
    .filter(line => line !== '')
    .map(line => {
      const [pid, ageSeconds, ...command] = line.split('\t')
      return { pid: Number(pid), ageSeconds: Number(ageSeconds), command: command.join('\t') }
    })

describe('orphan-sweep', () => {
  it.effect('selects a pid-1 process whose command names the clone and is older than the budget', () =>
    Effect.gen(function* () {
      const dumpFile = dump(
        `  101     1 02:03:04 /usr/bin/node ${root}/apps/web/src/dev.ts --port 0`,
        `  102     1 00:10:00 /usr/bin/node /somewhere/else/app.ts`,
        `  103   101 02:03:04 /usr/bin/node ${root}/apps/web/src/dev.ts --port 0`,
        `  104     1 00:10 /usr/bin/node ${root}/apps/web/src/dev.ts --port 0`,
      )
      const result = yield* run(['--root', root, '--budget-seconds', '3600', '--ps-file', '{ps}'], { ps: dumpFile })
      assert.strictEqual(result.code, 0, result.stderr)
      assert.deepStrictEqual(readOrphans(result.stdout), [{ pid: 101, ageSeconds: 7384, command: `/usr/bin/node ${root}/apps/web/src/dev.ts --port 0` }])
    }),
  )

  it.effect('keeps a process whose cwd is under the clone when its command line is not', () =>
    Effect.gen(function* () {
      const ps = dump(
        `  201     1 01:00:00 /usr/bin/node --import vite`,
        `  202     1 01:00:00 /usr/bin/node --import vite`,
        `  203     1 01:00:00 /usr/bin/node --import vite`,
      )
      const cwd = `201\t${root}/apps/web\n202\t/Users/me/work/other\n`
      const result = yield* run(['--root', root, '--budget-seconds', '60', '--ps-file', '{ps}', '--cwd-file', '{cwd}'], { ps, cwd })
      assert.strictEqual(result.code, 0, result.stderr)
      assert.deepStrictEqual(
        readOrphans(result.stdout).map(orphan => orphan.pid),
        [201],
      )
    }),
  )

  it.effect('finds a process by its real folder when the root it is given is a link', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const work = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      yield* fs.makeDirectory(`${work}/real`)
      yield* fs.symlink(`${work}/real`, `${work}/link`)
      const ps = dump(`  221     1 01:00:00 /usr/bin/node --import vite`, `  222     1 01:00:00 /usr/bin/node ${work}/link/a.ts`)
      const cwd = `221\t${work}/real/apps/web\n`
      const result = yield* run(['--root', `${work}/link`, '--budget-seconds', '60', '--ps-file', '{ps}', '--cwd-file', '{cwd}'], { ps, cwd })
      assert.strictEqual(result.code, 0, result.stderr)
      assert.deepStrictEqual(
        readOrphans(result.stdout).map(orphan => orphan.pid),
        [221, 222],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('reads the cwd record through ORPHAN_SWEEP_CWD_FILE as --cwd-file', () =>
    Effect.gen(function* () {
      const ps = dump(`  211     1 01:00:00 /usr/bin/node --import vite`, `  212     1 01:00:00 /usr/bin/node --import vite`)
      const cwd = `211\t${root}/apps/web\n212\t/Users/me/work/other\n`
      const result = yield* run(['--root', root, '--budget-seconds', '60', '--ps-file', '{ps}'], { ps, cwd }, { env: { ORPHAN_SWEEP_CWD_FILE: '{cwd}' } })
      assert.strictEqual(result.code, 0, result.stderr)
      assert.deepStrictEqual(
        readOrphans(result.stdout).map(orphan => orphan.pid),
        [211],
      )
    }),
  )

  it.effect('reads the three etime shapes macOS and Linux print, and the budget boundary is inclusive', () =>
    Effect.gen(function* () {
      const ps = dump(
        `  301     1    10:00 /usr/bin/node ${root}/a.mjs`,
        `  302     1 01:00:00 /usr/bin/node ${root}/b.mjs`,
        `  303     1 2-03:04:05 /usr/bin/node ${root}/c.mjs`,
        `  304     1       59 /usr/bin/node ${root}/d.mjs`,
      )
      const result = yield* run(['--root', root, '--budget-seconds', '3600', '--ps-file', '{ps}'], { ps })
      assert.strictEqual(result.code, 0, result.stderr)
      assert.deepStrictEqual(
        readOrphans(result.stdout).map(orphan => [orphan.pid, orphan.ageSeconds]),
        [
          [302, 3600],
          [303, 183845],
        ],
      )
    }),
  )

  it.effect('takes several roots and prints bare pids for the gate that ends what it selected', () =>
    Effect.gen(function* () {
      const ps = dump(
        `  401     1 00:05:00 /usr/bin/node ${root}/gate-wt/a.ts`,
        `  402     1 00:05:00 /usr/bin/node ${root}-clone/b.ts`,
        `  403     1 00:05:00 /usr/bin/node /Users/me/elsewhere/c.ts`,
      )
      const result = yield* run(['--root', `${root}/gate-wt`, '--root', `${root}-clone`, '--budget-seconds', '0', '--pids', '--ps-file', '{ps}'], {
        ps,
      })
      assert.strictEqual(result.code, 0, result.stderr)
      assert.deepStrictEqual(result.stdout.trim().split('\n'), ['401', '402'])
    }),
  )

  it.effect('with the gate minimal PATH and no external awk or sort, several roots still answer bare pids', () =>
    Effect.gen(function* () {
      const ps = dump(
        `  401     1 00:05:00 /usr/bin/node ${root}/gate-wt/a.ts`,
        `  402     1 00:05:00 /usr/bin/node ${root}-clone/b.ts`,
        `  403     1 00:05:00 /usr/bin/node /Users/me/elsewhere/c.ts`,
      )
      const result = yield* run(
        ['--root', `${root}/gate-wt`, '--root', `${root}-clone`, '--budget-seconds', '0', '--pids', '--ps-file', '{ps}'],
        { ps },
        { path: '/usr/bin:/bin:/usr/sbin:/sbin', start: true },
      )
      assert.strictEqual(result.code, 0, result.stderr)
      assert.deepStrictEqual(result.stdout.trim().split('\n'), ['401', '402'])
    }),
  )

  /**
   * The gate sweeps what this prints and the periodic check reports it, so "exit 0, nothing printed" is read as "no
   * orphan was left behind". A stage that dies must therefore never leave that shape behind.
   */
  it.effect('a failing ps is a loud failure, never an empty selection the gate reads as clean', () =>
    Effect.gen(function* () {
      const result = yield* run(['--root', `${root}/gate-wt`, '--budget-seconds', '0', '--pids'], undefined, {
        bins: { ps: '#!/bin/sh\necho "ps: broken process table" >&2\nexit 1\n' },
        path: '{bin}',
        start: true,
      })
      assert.strictEqual(result.code, 3, `a failed stage exits 3, never 0 with nothing printed: ${result.stderr}`)
      assert.match(result.stderr, /stage: ps/u)
      assert.strictEqual(result.stdout, '')
    }),
  )

  it.effect('a process list longer than the sweep reads is refused, never swept in part', () =>
    Effect.gen(function* () {
      const rows = `const row = '1 2 00:01 ' + 'x'.repeat(1013) + '\\n'; process.stdout.write(row.repeat(9 * 1024))`
      const result = yield* run(['--root', `${root}/gate-wt`, '--budget-seconds', '0', '--pids'], undefined, {
        bins: { ps: `#!/bin/sh\nexec "${process.execPath}" -e "${rows}"\n` },
        path: '{bin}',
        start: true,
      })
      assert.strictEqual(result.code, 3, `a cut process list exits 3, never 0: ${result.stderr}`)
      assert.match(result.stderr, /printed more than the 8388608 bytes/u)
      assert.strictEqual(result.stdout, '')
    }),
  )

  it.effect('a stage missing from PATH is refused by name, before its absence can answer as clean', () =>
    Effect.gen(function* () {
      const result = yield* run(['--root', `${root}/gate-wt`, '--budget-seconds', '0', '--pids'], undefined, {
        bins: {},
        path: '{bin}',
      })
      assert.strictEqual(result.code, 3, `a missing stage exits 3, never 0: ${result.stderr}`)
      assert.match(result.stderr, /required tool\(s\) not on PATH: ps/u)
      assert.strictEqual(result.stdout, '')
    }),
  )

  it.effect('a missing root is a refusal that names the flag, never a silent empty answer', () =>
    Effect.gen(function* () {
      const result = yield* run(['--ps-file', '{ps}'], { ps: dump(`  501     1 00:05:00 /usr/bin/node ${root}/a.ts`) })
      assert.strictEqual(result.code, 2)
      assert.match(result.stderr, /--root/u)
    }),
  )

  it.effect('a missing ps file, a bad budget and an unknown flag are refusals naming the argument', () =>
    Effect.gen(function* () {
      const missing = yield* run(['--root', root, '--ps-file', '{absent}'])
      assert.strictEqual(missing.code, 2)
      assert.match(missing.stderr, /--ps-file .* does not exist/u)
      const budget = yield* run(['--root', root, '--budget-seconds', 'soon'])
      assert.strictEqual(budget.code, 2)
      assert.match(budget.stderr, /--budget-seconds needs a whole number of seconds/u)
      const unknown = yield* run(['--root', root, '--wat'])
      assert.strictEqual(unknown.code, 2)
      assert.match(unknown.stderr, /unknown argument --wat/u)
    }),
  )
})
