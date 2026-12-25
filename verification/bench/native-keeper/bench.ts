import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeStdio from '@effect/platform-node/NodeStdio'
import { Clock, Console, Effect, FileSystem, Layer, Option, Path, Schedule, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { dialKeeper } from '../../../plugins/agent-runtimes/src/keeper/node.ts'
import { decodeKeeperRecord, encodeClientFrame, encodeKeeperSpec, socketLines } from '../../../plugins/agent-runtimes/src/keeper/wire.ts'

/**
 * The built-in keeper and a native one (`plugins/agent-runtimes/native`), side by side: `node verification/bench/native-keeper/bench.ts <compare|measure> <helper…>`,
 * run from the repository root. A helper is a path to a native binary, or `node` for the built-in one, which is the first
 * in the list by convention: `compare` holds every other helper's answers against the first one's, byte for byte, with
 * only process ids, ports, tokens, times and the scratch folder replaced.
 */

const source = 'plugins/agent-runtimes/src/keeper/keeper-main.ts'
const commandOf = (helper: string) => (helper === 'node' ? ['node', source] : [helper])
const nameOf = (helper: string) => (helper === 'node' ? 'node' : (helper.split('/').at(-2) ?? helper))

interface Setup {
  readonly script: string
  readonly binary?: string
  readonly cwd?: string
  readonly attachTimeoutMs?: number
  readonly session?: { readonly idleMs: number; readonly backgroundPinMs: number; readonly unansweredMs: number }
}

const poll = Schedule.spaced('5 millis')

/** Starts one helper with a `/bin/sh` script as its CLI, and waits for its record. The scope's end kills both. */
const open = Effect.fn('helper open')(function* (helper: string, setup: Setup) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'helper-' })
  const record = path.join(home, 'keepers', 'run.json')
  const spool = path.join(home, 'keepers', 'run.spool')
  const cleanup = path.join(home, 'pictures')
  yield* fs.makeDirectory(path.join(home, 'keepers'), { recursive: true })
  yield* fs.makeDirectory(path.join(cleanup, 'deep'), { recursive: true })
  yield* fs.writeFileString(path.join(cleanup, 'deep', 'one.png'), 'x')
  const [program = 'node', ...args] = commandOf(helper)
  const started = yield* Clock.currentTimeMillis
  const child = yield* spawner.spawn(ChildProcess.make(program, args, { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore', extendEnv: true }))
  const spec = encodeKeeperSpec({
    runId: 'run',
    binary: setup.binary ?? '/bin/sh',
    args: ['-c', setup.script],
    cwd: setup.cwd ?? home,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    record,
    spool,
    owner: { home, pid: child.pid },
    attachTimeoutMs: setup.attachTimeoutMs ?? 20_000,
    cleanup: [cleanup],
    account: null,
    session: setup.session ?? null,
  })
  yield* Stream.run(Stream.make(new TextEncoder().encode(`${spec}\n`)), child.stdin)
  const listening = yield* fs
    .readFileString(record)
    .pipe(
      Effect.option,
      Effect.map(Option.flatMap(decodeKeeperRecord)),
      Effect.repeat({ schedule: poll, until: Option.isSome }),
      Effect.flatMap(Effect.fromOption),
      Effect.timeout('20 seconds'),
    )

  const masked = (text: string) =>
    text
      .replaceAll(home, 'HOME')
      .replaceAll(listening.token, 'TOKEN')
      .replace(/"(childPid|pid|port|keeper|by|at)":\d+/g, '"$1":0')
      // Today's helper quotes the CLI's command line here and leaves the signal out; the native ones name the signal.
      .replace(/"signal":"(Unknown: ChildProcess\.exitCode|Process interrupted)(?:[^"\\]|\\.)*"/g, '"signal":"SIGNAL"')
      // Each says in its own words why the system refused to start the CLI.
      .replace(/the CLI could not start: [^"]*"/g, 'the CLI could not start"')
  const connect = Effect.gen(function* () {
    const connection = yield* socketLines(yield* dialKeeper(listening.port))
    const frames: Array<string> = []
    let closed = false
    yield* connection.lines.pipe(
      Stream.runForEach(line => Effect.sync(() => frames.push(line))),
      Effect.ensuring(Effect.sync(() => (closed = true))),
      Effect.forkScoped,
    )

    const until = (seen: () => boolean) => Effect.sync(seen).pipe(Effect.repeat({ schedule: poll, until: done => done }), Effect.timeout('20 seconds'))

    return {
      frames,
      raw: connection.write,
      send: (frame: Parameters<typeof encodeClientFrame>[0]) => connection.write(encodeClientFrame(frame)),
      hello: (after: number | null = 0, control?: false) =>
        connection.write(encodeClientFrame({ _tag: 'Hello', token: listening.token, after, pid: 1, ...(control === false ? { control } : {}) })),
      /** Waits for a frame that holds `text`. */
      sees: (text: string) => until(() => frames.some(frame => frame.includes(text))),
      ended: until(() => closed),
      seen: () => frames.map(masked),
    }
  })
  const launch = (connection: Effect.Success<typeof connect>, input: string | null = null, end = true) => connection.send({ _tag: 'Launch', input, end })
  /** What it leaves behind once it is gone: how it exited, and every file, by name and content. */
  const left = Effect.gen(function* () {
    const exit = yield* child.exitStatus.pipe(Effect.timeout('20 seconds'))
    const names = (yield* fs.readDirectory(home, { recursive: true })).toSorted()
    const files = yield* Effect.forEach(names, name =>
      fs.readFileString(path.join(home, name)).pipe(
        Effect.map(text => `${name}: ${masked(text)}`),
        Effect.orElseSucceed(() => name),
      ),
    )

    return { exit, files }
  })
  const spooled = fs.readFileString(spool).pipe(
    Effect.map(masked),
    Effect.orElseSucceed(() => 'no spool'),
  )

  /** Whether the process the CLI wrote down in `tool` is gone, now or within 5 s. */
  const toolGone = Effect.gen(function* () {
    const pid = (yield* fs.readFileString(path.join(home, 'tool'))).trim()
    yield* Effect.forEach(['tool', 'rows'], file => fs.remove(path.join(home, file), { force: true }))
    const alive = spawner
      .exitCode(ChildProcess.make('/bin/sh', ['-c', `kill -0 ${pid}`], { stdout: 'ignore', stderr: 'ignore' }))
      .pipe(Effect.map(code => code === 0))
    const gone = yield* alive.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: each => each }), Effect.timeoutOption('5 seconds'))
    if (Option.isNone(gone)) return yield* Effect.die('a process the CLI started still runs')
  })

  return { child, record: listening, started, connect, launch, left, spooled, toolGone }
})

