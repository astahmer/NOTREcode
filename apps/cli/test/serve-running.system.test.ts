import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { type Cause, Console, Effect, FileSystem, Option, Path, Queue, Ref, Result, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, CommandLine } from 'effect/process'
import { servedBundle } from '@notrecode/cli-testing/served'

/**
 * `notre serve` on a home that already serves, on the BUNDLE (AGENTS Toolchain 10), one command for every case (owner,
 * 2026-12-11): the same build prints `already running at <url>` plus a one-use login link and exits 0, `--open` calls the
 * browser opener `BROWSER` names, `--restart` replaces the same build, and an older or a newer build is replaced without
 * being asked: the successor takes the port over, the old one drains, and the command prints old → new and a link, then
 * exits. The old `serve restart`, `--takeover` and `--no-takeover` are gone. A real server serves a scratch home on an
 * ephemeral port, owned by the test's stdin pipe; the successors a one-shot `notre serve` starts are stopped by this test.
 *
 * The running build is what the home's `servers/served.json` records: this file edits that stamp to an older one, which
 * is exactly the comparison the next `notre serve` makes.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | import('effect').Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The record `notre serve` writes: the address, the pid that owns it, and (schema 3) the build that wrote it. */
const Record = Schema.Struct({
  schema: Schema.Number,
  pid: Schema.Int,
  url: Schema.String,
  build: Schema.optionalKey(Schema.String),
})

/** Waits on a fact another process makes true, reading it every 100 ms, for at most `within`. */
const eventually = <A>(fact: Effect.Effect<A>, done: (value: A) => boolean, what: string, within: `${number} seconds` = '60 seconds') =>
  fact.pipe(
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: done }),
    Effect.timeoutOption(within),
    Effect.flatMap(Option.match({ onNone: () => Effect.die(new Error(`timed out waiting for ${what}`)), onSome: Effect.succeed })),
  )

/** What a scratch installation keeps between its commands: the home, the project it serves from, and the bundle. */
const scratchHome = (bundle: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-running-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.makeDirectory(project, { recursive: true })

    const recordFile = path.join(home, 'servers', 'served.json')
    const readRecord = () =>
      Effect.gen(function* () {
        const text = yield* fs.readFileString(recordFile).pipe(Effect.option)

        if (Option.isNone(text)) return Option.none<typeof Record.Type>()
        return Schema.decodeUnknownOption(Schema.fromJsonString(Record))(text.value)
      })
    // Replaces the build stamp and every field it did not know: a record written from `readRecord`'s three keys is not one
    // `served.liveServer` can decode (it wants `startedAt`, `safe` and `safeHint` too), and `notre serve` then refuses to take
    // the home over as "held, with no recorded address yet" instead of reading an older build.
    const restampBuild = (build: string) =>
      Effect.gen(function* () {
        const document = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(
          yield* fs.readFileString(recordFile),
        )
        yield* fs.writeFileString(recordFile, JSON.stringify({ ...document, build }))
      })
    return { root, home, project, bundle, recordFile, readRecord, restampBuild }
  })

type Dirs = Effect.Success<ReturnType<typeof scratchHome>>

/**
 * Waits until no process of `group` is left, `within` at most, answering whether it emptied. Reads the group, not a pid: an
 * orphaned `cat` keeps the shell this scope spawned alive, so a pid is not what says the pipeline ended.
 */
const groupEmpty = (options: { readonly group: number; readonly within: `${number} seconds` }) =>
  Host.pipe(
    Effect.flatMap(host =>
      Effect.map(host.isGroupAlive(options.group), alive => !alive).pipe(
        Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: empty => empty }),
        Effect.timeoutOption(options.within),
        Effect.map(Option.isSome),
      ),
    ),
  )

/**
 * Ends the pipeline `startOwned` started and proves nothing of it survives: the owner pipe is closed (the server and any
 * successor it spawned see EOF), the group gets 15 s to empty, then SIGTERM and SIGKILL, and a group that outlives all
 * that fails the case instead of leaking a `notre serve` the next run has to find by hand.
 */