/** One turn from its first line to its end: all frames, the spool before `Done`, and what is left after it. */
const wholeTurn =
  (setup: Setup, input: ReadonlyArray<string> = []) =>
  (helper: string) =>
    Effect.gen(function* () {
      const turn = yield* open(helper, setup)
      const server = yield* turn.connect
      yield* server.hello()
      yield* server.sees('Welcome')
      yield* turn.launch(server, null, input.length === 0)
      yield* Effect.forEach(input, server.raw)
      if (input.length > 0) yield* server.send({ _tag: 'EndInput' })
      yield* server.sees('"_tag":"Exit"')
      const spool = yield* turn.spooled
      yield* server.send({ _tag: 'Done' })

      return { frames: server.seen(), spool, left: yield* turn.left }
    })

const write = (json: string) => `{"_tag":"Write","text":${json}}`
const session = { idleMs: 200, backgroundPinMs: 60_000, unansweredMs: 60_000 }

/** A warm session stopped after two printed lines, of which a server stored `stored`: its lines stay exactly when one is not stored. */
const stoppedSession = (stored: number) => (helper: string) =>
  Effect.gen(function* () {
    const turn = yield* open(helper, { script: 'echo one; echo two; exec sleep 60', session: { ...session, idleMs: 60_000 } })
    const server = yield* turn.connect
    yield* server.hello()
    yield* server.sees('Welcome')
    yield* turn.launch(server, null, false)
    yield* server.sees('"seq":2')
    if (stored > 0) yield* server.send({ _tag: 'Ack', seq: stored })
    yield* server.send({ _tag: 'Kill' })
    yield* server.sees('"_tag":"Exit"')
    const left = yield* turn.left
    const kept = left.files.some(file => file.startsWith('keepers/run.spool: ') && file.includes('"text":"one"') && file.includes('"text":"two"'))
    if (kept !== stored < 2) return yield* Effect.die(kept ? 'stored lines were left behind' : 'lines no server stored are gone')

    return { frames: server.seen(), left }
  })