const endOwned = (options: { readonly group: number; readonly owner: Queue.Queue<Uint8Array, Cause.Done> }) =>
  Effect.gen(function* () {
    const host = yield* Host
    yield* Queue.end(options.owner)
    if (yield* groupEmpty({ group: options.group, within: '15 seconds' })) return
    yield* host.signalGroup({ pid: options.group, signal: 'SIGTERM' }).pipe(Effect.ignore)
    if (yield* groupEmpty({ group: options.group, within: '5 seconds' })) return
    yield* host.signalGroup({ pid: options.group, signal: 'SIGKILL' }).pipe(Effect.ignore)
    if (yield* groupEmpty({ group: options.group, within: '5 seconds' })) return
    return yield* Effect.die(
      new Error(
        `the \`notre serve\` process group ${String(options.group)} outlived its test scope (SIGTERM and SIGKILL sent): find it with \`ps -o pid,ppid,pgid,command -g ${String(options.group)}\` and stop its pids by number`,
      ),
    )
  })

/**
 * `notre serve` from the bundle, staying up behind the test owner pipe (`NOTRECODE_TEST_OWNER_PIPE`): its address, its
 * outputs so far, and the way to end it by closing the pipe. `cat` holds the pipe's other end so a child of this server
 * (a successor) inherits a live one instead of an EOF: the spawner closes the pipe it fed the server the moment that
 * server exits, and the successor would read an EOF the owner never sent. The pipeline runs `detached`, in its own
 * process group, so the scope can end every member of it and not only the shell Effect spawned.
 */
const startOwned = (options: { readonly dirs: Dirs; readonly args: ReadonlyArray<string>; readonly env?: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const host = yield* Host
    const owner = yield* Queue.unbounded<Uint8Array, Cause.Done>()
    const command = Result.getOrThrow(CommandLine.join([host.execPath, options.dirs.bundle, ...options.args], { format: 'posix' }))
    const child = yield* ChildProcess.make(`cat | ${command}`, {
      shell: '/bin/sh',
      cwd: options.dirs.project,
      env: {
        HOME: options.dirs.home,
        NOTRECODE_HOME: options.dirs.home,
        NOTRECODE_OPEN: '0',
        NOTRECODE_SHARED_SERVER: 'off',
        NOTRECODE_TEST_OWNER_PIPE: '1',
        ...options.env,
      },
      extendEnv: true,
      detached: true,
      stdin: { stream: Stream.fromQueue(owner), endOnDone: true },
    })
    const group = Number(child.pid)
    yield* Effect.addFinalizer(() => endOwned({ group, owner }))
    const stdout = yield* Ref.make('')
    const stderr = yield* Ref.make('')
    yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.runForEach(text => Ref.update(stdout, all => all + text)),
      Effect.forkScoped,
    )
    yield* child.stderr.pipe(
      Stream.decodeText,
      Stream.runForEach(text => Ref.update(stderr, all => all + text)),
      Effect.forkScoped,
    )
    const printed = yield* Ref.get(stdout).pipe(
      Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.split('\n').some(line => line.startsWith('http://')) }),
      Effect.timeoutOption('120 seconds'),
    )
    if (Option.isNone(printed)) {
      // Bounded: a server that died before printing leaves `cat` holding the pipeline, so the shell never exits and waiting
      // on `exitCode` would sit here until the case's own timeout instead of naming the server's own error.
      const code = yield* child.exitCode.pipe(Effect.map(Number), Effect.timeoutOption('10 seconds'))
      return yield* Effect.die(
        new Error(
          `notre serve printed no address: exit ${Option.match(code, { onNone: () => 'never (the shell outlived its server)', onSome: value => String(value) })}\nstdout:\n${yield* Ref.get(stdout)}\nstderr:\n${yield* Ref.get(stderr)}`,
        ),
      )
    }
    const url = printed.value.split('\n').find(line => line.startsWith('http://')) ?? ''
    assert.notStrictEqual(url, '', `notre serve printed no address:\n${yield* Ref.get(stdout)}\n${yield* Ref.get(stderr)}`)

    return { child, url, text: () => Ref.get(stdout), errors: () => Ref.get(stderr), closeOwnerPipe: Queue.end(owner) }
  })

/** `notre <args>` from the bundle against the scratch home: its exit code and both outputs. */
const notre = (options: { readonly dirs: Dirs; readonly args: ReadonlyArray<string>; readonly env?: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const host = yield* Host
    const child = yield* ChildProcess.make(host.execPath, [options.dirs.bundle, ...options.args], {
      cwd: options.dirs.project,
      env: {
        HOME: options.dirs.home,
        NOTRECODE_HOME: options.dirs.home,
        NOTRECODE_OPEN: '0',
        NOTRECODE_SHARED_SERVER: 'off',
        ...options.env,
      },
      extendEnv: true,
      stdin: 'ignore',
    })
    const [stdout, stderr, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
      { concurrency: 'unbounded' },
    )

    return { code: Number(code), stdout, stderr }
  })

describe('notre serve on a home that already serves', () => {
  live(
    'same build: the address and a one-use link; --open calls the opener; --restart, an older and a newer build are taken over',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const bundle = path.join(yield* servedBundle, 'notre.mjs')
        const dirs = yield* scratchHome(bundle)
        const first = yield* startOwned({ dirs, args: ['serve', '--port', '0'] })
        const record = Option.getOrThrow(yield* eventually(dirs.readRecord(), Option.isSome, 'the running server to record its address'))
        assert.strictEqual(record.url.replace(/\/$/u, ''), first.url, 'the record names the address it bound')
        // The successors a one-shot `notre serve` starts hold no owner pipe: whichever serves at the end is this test's to stop.
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const last = yield* dirs.readRecord().pipe(Effect.orElseSucceed(() => Option.none<typeof Record.Type>()))
            if (Option.isNone(last) || last.value.pid === record.pid) return
            yield* host.signal({ pid: last.value.pid, signal: 'SIGTERM' }).pipe(Effect.ignore)
            yield* eventually(host.isAlive(last.value.pid), alive => !alive, 'the last successor to stop', '30 seconds').pipe(Effect.ignore)
          }),
        )

        // 1. Same build: the command works — the running address, a one-use link minted by that server, exit 0.
        yield* Console.log('serve-running: step 1, same build')
        const same = yield* notre({ dirs, args: ['serve', '--port', '0'] }).pipe(Effect.timeout('120 seconds'))
        assert.strictEqual(same.code, 0, `a second \`notre serve\` on the same build exits 0: ${same.stderr}`)
        assert.include(same.stdout, `already running at ${first.url}`)
        const sameLink = /web UI: (\S+#login=\S+)/u.exec(same.stdout)?.[1] ?? ''
        assert.notStrictEqual(sameLink, '', `the already-running line carries a login link: ${same.stdout}`)
        assert.isTrue(yield* host.isAlive(record.pid), 'the running server was never touched')
        assert.strictEqual(Option.getOrThrow(yield* dirs.readRecord()).pid, record.pid)

        // 2. The old spellings are gone, not aliased: `serve restart`, `--takeover` and `--no-takeover` are refused.
        yield* Console.log('serve-running: step 2, removed spellings')
        for (const args of [
          ['serve', 'restart'],
          ['serve', '--takeover'],
          ['serve', '--no-takeover'],
        ]) {
          const removed = yield* notre({ dirs, args }).pipe(Effect.timeout('120 seconds'))
          assert.notStrictEqual(removed.code, 0, `\`notre ${args.join(' ')}\` is refused: ${removed.stdout}`)
        }
        assert.strictEqual(Option.getOrThrow(yield* dirs.readRecord()).pid, record.pid, 'a refused spelling touched nothing')

        // 3. --open runs the opener BROWSER names, with the link it printed.
        yield* Console.log('serve-running: step 3, --open')
        const opened = path.join(dirs.root, 'opened')
        const opener = path.join(dirs.root, 'opener.sh')
        yield* fs.writeFileString(opener, `#!/bin/sh\nprintf '%s' "$1" > '${opened}'\n`)
        yield* fs.chmod(opener, 0o755)
        const withOpen = yield* notre({ dirs, args: ['serve', '--port', '0', '--open'], env: { BROWSER: opener, NOTRECODE_OPEN: '1' } }).pipe(
          Effect.timeout('120 seconds'),
        )
        assert.strictEqual(withOpen.code, 0, `--open still exits 0: ${withOpen.stderr}`)
        assert.isTrue(yield* fs.exists(opened), 'the injected opener ran')
        assert.match(yield* fs.readFileString(opened), /#login=\S+/u, 'the browser was handed a one-use login link')

        // Each takeover below: `notre serve` exits 0 once the successor serves, says so with the version change and a link,
        // the replaced server drains and exits, and the home records the successor. The readiness wait is
        // `server.restartReadyMs`, so a loaded host gets five minutes instead of the two-minute default.
        const configured = yield* notre({ dirs, args: ['config', 'set', 'server.restartReadyMs', '300000'] }).pipe(Effect.timeout('120 seconds'))
        assert.strictEqual(configured.code, 0, `notre config set server.restartReadyMs: ${configured.stderr}`)
        const takenOver = (options: { readonly step: string; readonly args: ReadonlyArray<string>; readonly stamp?: string }) =>
          Effect.gen(function* () {
            yield* Console.log(`serve-running: ${options.step}`)
            const before = Option.getOrThrow(yield* dirs.readRecord())
            if (options.stamp !== undefined) yield* dirs.restampBuild(options.stamp)
            const ran = yield* notre({ dirs, args: options.args }).pipe(Effect.timeout('360 seconds'))
            assert.strictEqual(ran.code, 0, `${options.step}: \`notre ${options.args.join(' ')}\`: ${ran.stderr}`)
            assert.include(ran.stdout, `took ${first.url} over`, `${options.step}: it says it took the address over`)
            assert.match(ran.stdout, /version: .+ → .+/u, `${options.step}: it prints old → new`)
            assert.match(ran.stdout, /web UI: \S+#login=\S+/u, `${options.step}: it prints a fresh one-use link`)
            assert.notInclude(ran.stdout, 'already running', `${options.step}: it did not open the old server`)
            const after = Option.getOrThrow(
              yield* eventually(
                dirs.readRecord(),
                found => Option.match(found, { onNone: () => false, onSome: next => next.pid !== before.pid }),
                `${options.step}: the successor to record itself`,
              ),
            )
            assert.strictEqual(after.url.replace(/\/$/u, ''), first.url, `${options.step}: the successor serves the same address`)
            yield* eventually(host.isAlive(before.pid), alive => !alive, `${options.step}: the replaced server to drain and exit`, '60 seconds')
            assert.isTrue(yield* host.isAlive(after.pid), `${options.step}: the successor serves`)
          })

        // 4. --restart replaces the same build: a wedged server has no other trigger.
        yield* takenOver({ step: 'step 4, --restart on the same build', args: ['serve', '--restart'] })
        // 5. An older build is replaced without being asked (`mjuohs00` is 2026-01-01 in base36, older than any bundle).
        yield* takenOver({ step: 'step 5, an older build', args: ['serve'], stamp: 'mjuohs00-0badc0de' })
        // 6. A newer build too: the build this command runs is the one asked for (`zzzzzzz0` is 2059 in base36).
        yield* takenOver({ step: 'step 6, a newer build', args: ['serve'], stamp: 'zzzzzzz0-0badc0de' })
        yield* first.closeOwnerPipe
        yield* Console.log('serve-running: done')
      }),
    // A cold bundle build on a loaded host (the run's shared bundle, built once per `vitest` run) plus eight bundle
    // commands and three takeovers: the served proofs' budget, with room for the build.
    900_000,
  )
})