/**
 * A command in a process group of its own, as Claude Code starts one, and the line that announces it. `rows` says of both
 * processes what `ps` would: where a sandbox refuses `ps`, a stand-in on the PATH prints it.
 */
const startsTool = [
  'set -m; sleep 300 & tool=$!; set +m; echo $tool > tool',
  `printf '%s 1 %s Fri Dec 25 11:46:12 2026    \\n%s %s %s Fri Dec 25 11:46:12 2026    \\n' $$ $$ $tool $$ $tool > rows`,
  `echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tool-1","name":"Bash","input":{"command":"sleep 300"}}]}}'`,
].join('\n')

const scenarios = {
  'line endings': wholeTurn({ script: String.raw`printf 'a\r\nb\rc\n\n  d \ne\r'; sleep 0.2; printf '\nlast'` }),
  'odd bytes': wholeTurn({
    script: String.raw`printf 'bad \377\376 \303 end\ntab\t quote" back\\ \001\033[0m\177\n\342\200\250 \360\237\230\200\ncut \360\237'`,
  }),
  'a character split between two writes': wholeTurn({ script: String.raw`printf 'x\360\237'; sleep 0.2; printf '\230\200y\n'` }),
  'a 3 MB line, then 2000 short ones': wholeTurn({
    script: `awk 'BEGIN { s = "0123456789abcdef"; while (length(s) < 3000000) s = s s; print s; for (i = 0; i < 2000; i++) print "line " i }'`,
  }),
  '20 MB of output': wholeTurn({
    script: `awk 'BEGIN { s = "0123456789abcdef"; while (length(s) < 1000) s = s s; for (i = 0; i < 20000; i++) print i " " s }'`,
  }),
  'half a character, NUL and escapes typed in': wholeTurn({ script: 'cat' }, [
    write(String.raw`"half \ud83d alone\n"`),
    write(String.raw`"second half \uDE00, two first \ud83d\ud83d\ude00\n"`),
    write(String.raw`"whole \ud83d\ude00, escaped \\ud83d, slash \/, nul \u0000.\n"`),
  ]),
  '1 MB typed to a CLI that reads late': wholeTurn({ script: 'sleep 0.5; wc -c | tr -d " "' }, [write(JSON.stringify('é'.repeat(500_000)))]),
  'exit 3 and 60 stderr lines': wholeTurn({ script: 'i=0; while [ $i -lt 60 ]; do echo "problem $i" >&2; i=$((i+1)); done; echo out; exit 3' }),
  'a killed CLI': wholeTurn({ script: 'echo before; kill -9 $$' }),
  'a CLI that ends by SIGTERM': wholeTurn({ script: 'kill -15 $$' }),
  'no such binary': wholeTurn({ script: '', binary: '/nowhere/claude' }),
  'no such folder': wholeTurn({ script: 'echo never', cwd: '/nowhere' }),
  'frames nobody can read': wholeTurn({ script: 'cat' }, [
    'not json',
    '{"_tag":"Write"}',
    '{"_tag":"Unknown","text":"no"}',
    '[]',
    '',
    '{"_tag":"Write","text":5}',
    write(String.raw`"still here\n"`),
  ]),
  'a wrong token, a first frame that is no Hello': (helper: string) =>
    Effect.gen(function* () {
      const turn = yield* open(helper, { script: 'echo never', attachTimeoutMs: 1_500 })
      const wrong = yield* turn.connect
      yield* wrong.send({ _tag: 'Hello', token: 'guess', after: 0 })
      yield* wrong.send({ _tag: 'Launch', input: null, end: true })
      yield* wrong.ended
      const early = yield* turn.connect
      yield* early.send({ _tag: 'Launch', input: null, end: true })
      yield* early.ended

      return { frames: [...wrong.seen(), ...early.seen()], left: yield* turn.left }
    }),
  'a reconnect after the server went away': (helper: string) =>
    Effect.gen(function* () {
      const turn = yield* open(helper, { script: 'echo 1; echo 2; echo 3; read go; echo 4; echo 5' })
      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* turn.connect
          yield* server.hello()
          yield* server.sees('Welcome')
          yield* turn.launch(server, null, false)
          yield* server.sees('"seq":3')
          yield* server.send({ _tag: 'Ack', seq: 2 })
          yield* server.send({ _tag: 'Write', text: 'go\n' })
          yield* server.sees('"_tag":"Exit"')

          return server.seen()
        }),
      )
      const second = yield* turn.connect
      yield* second.hello(2)
      yield* second.sees('"_tag":"Exit"')
      const third = yield* turn.connect
      yield* third.hello(null)
      yield* third.sees('"_tag":"Exit"')
      const spool = yield* turn.spooled
      yield* third.send({ _tag: 'Done' })

      return { first, second: second.seen(), third: third.seen(), spool, left: yield* turn.left }
    }),
  'only the newest server writes, a reader does not take over': (helper: string) =>
    Effect.gen(function* () {
      const turn = yield* open(helper, { script: 'cat' })
      const older = yield* turn.connect
      yield* older.hello()
      yield* older.sees('Welcome')
      yield* turn.launch(older, null, false)
      yield* older.sees('Launched')
      const newer = yield* turn.connect
      yield* newer.hello()
      yield* newer.sees('Welcome')
      const reader = yield* turn.connect
      yield* reader.hello(0, false)
      yield* reader.sees('Welcome')
      yield* older.send({ _tag: 'Write', text: 'older\n' })
      yield* reader.send({ _tag: 'Write', text: 'reader\n' })
      yield* older.send({ _tag: 'EndInput' })
      yield* Effect.sleep('200 millis')
      yield* newer.send({ _tag: 'Write', text: 'newer\n' })
      yield* newer.send({ _tag: 'EndInput' })
      yield* Effect.forEach([older, newer, reader], each => each.sees('"_tag":"Exit"'))
      yield* newer.send({ _tag: 'Done' })

      return { older: older.seen(), newer: newer.seen(), reader: reader.seen(), left: yield* turn.left }
    }),
  'a stop': (helper: string) =>
    Effect.gen(function* () {
      const turn = yield* open(helper, { script: 'echo up; sleep 60 & wait' })
      const server = yield* turn.connect
      yield* server.hello()
      yield* server.sees('Welcome')
      yield* turn.launch(server)
      yield* server.sees('"seq":1')
      // Nobody wants a stopped CLI's lines, so the helper leaves without waiting for Done.
      yield* server.send({ _tag: 'Kill' })
      yield* server.sees('"_tag":"Exit"')

      return { frames: server.seen(), left: yield* turn.left }
    }),
  'a stopped session whose lines no server stored': stoppedSession(0),
  'a stopped session with one line not stored': stoppedSession(1),
  'a stopped session whose lines are all stored': stoppedSession(2),
  'a CLI that dies while its command runs': (helper: string) =>
    Effect.gen(function* () {
      // The helper notes the command's group a second after the line that announces it.
      const turn = yield* open(helper, { script: `${startsTool}\nsleep 3; kill -9 $$`, session: { ...session, idleMs: 60_000 } })
      const server = yield* turn.connect
      yield* server.hello()
      yield* server.sees('Welcome')
      yield* turn.launch(server, null, false)
      yield* server.sees('"_tag":"Exit"')
      yield* turn.toolGone
      yield* server.send({ _tag: 'Done' })

      return { frames: server.seen(), left: yield* turn.left }
    }),
  'a stop with a command that ignores it': (helper: string) =>
    Effect.gen(function* () {
      const turn = yield* open(helper, { script: `trap '' TERM; sleep 300 & echo $! > tool; echo up; wait; sleep 300` })
      const server = yield* turn.connect
      yield* server.hello()
      yield* server.sees('Welcome')
      yield* turn.launch(server)
      yield* server.sees('"seq":1')
      yield* server.send({ _tag: 'Kill' })
      yield* server.sees('"_tag":"Exit"')
      yield* turn.toolGone

      return { frames: server.seen(), left: yield* turn.left }
    }),
  'the helper told to stop while its CLI runs': (helper: string) =>
    Effect.gen(function* () {
      const turn = yield* open(helper, { script: 'echo up; exec sleep 60' })
      const server = yield* turn.connect
      yield* server.hello()
      yield* server.sees('Welcome')
      yield* turn.launch(server)
      yield* server.sees('"seq":1')
      yield* turn.child.kill({ killSignal: 'SIGTERM' }).pipe(Effect.ignore)

      // Its exit code (130 today, 0 for the native ones) is left out: nobody waits for a helper told to stop.
      return { files: (yield* turn.left).files }
    }),
  'a turn nobody comes back to': (helper: string) =>
    Effect.gen(function* () {
      const turn = yield* open(helper, { script: 'echo up; exec sleep 60', attachTimeoutMs: 300 })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* turn.connect
          yield* server.hello()
          yield* server.sees('Welcome')
          yield* turn.launch(server)
          yield* server.sees('"seq":1')
        }),
      )

      return { left: yield* turn.left }
    }),
  'a warm session left idle after its answer': (helper: string) =>
    Effect.gen(function* () {
      const turn = yield* open(helper, { script: `read ask; echo '{"type":"result"}'; cat; echo bye`, session })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* turn.connect
          yield* server.hello()
          yield* server.sees('Welcome')
          yield* turn.launch(server, `{"type":"user","message":"half \\ud83d"}\n`, false)
          yield* server.sees('"seq":1')
        }),
      )

      return { left: yield* turn.left }
    }),
}

/** Where two answers part, with a little of both around it. */
const difference = (one: string, other: string) => {
  let at = 0
  while (at < one.length && one[at] === other[at]) at += 1

  return `  first: …${one.slice(Math.max(0, at - 60), at + 100)}…\n  here:  …${other.slice(Math.max(0, at - 60), at + 100)}…`
}

const compare = Effect.fn('helpers compare')(function* (helpers: ReadonlyArray<string>) {
  const rows = yield* Effect.forEach(
    Object.entries(scenarios),
    ([name, scenario]) =>
      Effect.gen(function* () {
        const answers = yield* Effect.forEach(
          helpers,
          helper =>
            Effect.scoped(scenario(helper)).pipe(
              Effect.timeout('25 seconds'),
              Effect.map(answer => JSON.stringify(answer)),
              Effect.catchCause(cause => Effect.succeed(`failed: ${String(cause)}`)),
            ),
          { concurrency: 'unbounded' },
        )
        const [first = ''] = answers
        const failed = first.startsWith('failed') ? [`${nameOf(helpers[0] ?? '')}: ${first}`] : []
        const parted = answers.flatMap((answer, i) => (answer === first ? [] : [`${nameOf(helpers[i] ?? '')} differs:\n${difference(first, answer)}`]))
        const problems = [...failed, ...parted]
        yield* Console.log(
          `${problems.length === 0 ? 'same' : 'DIFFERENT'}  ${name}  (${first.length} characters)${problems.map(each => `\n${each}`).join('')}`,
        )

        return problems.length === 0
      }),
    { concurrency: 3 },
  )
  yield* Console.log(`${rows.filter(same => same).length} of ${rows.length} scenarios the same on ${helpers.map(nameOf).join(', ')}`)
})

/** A process's own memory in kB: its fair share of what it holds (Linux), or what is resident (elsewhere). */
const memoryOf = Effect.fn('helper memory')(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const shares = yield* fs.readFileString(`/proc/${pid}/smaps_rollup`).pipe(Effect.option)

  const share = Option.flatMap(shares, text => Option.fromNullishOr(/^Pss:\s+(\d+)/m.exec(text)?.[1]))
  if (Option.isSome(share)) return Number(share.value)

  return Number((yield* spawner.string(ChildProcess.make('ps', ['-o', 'rss=', '-p', String(pid)]))).trim())
})

const middle = (numbers: ReadonlyArray<number>) => numbers.toSorted((a, b) => a - b)[Math.floor(numbers.length / 2)] ?? 0
const megabytes = (kilobytes: number) => (kilobytes / 1024).toFixed(1)
const sessions = 10
const loudLines = 20_000

const measure = Effect.fn('helpers measure')(function* (helpers: ReadonlyArray<string>) {
  // Taken in turns, so a busy moment of the machine falls on every helper.
  const times = new Map(
    helpers.map((helper): readonly [string, { readonly ready: Array<number>; readonly line: Array<number> }] => [helper, { ready: [], line: [] }]),
  )
  for (let round = 0; round < 10; round += 1) {
    for (const helper of helpers) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const turn = yield* open(helper, { script: 'echo up' })
          const server = yield* turn.connect
          yield* server.hello()
          yield* server.sees('Welcome')
          const ready = yield* Clock.currentTimeMillis
          yield* turn.launch(server)
          yield* server.sees('"seq":1')
          times.get(helper)?.ready.push(ready - turn.started)
          times.get(helper)?.line.push((yield* Clock.currentTimeMillis) - ready)
          yield* server.send({ _tag: 'Done' })
        }),
      )
    }
  }
  for (const helper of helpers) {
    const memory = yield* Effect.scoped(
      Effect.gen(function* () {
        // A warm session whose CLI waits: then each prints 20 MB, which a server reads and acknowledges.
        const script = `read go; awk 'BEGIN { s = sprintf("%1000s", ""); gsub(/ /, "x", s); for (i = 0; i < ${loudLines}; i++) print s }'; cat`
        const all = yield* Effect.forEach(
          Array.from({ length: sessions }),
          () =>
            Effect.gen(function* () {
              const turn = yield* open(helper, { script, session: { idleMs: 600_000, backgroundPinMs: 600_000, unansweredMs: 600_000 } })
              const server = yield* turn.connect
              yield* server.hello()
              yield* server.sees('Welcome')
              yield* turn.launch(server, null, false)
              yield* server.sees('Launched')

              return { turn, server }
            }),
          { concurrency: 5 },
        )
        const total = Effect.forEach(all, each => memoryOf(each.turn.record.pid)).pipe(Effect.map(each => each.reduce((sum, one) => sum + one, 0)))
        yield* Effect.sleep('1 second')
        const quiet = yield* total
        yield* Effect.forEach(
          all,
          ({ server }) =>
            Effect.gen(function* () {
              yield* server.send({ _tag: 'Write', text: 'go\n' })
              yield* server.sees(`"seq":${loudLines},`)
              yield* server.send({ _tag: 'Ack', seq: loudLines })
            }),
          { concurrency: 5 },
        )
        yield* Effect.sleep('1 second')

        return { quiet, loud: yield* total }
      }),
    )
    const time = times.get(helper)
    yield* Console.log(
      `${nameOf(helper)}: ${sessions} sessions ${megabytes(memory.quiet)} MB quiet, ${megabytes(memory.loud)} MB after 20 MB of output each; ` +
        `ready to serve in ${middle(time?.ready ?? [])} ms, launch to first line ${middle(time?.line ?? [])} ms (middle of 10)`,
    )
  }
})

Effect.gen(function* () {
  const [mode = '', ...helpers] = yield* (yield* Stdio.Stdio).args
  if ((mode !== 'compare' && mode !== 'measure') || helpers.length === 0) {
    return yield* Console.log('Usage: node verification/bench/native-keeper/bench.ts <compare|measure> <node | path to a helper binary>…')
  }
  yield* mode === 'compare' ? compare(helpers) : measure(helpers)
}).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeStdio.layer)), NodeRuntime.runMain)
