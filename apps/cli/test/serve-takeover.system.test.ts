import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentEvents } from '@notrecode/agent-loop/contracts'
import { KeeperClient } from '@notrecode/agent-runtimes/keeper/client'
import { Host, OwnEntry } from '@notrecode/host'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Option, Path, Ref, Schedule, Schema, type Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { Lock, runNotre as notre, servedBundle } from '@notrecode/cli-testing/served'
import { startOwnedServe } from '@notrecode/serve-testing/owned-serve'
import { publishDist } from '../dist-swap.ts'
import { endWarmSessions, KeeperPids } from './warm-sessions.ts'

/**
 * VISION 7.20: restarting `notre serve` interrupts nothing (plans/03-harness.md "Zero-downtime `notre serve` restart").
 *
 * A real bundle serves a scratch home on an ephemeral port. A scripted turn runs a shell tool that blocks on a gate file,
 * so the turn is in flight when `notre serve --restart` hands the port to a new server. A page-like client follows the
 * thread's `agent.events` over the WebSocket the whole time: the old server's listener closes under it, it reconnects to
 * the same address and resumes from its cursor. The gate opens only after the takeover, so the turn finishes in the old,
 * draining server; its events reach the client through the new one. Every server is owned by the test's stdin pipe
 * (`NOTRECODE_TEST_OWNER_PIPE`), the successor included, so closing it leaves no process.
 *
 * Rollback: the same restart with a successor that is killed (SIGKILL, no finalizer) once the lock names it, during its
 * boot, or once the home's record names it, just after it bound. The old server takes the port back, the lock and the
 * record name it again, the turn finishes there with no event lost or repeated, and it starts new work again.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const Restarted = Schema.fromJsonString(Schema.Struct({ previousPid: Schema.Int, nextPid: Schema.Int, url: Schema.String, log: Schema.String }))
const Version = Schema.Struct({ version: Schema.String, commit: Schema.NullOr(Schema.String) })
const Created = Schema.Struct({ id: Schema.String })
const Started = Schema.Struct({ runId: Schema.String })
const Served = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, url: Schema.String }))

/** A scratch installation: its home, a project to serve from, the turn's gate files and the script that uses them. */
const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-takeover-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(project, { recursive: true })
  // A shell tool runs without asking, so the turn reaches the gate on its own. It never moves to the background: after
  // its 30 s the turn would end without the gate, and the old server with it, on a machine where the restart is slow.
  yield* fs.writeFileString(
    path.join(home, 'config.json'),
    JSON.stringify({
      approvals: { mode: 'full-access' },
      plugins: { builtin: { tools: { enabled: true, config: { shellDetachAfterMs: 0 } } } },
    }),
  )
  const started = path.join(root, 'started')
  const gate = path.join(root, 'gate')
  const script = path.join(root, 'turns.json')
  yield* fs.writeFileString(
    script,
    JSON.stringify([
      {
        match: 'across the restart',
        text: ['Waiting for the gate.'],
        toolCalls: [{ name: 'shell_run', params: { command: `touch ${started}; while [ ! -e ${gate} ]; do sleep 0.05; done; echo gate-open` } }],
      },
      { match: 'across the restart', text: ['Finished after the handoff.'] },
    ]),
  )
  // The crash a rollback test asks for: a preload every `notre serve` of this home loads, which kills only a successor
  // (`--successor`) once the file it watches names that successor's pid. It reads `crash` at start, so a later restart
  // with the file gone is an ordinary one.
  const crash = path.join(root, 'crash')
  const preload = path.join(root, 'crash-successor.cjs')
  const watched = { boot: path.join(home, 'servers', 'serve.lock'), bound: path.join(home, 'servers', 'served.json') }
  yield* fs.writeFileString(
    preload,
    [
      "const fs = require('fs')",
      `const mode = fs.existsSync(${JSON.stringify(crash)}) ? fs.readFileSync(${JSON.stringify(crash)}, 'utf8').trim() : ''`,
      `const watched = ${JSON.stringify(watched)}[mode]`,
      "if (process.argv.includes('--successor') && watched !== undefined) {",
      '  const timer = setInterval(() => {',
      '    try {',
      "      if (JSON.parse(fs.readFileSync(watched, 'utf8')).pid === process.pid) process.kill(process.pid, 'SIGKILL')",
      '    } catch {}',
      '  }, 5)',
      '  timer.unref()',
      '}',
      '',
    ].join('\n'),
  )

  return { root, home, project, started, gate, script, crash, preload }
})

/** One operation over HTTP with the owner token `notre serve` minted into the home. */
const invoke = (options: { readonly url: string; readonly token: string; readonly id: string; readonly input: Schema.Json }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.url}/invoke/${options.id}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(options.input),
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`${options.id} answered ${response.status}: ${body}`))
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(body)
  })

/** Waits on a fact another process makes true, reading it every 50 ms, for at most `within`. */
const eventually = <E, R>(fact: Effect.Effect<boolean, E, R>, within: `${number} seconds`, what: string) =>
  fact.pipe(
    Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: done => done }),
    Effect.timeoutOption(within),
    Effect.flatMap(Option.match({ onNone: () => Effect.die(new Error(`timed out waiting for ${what}`)), onSome: () => Effect.void })),
  )

type Delivery = { readonly cursor: number; readonly tag: string }

/**
 * Serves `bundle`, starts the gated turn, restarts the server while the turn waits, opens the gate, and checks what the
 * restart must keep: the turn finishes, the followed stream lost and repeated nothing, and both servers end with the pipe.
 */
const restartAcrossATurn = (options: {
  readonly bundle: string
  readonly beforeRestart?: Effect.Effect<void, unknown, NodeServices.NodeServices>
  /** The successor dies `boot`: once it renamed the lock, or `bound`: once it recorded the address it took. */
  readonly crash?: 'boot' | 'bound'
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const dirs = yield* scratchHome
    const env = {
      NOTRECODE_SCRIPTED_MODEL: dirs.script,
      NOTRECODE_SHARED_SERVER: 'off',
      NOTRECODE_SERVE_DRAIN_MS: '120000',
      // Long enough for a successor that dies just after it bound, short enough that a kept one is trusted soon.
      NOTRECODE_SERVE_PROBATION_MS: '5000',
      // The crash preload, for a rollback proof; empty options otherwise.
      NODE_OPTIONS: options.crash === undefined ? '' : `--require ${dirs.preload}`,
    }
    const served = yield* startOwnedServe({
      bundle: options.bundle,
      home: dirs.home,
      cwd: dirs.project,
      env,
    })
    const oldPid = served.pid
    const token = (yield* fs.readFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'))).trim()
    const call = (id: string, input: Schema.Json) => invoke({ url: served.url, token, id, input })

    const thread = yield* Effect.flatMap(call('threads.create', { title: 'restart under a turn' }), Schema.decodeUnknownEffect(Created))
    // The page's follower: one connection that reconnects on its own and resumes `agent.events` from its cursor.
    const client = yield* connect(served.url.replace(/^http/u, 'ws'), { token }).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal))
    const seen = yield* Ref.make<ReadonlyArray<Delivery>>([])
    const finished = yield* Deferred.make<void>()
    yield* client.stream(agentEvents, { threadId: thread.id }).pipe(
      Stream.runForEach(output =>
        output._tag === 'Lagged'
          ? Ref.update(seen, all => [...all, { cursor: -1, tag: 'Lagged' }])
          : Ref.update(seen, all => [...all, { cursor: output.cursor, tag: output.event._tag }]).pipe(
              Effect.andThen(output.event._tag === 'TurnFinished' ? Deferred.succeed(finished, undefined) : Effect.void),
            ),
      ),
      Effect.forkScoped,
    )

    yield* call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'Keep working across the restart.' }] })
    const run = yield* Effect.flatMap(call('agent.run', { threadId: thread.id }), Schema.decodeUnknownEffect(Started))
    yield* eventually(fs.exists(dirs.started), '60 seconds', 'the turn to reach its gate')

    if (options.beforeRestart !== undefined) yield* options.beforeRestart
    if (options.crash !== undefined) yield* fs.writeFileString(dirs.crash, options.crash)
    const restarted = yield* notre({ bundle: options.bundle, home: dirs.home, cwd: dirs.project, args: ['serve', '--restart', '--json'], env })
    const recordedPid = Effect.map(fs.readFileString(path.join(dirs.home, 'servers', 'served.json')), text => Schema.decodeUnknownSync(Served)(text).pid)
    const lockPid = Effect.map(fs.readFileString(path.join(dirs.home, 'servers', 'serve.lock')), text => Schema.decodeUnknownSync(Lock)(text).pid)
    const receipt =
      options.crash === undefined
        ? Schema.decodeUnknownSync(Restarted)(restarted.stdout.trim().split('\n').at(-1) ?? '')
        : { previousPid: oldPid, nextPid: -1, url: served.url, log: path.join(dirs.home, 'logs', 'serve.log') }
    if (options.crash === undefined) {
      assert.strictEqual(restarted.code, 0, `notre serve --restart: ${restarted.stderr}${restarted.stdout}`)
      assert.strictEqual(receipt.previousPid, oldPid, 'the server that answered is the one the test started')
      assert.strictEqual(receipt.url, served.url, 'the new server serves the same address')
      assert.strictEqual(yield* recordedPid, receipt.nextPid, 'the home records the new server')
    } else {
      // Rolled back: the old server holds the lock, the record and the address again, whichever crash it was.
      yield* eventually(
        Effect.all([lockPid, recordedPid]).pipe(
          Effect.map(([lock, record]) => lock === oldPid && record === oldPid),
          Effect.orElseSucceed(() => false),
        ),
        '30 seconds',
        `the old server to take the home back after a successor crash at ${options.crash}\n${restarted.stderr}`,
      )
      yield* eventually(
        Effect.tryPromise(() => fetch(`${served.url}/health`)).pipe(
          Effect.map(response => response.status === 200),
          Effect.orElseSucceed(() => false),
        ),
        '30 seconds',
        'the address to answer again',
      )
    }
    assert.isTrue(yield* host.isAlive(oldPid), 'the old server still drains the turn it drives')

    yield* fs.writeFileString(dirs.gate, '')
    const done = yield* Deferred.await(finished).pipe(Effect.timeoutOption('60 seconds'))
    if (Option.isNone(done)) {
      // What a failure needs to be read: who is alive, what the run says, what the follower got and what the successor printed.
      const run_ = yield* call('runs.get', { runId: run.runId }).pipe(Effect.orElseSucceed(() => 'runs.get failed'))
      const log = yield* fs.readFileString(receipt.log).pipe(Effect.orElseSucceed(() => '(no successor log)'))
      return yield* Effect.die(
        new Error(
          [
            'the turn did not finish after the handoff',
            `old alive: ${String(yield* host.isAlive(oldPid))}, new alive: ${String(yield* host.isAlive(receipt.nextPid))}`,
            `received: ${JSON.stringify(yield* Ref.get(seen))}`,
            `old server stderr:\n${(yield* served.stderr).slice(-4_000)}`,
            `run: ${JSON.stringify(run_).slice(0, 2_000)}`,
            `successor log:\n${log.slice(-4_000)}`,
          ].join('\n'),
        ),
      )
    }
    const state = yield* call('runs.get', { runId: run.runId })
    assert.include(JSON.stringify(state), '"completed"', 'the run ended completed, not interrupted')
    if (options.crash === undefined) {
      yield* eventually(
        Effect.map(host.isAlive(oldPid), alive => !alive),
        '30 seconds',
        'the old server to exit once its turn finished',
      )
      assert.isTrue(yield* host.isAlive(receipt.nextPid), 'the new server keeps serving after the old one left')
    } else {
      assert.isTrue(yield* host.isAlive(oldPid), 'the old server serves on after the rollback')
      // It starts work again: a handed-off server refuses `runs.start`, a rolled-back one takes it.
      yield* call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'After the rollback.' }] })
      yield* call('agent.run', { threadId: thread.id })
    }

    // No event lost or repeated: what the follower received across the reconnect is exactly what a fresh reader replays.
    const received = yield* Ref.get(seen)
    assert.notInclude(
      received.map(each => each.tag),
      'Lagged',
      'the follower never fell behind',
    )
    const cursors = received.map(each => each.cursor)
    assert.deepStrictEqual(
      cursors,
      [...new Set(cursors)].sort((a, b) => a - b),
      'cursors only grow: nothing was delivered twice',
    )
    const replay = yield* client.stream(agentEvents, { threadId: thread.id, after: 0 }).pipe(
      Stream.takeUntil(output => output._tag === 'Delivery' && output.event._tag === 'TurnFinished'),
      Stream.runCollect,
      Effect.timeoutOption('30 seconds'),
    )
    assert.isTrue(Option.isSome(replay), 'the new server replays the thread from the shared bus')
    const replayed = Option.getOrElse(replay, () => []).flatMap(output => (output._tag === 'Delivery' ? [output.cursor] : []))
    assert.deepStrictEqual(
      cursors.filter(cursor => cursor >= (replayed[0] ?? 0)),
      replayed.filter(cursor => cursor >= (cursors[0] ?? 0)),
      'the follower saw every event of the turn once',
    )

    // Nothing outlives its owner: closing the pipe ends a rolled-back server, and the successor a one-shot `notre serve
    // --restart` started (no pipe of its own) is this test's to stop.
    yield* served.closeOwnerPipe
    const last = options.crash === undefined ? receipt.nextPid : oldPid
    if (options.crash === undefined) yield* host.signal({ pid: last, signal: 'SIGTERM' }).pipe(Effect.ignore)
    yield* eventually(
      Effect.map(host.isAlive(last), alive => !alive),
      '30 seconds',
      'the serving server to stop',
    )
  })

/**
 * A Claude Code turn through a fake `claude` on PATH that stops after its first answer until a gate file exists
 * (`FAKE_CLI_GATE`, plugins/agent-runtimes/test/fixtures/fake-cli.mjs). The agent runtimes run it under a keeper, so a
 * restart hands the turn to the new server: the old one exits without waiting for the gate, the new one re-attaches to
 * the keeper, and the turn finishes there with every answer posted once.
 */
const restartAcrossACliTurn = (options: { readonly bundle: string; readonly kill?: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-keeper-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const bin = path.join(root, 'bin')
    const gate = path.join(root, 'gate')
    yield* Effect.forEach([home, project, bin], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true })
    const fake = yield* path.fromFileUrl(new URL('../../../plugins/agent-runtimes/test/fixtures/fake-cli.mjs', import.meta.url))
    const shim = path.join(bin, 'claude')
    yield* fs.writeFileString(shim, `#!/bin/sh\nFAKE_CLI_GATE='${gate}'\nexport FAKE_CLI_GATE\nexec '${host.execPath}' '${fake}' "$@"\n`)
    yield* fs.chmod(shim, 0o755)
    yield* fs.writeFileString(
      path.join(home, 'config.json'),
      JSON.stringify({
        approvals: { mode: 'full-access' },
        // The turn's warm session stops once idle (10 min by default): short here, so the case sees its CLI and keeper go.
        plugins: { builtin: { 'agent-runtimes': { enabled: true, config: { mcpGateway: false, claudeIdleMs: 1_000 } } } },
      }),
    )
    const env = {
      NOTRECODE_SHARED_SERVER: 'off',
      NOTRECODE_SERVE_DRAIN_MS: '120000',
      NOTRECODE_SERVE_PROBATION_MS: '5000',
      PATH: `${bin}:${globalThis.process?.env.PATH ?? ''}`,
    }
    const served = yield* startOwnedServe({ bundle: options.bundle, home, cwd: project, env })
    const oldPid = served.pid
    const token = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()
    const call = (id: string, input: Schema.Json) => invoke({ url: served.url, token, id, input })

    const thread = yield* Effect.flatMap(call('threads.create', { title: 'a CLI turn across the restart' }), Schema.decodeUnknownEffect(Created))
    const seen = yield* Ref.make<ReadonlyArray<Delivery>>([])
    const finished = yield* Deferred.make<void>()
    if (!options.kill) {
      const client = yield* connect(served.url.replace(/^http/u, 'ws'), { token }).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal))
      yield* client.stream(agentEvents, { threadId: thread.id }).pipe(
        Stream.runForEach(output =>
          output._tag === 'Lagged'
            ? Ref.update(seen, all => [...all, { cursor: -1, tag: 'Lagged' }])
            : Ref.update(seen, all => [...all, { cursor: output.cursor, tag: output.event._tag }]).pipe(
                Effect.andThen(output.event._tag === 'TurnFinished' ? Deferred.succeed(finished, undefined) : Effect.void),
              ),
        ),
        Effect.forkScoped,
      )
    }
    yield* call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: options.kill ? 'edit-me' : 'Keep the CLI working across the restart.' }] })
    const run = yield* Effect.flatMap(call('agent.run', { threadId: thread.id, agent: 'claude-code' }), Schema.decodeUnknownEffect(Started))
    yield* eventually(fs.exists(`${gate}.started`), '60 seconds', 'the CLI to stop at its gate')
    const cliPid = Number((yield* fs.readFileString(`${gate}.started`)).trim())

    const keepers = path.join(home, 'agent-runtimes', 'keepers')
    let read = call
    let close: Effect.Effect<void>
    let keeperPid: number | undefined
    if (options.kill) {
      const records = (yield* fs.readDirectory(keepers)).filter(name => name.startsWith('session-') && name.endsWith('.json') && !name.endsWith('.wake.json'))
      assert.lengthOf(records, 1)
      const keeper = Schema.decodeUnknownSync(KeeperPids)(yield* fs.readFileString(path.join(keepers, records[0] ?? '')))
      assert.strictEqual(keeper.childPid, cliPid)
      keeperPid = keeper.pid
      const edits = path.join(project, 'README.md')
      const once = 'appended on the worker\n'
      assert.strictEqual(yield* fs.readFileString(edits), once)
      yield* eventually(
        Effect.map(call('messages.list', { thread: thread.id, limit: 500 }), page => JSON.stringify(page).includes('prompt:')),
        '30 seconds',
        'the first answer to be stored',
      )
      yield* host.signal({ pid: oldPid, signal: 'SIGKILL' })
      yield* eventually(
        Effect.map(host.isAlive(oldPid), alive => !alive),
        '30 seconds',
        'the killed server to exit',
      )
      assert.isTrue(yield* host.isAlive(cliPid))
      const next = yield* startOwnedServe({ bundle: options.bundle, home, cwd: project, env })
      const nextToken = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()
      read = (id, input) => invoke({ url: next.url, token: nextToken, id, input })
      close = Effect.gen(function* () {
        yield* next.closeOwnerPipe
        yield* eventually(
          Effect.map(host.isAlive(next.pid), alive => !alive),
          '30 seconds',
          'the replacement server to exit',
        )
      })
      yield* fs.writeFileString(gate, '')
      yield* eventually(
        Effect.map(read('runs.get', { runId: run.runId }), state => stateOf(state) === 'completed'),
        '120 seconds',
        'the original run to complete after SIGKILL',
      )
      assert.strictEqual(yield* fs.readFileString(edits), once, 'recovery never repeats the workspace edit')
    } else {
      const restarted = yield* notre({ bundle: options.bundle, home, cwd: project, args: ['serve', '--restart', '--json'], env })
      assert.strictEqual(restarted.code, 0, `notre serve --restart: ${restarted.stderr}${restarted.stdout}`)
      const receipt = Schema.decodeUnknownSync(Restarted)(restarted.stdout.trim().split('\n').at(-1) ?? '')
      // The point of the keeper: the old server leaves while the CLI turn is still mid-way, instead of draining it (once its
      // successor lived through the 5 s probation this test sets).
      yield* eventually(
        Effect.map(host.isAlive(oldPid), alive => !alive),
        '30 seconds',
        'the old server to exit while its CLI turn still waits at the gate',
      )
      assert.isTrue(yield* host.isAlive(cliPid), 'the CLI kept running: its keeper owns it, not the server that left')
      assert.isFalse(yield* fs.exists(gate), 'the gate is still closed: the old server did not wait for the turn')

      yield* fs.writeFileString(gate, '')
      const done = yield* Deferred.await(finished).pipe(Effect.timeoutOption('60 seconds'))
      if (Option.isNone(done)) {
        const run_ = yield* call('runs.get', { runId: run.runId }).pipe(Effect.orElseSucceed(() => 'runs.get failed'))
        const log = yield* fs.readFileString(receipt.log).pipe(Effect.orElseSucceed(() => '(no successor log)'))
        return yield* Effect.die(
          new Error(
            [
              'the CLI turn did not finish on the new server',
              `recover now: ${JSON.stringify(yield* call('runs.recover', {}).pipe(Effect.orElseSucceed(() => 'runs.recover failed'))).slice(0, 2_000)}`,
              `keepers: ${JSON.stringify(yield* fs.readDirectory(path.join(home, 'agent-runtimes', 'keepers')).pipe(Effect.orElseSucceed(() => [])))}`,
              `received: ${JSON.stringify(yield* Ref.get(seen))}`,
              `old server stderr:\n${(yield* served.stderr).slice(-4_000)}`,
              `run: ${JSON.stringify(run_).slice(0, 2_000)}`,
              `successor log:\n${log.slice(-6_000)}`,
            ].join('\n'),
          ),
        )
      }
      const state = yield* call('runs.get', { runId: run.runId })
      assert.include(JSON.stringify(state), '"completed"', 'the run ended completed on the new server')

      const cursors = (yield* Ref.get(seen)).map(each => each.cursor)
      assert.notInclude(cursors, -1, 'the follower never fell behind')
      assert.deepStrictEqual(
        cursors,
        [...new Set(cursors)].sort((a, b) => a - b),
        'cursors only grow: nothing was delivered twice',
      )

      close = Effect.gen(function* () {
        yield* served.closeOwnerPipe
        // The successor a one-shot `notre serve --restart` started holds no owner pipe: it is this test's to stop.
        yield* host.signal({ pid: receipt.nextPid, signal: 'SIGTERM' }).pipe(Effect.ignore)
        yield* eventually(
          Effect.map(host.isAlive(receipt.nextPid), alive => !alive),
          '30 seconds',
          'the new server to stop',
        )
      })
    }
    // Every answer of the turn is in the thread once: the lines the old server posted were replayed, not posted again.
    const page = JSON.stringify(yield* read('messages.list', { thread: thread.id, limit: 500 }))
    const count = (text: string) => page.split(text).length - 1
    assert.strictEqual(count('prompt:'), 1, 'the answer the old server posted before the restart is in the thread once')
    assert.strictEqual(count('"text":"done"'), 1, 'the answer the new server posted after re-attaching is in the thread once')
    // Nothing outlives its owner: the idle session's CLI stops, its keeper goes with it, and the new server goes with the pipe.
    yield* eventually(
      Effect.map(host.isAlive(cliPid), alive => !alive),
      '30 seconds',
      'the CLI to end with its turn',
    )
    const left = fs.readDirectory(keepers).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    yield* eventually(
      Effect.map(left, names => !names.some(name => name.endsWith('.json'))),
      '30 seconds',
      'the keeper to exit and remove its record',
    )
    // Beside the record a keeper leaves its end log (kept a week), and its spool when the CLI printed past the last line a
    // server read: here only the CLI's own note that it finished the message, printed after the result that ended the turn.
    const files = (yield* left).filter(name => !name.endsWith('.end.jsonl'))
    const unread = yield* Effect.forEach(files, name =>
      Effect.map(KeeperClient.readSpoolFile(path.join(keepers, name)), spool =>
        Option.match(spool, { onNone: () => [], onSome: ({ acked, lines }) => lines.flatMap(line => (line.seq > acked ? [line.text] : [])) }),
      ),
    )
    assert.isTrue(
      files.every(name => name.endsWith('.spool.jsonl')),
      `only a spool may stay: ${files.join(', ')}`,
    )
    assert.deepStrictEqual(
      unread.flat().filter(line => !(line.includes('"command_lifecycle"') && line.includes('"completed"'))),
      [],
      'no server missed a line of the turn',
    )
    if (keeperPid !== undefined)
      yield* eventually(
        Effect.map(host.isAlive(keeperPid), alive => !alive),
        '30 seconds',
        'the session keeper to exit',
      )
    yield* close
  })

/**
 * An asking Claude Code turn (`--permission-prompt-tool stdio`) parked on a Write approval stays with the old server
 * through a restart; the approval given to the new one is recorded in the journal the old one drives the run from, so the
 * turn runs once, the approval is applied once, and the CLI child is never killed (verification/bench/hmr/README.md R8).
 * Its session stays warm under a keeper after the turn, like any other.
 */
const restartAcrossAnAskingCliTurn = (options: { readonly bundle: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-asking-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const bin = path.join(root, 'bin')
    const cliPidFile = path.join(root, 'cli.pid')
    yield* endWarmSessions(home)
    yield* Effect.forEach([home, project, bin], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true })
    const fake = yield* path.fromFileUrl(new URL('../../../plugins/agent-runtimes/test/fixtures/fake-cli.mjs', import.meta.url))
    const shim = path.join(bin, 'claude')
    yield* fs.writeFileString(shim, `#!/bin/sh\necho $$ > '${cliPidFile}'\nexec '${host.execPath}' '${fake}' "$@"\n`)
    yield* fs.chmod(shim, 0o755)
    yield* fs.writeFileString(
      path.join(home, 'config.json'),
      JSON.stringify({ approvals: { mode: 'ask' }, plugins: { builtin: { 'agent-runtimes': { enabled: true, config: { mcpGateway: false } } } } }),
    )
    const env = {
      NOTRECODE_SHARED_SERVER: 'off',
      NOTRECODE_SERVE_DRAIN_MS: '120000',
      NOTRECODE_SERVE_PROBATION_MS: '5000',
      PATH: `${bin}:${globalThis.process?.env.PATH ?? ''}`,
    }
    const served = yield* startOwnedServe({ bundle: options.bundle, home, cwd: project, env })
    const token = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()
    const call = (id: string, input: Schema.Json) => invoke({ url: served.url, token, id, input })
    const state = (runId: string) => Effect.map(call('runs.get', { runId }), run => JSON.stringify(run))

    const thread = yield* Effect.flatMap(call('threads.create', { title: 'an asking CLI turn across the restart' }), Schema.decodeUnknownEffect(Created))
    yield* call('approvals.setMode', { level: 'thread', id: thread.id, mode: 'ask' })
    yield* call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'write hello across the restart' }] })
    const run = yield* Effect.flatMap(call('agent.run', { threadId: thread.id, agent: 'claude-code' }), Schema.decodeUnknownEffect(Started))
    const parked = yield* state(run.runId).pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('"waitingApproval"') }),
      Effect.timeoutOption('60 seconds'),
    )
    if (Option.isNone(parked))
      return yield* Effect.die(
        new Error(
          `the CLI turn never parked on its Write approval: ${JSON.stringify(yield* call('approvals.getMode', { thread: thread.id }))} ${JSON.stringify(yield* call('messages.list', { thread: thread.id, limit: 50 })).slice(0, 3_000)}`,
        ),
      )
    const cliPid = Number((yield* fs.readFileString(cliPidFile)).trim())

    const restarted = yield* notre({ bundle: options.bundle, home, cwd: project, args: ['serve', '--restart', '--json'], env })
    assert.strictEqual(restarted.code, 0, `notre serve --restart: ${restarted.stderr}${restarted.stdout}`)
    const receipt = Schema.decodeUnknownSync(Restarted)(restarted.stdout.trim().split('\n').at(-1) ?? '')
    const recorded = Effect.map(fs.readFileString(path.join(home, 'servers', 'served.json')), text => Schema.decodeUnknownSync(Served)(text).pid)
    yield* eventually(
      Effect.map(recorded, pid => pid === receipt.nextPid).pipe(Effect.orElseSucceed(() => false)),
      '60 seconds',
      'the new server to serve the address',
    )
    assert.isTrue(yield* host.isAlive(cliPid), 'the asking CLI survived the takeover')

    // The person answers on the server that serves now.
    yield* call('runs.approve', { runId: run.runId })
    yield* eventually(
      Effect.map(state(run.runId), text => text.includes('"completed"')),
      '60 seconds',
      'the turn to complete after the approval',
    )
    const page = JSON.stringify(yield* call('messages.list', { thread: thread.id, limit: 500 }))
    assert.strictEqual(page.split('permission:allow').length - 1, 1, 'the approval was applied once')
    assert.strictEqual(page.split('"tool":"Write"').length - 1, 1, 'the turn ran once: its Write call is in the thread once')

    yield* served.closeOwnerPipe
    // The successor a one-shot `notre serve --restart` started holds no owner pipe: it is this test's to stop.
    yield* host.signal({ pid: receipt.nextPid, signal: 'SIGTERM' }).pipe(Effect.ignore)
    yield* eventually(
      Effect.map(host.isAlive(receipt.nextPid), alive => !alive),
      '30 seconds',
      'the new server to stop',
    )
  })

/**
 * The files a warm Claude session case drives: the scratch home and workspace, the fake warm CLI (`fake-claude-warm.mjs`)
 * under a `claude` shim, its spawn/pid/input logs and the gate that holds its result. The CLI is held at `gate` until the
 * test opens it, so the turn is in flight through a whole take-over; `inputs.log` names each message it read.
 */
const warmScratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-warm-takeover-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const bin = path.join(root, 'bin')
  const gate = path.join(root, 'gate')
  const inputs = path.join(root, 'inputs.log')
  const spawns = path.join(root, 'spawns.log')
  const cliPid = path.join(root, 'cli.pid')
  yield* endWarmSessions(home)
  yield* Effect.forEach([home, project, bin], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true })
  const fake = yield* path.fromFileUrl(new URL('../../../plugins/agent-runtimes/test/fixtures/fake-claude-warm.mjs', import.meta.url))
  const shim = path.join(bin, 'claude')
  yield* fs.writeFileString(
    shim,
    `#!/bin/sh\necho $$ > '${cliPid}'\nFAKE_CLI_SPAWNS='${spawns}' FAKE_WARM_GATE='${gate}' FAKE_WARM_INPUTS='${inputs}' exec '${host.execPath}' '${fake}' "$@"\n`,
  )
  yield* fs.chmod(shim, 0o755)
  yield* fs.writeFileString(
    path.join(home, 'config.json'),
    JSON.stringify({
      approvals: { mode: 'full-access' },
      plugins: { builtin: { 'agent-runtimes': { enabled: true, config: { claudeSessions: true, mcpGateway: false } } } },
    }),
  )

  const env = {
    NOTRECODE_SHARED_SERVER: 'off',
    NOTRECODE_SERVE_DRAIN_MS: '120000',
    NOTRECODE_SERVE_PROBATION_MS: '5000',
    PATH: `${bin}:${globalThis.process?.env.PATH ?? ''}`,
  }
  return { root, home, project, env, gate, inputs, spawns, cliPid }
})

const RunState = Schema.Struct({ state: Schema.String })

/** One run's lifecycle state, as `runs.get` answers it: a case polls it. */
const stateOf = (answer: Schema.Json): string =>
  Option.match(Schema.decodeUnknownOption(RunState)(answer), { onNone: () => 'unknown', onSome: view => view.state })

/** The lines of a log file that does not exist yet are none: a case polls it. */
const linesOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))

    return text.split('\n').filter(Boolean)
  })

/**
 * A live steer into a warm turn, then a take-over that leaves the old server gone while the turn still runs (past the old
 * 30 s recovery cap): the successor must adopt the turn from its keeper, and the steer's answer must be posted once too.
 * Incident 2026-12-12-stuck-warm: the redriven drive was cut at the cap, its run stayed `running` forever, the keeper
 * stopped the CLI and the steer's answer was posted by no run.
 */
const restartAcrossAWarmTurn = (options: { readonly bundle: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const dirs = yield* warmScratch
    const served = yield* startOwnedServe({ bundle: options.bundle, home: dirs.home, cwd: dirs.project, env: dirs.env })
    const oldPid = served.pid
    const token = (yield* fs.readFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'))).trim()
    const call = (id: string, input: Schema.Json) => invoke({ url: served.url, token, id, input })
    const runState = (runId: string) => Effect.map(call('runs.get', { runId }), stateOf)

    const thread = yield* Effect.flatMap(call('threads.create', { title: 'a steered warm turn across the restart' }), Schema.decodeUnknownEffect(Created))
    yield* call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
    const run = yield* Effect.flatMap(call('agent.run', { threadId: thread.id, agent: 'claude-code' }), Schema.decodeUnknownEffect(Started))
    yield* eventually(
      Effect.map(linesOf(dirs.inputs), lines => lines.length >= 1),
      '60 seconds',
      'the warm CLI to read the turn',
    )
    const steered = yield* call('agent.steer', { runId: run.runId, text: 'STEER also mention this', mode: 'next-step' })
    assert.include(JSON.stringify(steered), '"next-step"', 'the steer joined the running turn')
    yield* eventually(
      Effect.map(linesOf(dirs.inputs), lines => lines.length >= 2),
      '30 seconds',
      'the warm CLI to read the steer',
    )
    const cliPid = Number((yield* fs.readFileString(dirs.cliPid)).trim())
    const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
    const keeperRecords = Effect.map(fs.readDirectory(keepers).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])), names =>
      names.filter(name => name.startsWith('session-') && name.endsWith('.json') && !name.endsWith('.wake.json')),
    )

    const restarted = yield* notre({ bundle: options.bundle, home: dirs.home, cwd: dirs.project, args: ['serve', '--restart', '--json'], env: dirs.env })
    assert.strictEqual(restarted.code, 0, `notre serve --restart: ${restarted.stderr}${restarted.stdout}`)
    const receipt = Schema.decodeUnknownSync(Restarted)(restarted.stdout.trim().split('\n').at(-1) ?? '')
    // The old server lets go and exits while the turn still runs; the keeper and its CLI stay.
    yield* eventually(
      Effect.map(host.isAlive(oldPid), alive => !alive),
      '60 seconds',
      'the old server to leave during the turn',
    )
    assert.isTrue(yield* host.isAlive(cliPid), 'the warm CLI kept running under its keeper')
    assert.lengthOf(yield* keeperRecords, 1, 'the session keeper survived the take-over')
    // Past the old takeover's 30 s recovery cap: a drive that the recovery timer owned died here, leaving the run `running`.
    // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the wait is the product's own 30 s recovery cap, and nothing signals that it elapsed: what this case proves is that the adopted turn is still running once it has.
    yield* Effect.sleep('35 seconds')
    assert.strictEqual(yield* runState(run.runId), 'running', 'the adopted turn waits for its CLI, it does not settle or fail')

    yield* fs.writeFileString(dirs.gate, '')
    yield* eventually(
      Effect.map(runState(run.runId), state => state === 'completed' || state === 'failed'),
      '60 seconds',
      'the adopted turn to settle',
    )
    const settled = yield* call('runs.get', { runId: run.runId })
    assert.include(JSON.stringify(settled), '"completed"', `the adopted turn completed: ${JSON.stringify(settled).slice(0, 2_000)}`)
    // Both messages of the turn were answered once: the prompt's answer and the steer's own, which no run read before.
    const page = JSON.stringify(yield* call('messages.list', { thread: thread.id, limit: 500 }))
    assert.strictEqual(page.split('echo: first').length - 1, 1, "the turn's own answer is in the thread once")
    assert.strictEqual(page.split('echo: STEER also mention this').length - 1, 1, "the steer's answer is in the thread once")

    yield* served.closeOwnerPipe
    // The successor a one-shot `notre serve --restart` started holds no owner pipe: it is this test's to stop.
    yield* host.signal({ pid: receipt.nextPid, signal: 'SIGTERM' }).pipe(Effect.ignore)
    yield* eventually(
      Effect.map(host.isAlive(receipt.nextPid), alive => !alive),
      '30 seconds',
      'the new server to stop',
    )
  })

/**
 * Ctrl-C (SIGINT) on `notre serve` with a warm session running (owner, 2026-12-11): the server ends, the keeper and its
 * CLI keep working, and the next server adopts the run and posts the answer it produced meanwhile.
 */
const interruptAcrossAWarmTurn = (options: { readonly bundle: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const dirs = yield* warmScratch
    const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
    const keeperRecords = Effect.map(fs.readDirectory(keepers).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])), names =>
      names.filter(name => name.startsWith('session-') && name.endsWith('.json') && !name.endsWith('.wake.json')),
    )
    const served = yield* startOwnedServe({ bundle: options.bundle, home: dirs.home, cwd: dirs.project, env: dirs.env })
    const token = (yield* fs.readFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'))).trim()
    const thread = yield* Effect.flatMap(
      invoke({ url: served.url, token, id: 'threads.create', input: { title: 'a warm turn across a stop' } }),
      Schema.decodeUnknownEffect(Created),
    )
    yield* invoke({ url: served.url, token, id: 'messages.send', input: { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] } })
    const run = yield* Effect.flatMap(
      invoke({ url: served.url, token, id: 'agent.run', input: { threadId: thread.id, agent: 'claude-code' } }),
      Schema.decodeUnknownEffect(Started),
    )
    yield* eventually(
      Effect.map(linesOf(dirs.inputs), lines => lines.length >= 1),
      '60 seconds',
      'the warm CLI to read the turn',
    )
    const cliPid = Number((yield* fs.readFileString(dirs.cliPid)).trim())
    yield* eventually(
      Effect.map(keeperRecords, names => names.length === 1),
      '30 seconds',
      'the session keeper to record itself',
    )

    // Ctrl-C on the server: it ends, and the warm session stays under its keeper.
    yield* host.signal({ pid: served.pid, signal: 'SIGINT' })
    yield* eventually(
      Effect.map(host.isAlive(served.pid), alive => !alive),
      '30 seconds',
      'the server to stop',
    )
    assert.isTrue(yield* host.isAlive(cliPid), 'the warm CLI kept working under its keeper')
    assert.lengthOf(yield* keeperRecords, 1, 'the session keeper outlived the server')

    // The next server adopts the run the stopped one left, and posts what the CLI produced meanwhile.
    const next = yield* startOwnedServe({ bundle: options.bundle, home: dirs.home, cwd: dirs.project, env: dirs.env })
    const nextToken = (yield* fs.readFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'))).trim()
    const state = Effect.map(invoke({ url: next.url, token: nextToken, id: 'runs.get', input: { runId: run.runId } }), stateOf)
    yield* fs.writeFileString(dirs.gate, '')
    yield* eventually(
      Effect.map(state, each => each === 'completed' || each === 'failed'),
      '90 seconds',
      'the next server to adopt and finish the turn',
    )
    assert.strictEqual(yield* state, 'completed', 'the adopted warm turn completed')
    const page = JSON.stringify(yield* invoke({ url: next.url, token: nextToken, id: 'messages.list', input: { thread: thread.id, limit: 500 } }))
    assert.strictEqual(page.split('echo: first').length - 1, 1, 'the answer was posted once')

    yield* next.closeOwnerPipe
  })

/**
 * What `notre-update` publishes when the next commit changed the keeper's spec: the built bundle under new chunk names and
 * a new build id, in which the keeper reads `unansweredForMs` where the running server writes `unansweredMs`.
 */
const publishChangedBuild = (options: { readonly built: string; readonly dist: string; readonly build: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const stage = `${options.dist}.next`
    const chunks = path.join(stage, 'chunks')
    yield* fs.copy(options.built, stage)
    const builtId = (yield* fs.readFileString(path.join(chunks, '.current'))).trim()
    yield* fs.remove(path.join(chunks, '.builds'), { recursive: true })
    const names = (yield* fs.readDirectory(chunks)).filter(name => name.endsWith('.mjs'))
    const known = new Set(names)
    const renamed = (name: string) => `${name.slice(0, -'.mjs'.length)}-${options.build}.mjs`
    const changed = (text: string) =>
      text
        .replaceAll(/[\w.-]+\.mjs/g, name => (known.has(name) ? renamed(name) : name))
        .replaceAll('unansweredMs', 'unansweredForMs')
        .replaceAll(builtId, options.build)
    let respecced = 0
    for (const name of names) {
      const text = yield* fs.readFileString(path.join(chunks, name))
      if (text.includes('unansweredMs')) respecced += 1
      yield* fs.writeFileString(path.join(chunks, renamed(name)), changed(text))
      yield* fs.remove(path.join(chunks, name))
    }
    assert.isAbove(respecced, 0, "the bundle names the keeper spec's field, so this build really changes it")
    for (const name of ['notre.mjs', OwnEntry.fileName(builtId)]) {
      const text = changed(yield* fs.readFileString(path.join(stage, name)))
      yield* fs.remove(path.join(stage, name))
      yield* fs.writeFileString(path.join(stage, name.replace(builtId, options.build)), text)
    }
    yield* publishDist({ stage, dist: options.dist, build: options.build })
  })

/**
 * A server whose build was replaced on disk (2026-12-23): its next warm turn started a keeper from the new `notre.mjs`,
 * which could not read the old server's spec, exited at once, and the turn failed two minutes later.
 */
const warmTurnAfterUpdates = (options: { readonly built: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dirs = yield* warmScratch
    const dist = path.join(dirs.root, 'dist')
    yield* fs.copy(options.built, dist)
    const served = yield* startOwnedServe({ bundle: path.join(dist, 'notre.mjs'), home: dirs.home, cwd: dirs.project, env: dirs.env })
    const token = (yield* fs.readFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'))).trim()
    const call = (id: string, input: Schema.Json) => invoke({ url: served.url, token, id, input })
    yield* eventually(fs.exists(path.join(`${dist}.live`, String(served.pid))), '60 seconds', 'the server to lease its build')
    yield* publishChangedBuild({ built: options.built, dist, build: 'updated1' })
    yield* publishChangedBuild({ built: options.built, dist, build: 'updated2' })

    const thread = yield* Effect.flatMap(call('threads.create', { title: 'a warm turn after two updates' }), Schema.decodeUnknownEffect(Created))
    yield* call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
    yield* fs.writeFileString(dirs.gate, '')
    const run = yield* Effect.flatMap(call('agent.run', { threadId: thread.id, agent: 'claude-code' }), Schema.decodeUnknownEffect(Started))
    yield* eventually(
      Effect.map(call('runs.get', { runId: run.runId }), answer => ['completed', 'failed'].includes(stateOf(answer))),
      '60 seconds',
      'the turn to settle',
    )
    const settled = yield* call('runs.get', { runId: run.runId })
    assert.strictEqual(stateOf(settled), 'completed', `the turn runs under a keeper of the server’s own build: ${JSON.stringify(settled)}`)
    const page = JSON.stringify(yield* call('messages.list', { thread: thread.id, limit: 500 }))
    assert.strictEqual(page.split('echo: first').length - 1, 1, 'the answer is in the thread once')
    yield* served.closeOwnerPipe
  })

/**
 * A plugin file of the scratch home that stops the first launch of a CLI turn for good, once the turn's dispatch is in the
 * run record and before its launch is: the launch reads that record back in between. It writes `held` then; a server that
 * finds the file there launches as usual.
 */
const holdBeforeLaunch = (held: string) => `import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem } from 'effect'

export default definePlugin({
  id: 'hold-before-launch',
  version: '1.0.0',
  operations: [],
  setup: Effect.map(FileSystem.FileSystem, fs => [
    contribute({ id: 'runs.record' }).finalize({
      name: 'hold-before-launch',
      map: output =>
        Effect.gen(function* () {
          const names = output.entries.map(entry => entry.name)
          if (!names.includes('external-intent') || names.includes('external-launch')) return output
          if (yield* Effect.orDie(fs.exists(${JSON.stringify(held)}))) return output
          yield* Effect.orDie(fs.writeFileString(${JSON.stringify(held)}, ''))
          return yield* Effect.never
        }),
    }),
  ]),
})
`

/**
 * The server is killed (SIGKILL) after it wrote down that the turn starts and before it told the turn's keeper to start the
 * CLI: the next server starts the CLI once, the answer is stored once, and the keeper nobody launched goes away.
 */
const killBeforeTheCliStarts = (options: { readonly bundle: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unlaunched-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const bin = path.join(root, 'bin')
    const held = path.join(root, 'held')
    const starts = path.join(root, 'starts.log')
    const keepers = path.join(home, 'agent-runtimes', 'keepers')
    yield* endWarmSessions(keepers)
    yield* Effect.forEach([path.join(home, 'plugins'), project, bin], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true })
    yield* fs.writeFileString(path.join(home, 'plugins', 'hold-before-launch.plugin.ts'), holdBeforeLaunch(held))
    const fake = yield* path.fromFileUrl(new URL('../../../plugins/agent-runtimes/test/fixtures/fake-cli.mjs', import.meta.url))
    const shim = path.join(bin, 'claude')
    // Only a turn is counted: the server also asks the CLI for its version.
    yield* fs.writeFileString(shim, `#!/bin/sh\ncase " $* " in *" --output-format "*) echo $$ >> '${starts}' ;; esac\nexec '${host.execPath}' '${fake}' "$@"\n`)
    yield* fs.chmod(shim, 0o755)
    yield* fs.writeFileString(
      path.join(home, 'config.json'),
      JSON.stringify({
        approvals: { mode: 'full-access' },
        plugins: { builtin: { 'agent-runtimes': { enabled: true, config: { mcpGateway: false, claudeIdleMs: 1_000 } } } },
      }),
    )
    const env = { NOTRECODE_SHARED_SERVER: 'off', PATH: `${bin}:${globalThis.process?.env.PATH ?? ''}` }
    const serve = Effect.gen(function* () {
      const served = yield* startOwnedServe({ bundle: options.bundle, home, cwd: project, env })
      const token = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()

      return { ...served, call: (id: string, input: Schema.Json) => invoke({ url: served.url, token, id, input }) }
    })
    const gone = (pid: number, what: string) =>
      eventually(
        Effect.map(host.isAlive(pid), alive => !alive),
        '60 seconds',
        what,
      )

    const first = yield* serve
    const thread = yield* Effect.flatMap(first.call('threads.create', { title: 'killed before its CLI starts' }), Schema.decodeUnknownEffect(Created))
    yield* first.call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'edit-me' }] })
    const run = yield* Effect.flatMap(first.call('agent.run', { threadId: thread.id, agent: 'claude-code' }), Schema.decodeUnknownEffect(Started))
    yield* eventually(fs.exists(held), '60 seconds', 'the turn to be written down and held before its launch')
    const records = (yield* fs.readDirectory(keepers)).filter(name => name.startsWith('session-') && name.endsWith('.json') && !name.endsWith('.wake.json'))
    assert.lengthOf(records, 1, 'the keeper of the turn waits for its launch')
    const keeper = yield* Effect.flatMap(fs.readFileString(path.join(keepers, records[0] ?? '')), Schema.decodeUnknownEffect(KeeperPids))
    assert.isNull(keeper.childPid, 'the keeper started no CLI')
    yield* host.signal({ pid: first.pid, signal: 'SIGKILL' })
    yield* gone(first.pid, 'the killed server to exit')
    assert.deepStrictEqual(yield* linesOf(starts), [], 'no CLI ran before the kill')

    const next = yield* serve
    const settled = yield* next
      .call('runs.get', { runId: run.runId })
      .pipe(
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: answer => ['completed', 'failed', 'cancelled'].includes(stateOf(answer)) }),
        Effect.timeoutOption('120 seconds'),
      )
    if (Option.isNone(settled))
      return yield* Effect.die(
        new Error(
          `the turn never settled: ${JSON.stringify(yield* next.call('runs.get', { runId: run.runId })).slice(0, 2_000)}\n${(yield* next.stderr).slice(-4_000)}`,
        ),
      )
    assert.strictEqual(stateOf(settled.value), 'completed', JSON.stringify(settled.value).slice(0, 2_000))
    const cliPids = yield* linesOf(starts)
    assert.lengthOf(cliPids, 1, 'the CLI started once')
    assert.strictEqual(yield* fs.readFileString(path.join(project, 'README.md')), 'appended on the worker\n', 'the edit was made once')
    const page = JSON.stringify(yield* next.call('messages.list', { thread: thread.id, limit: 500 }))
    assert.strictEqual(page.split('prompt:').length - 1, 1, 'the first answer is in the thread once')
    assert.strictEqual(page.split('"text":"done"').length - 1, 1, 'the last answer is in the thread once')

    yield* gone(Number(cliPids[0]), 'the CLI to end with its idle session')
    yield* gone(keeper.pid, 'the keeper of the killed server to exit')
    yield* eventually(
      Effect.map(fs.readDirectory(keepers), names => !names.some(name => name.endsWith('.json'))),
      '30 seconds',
      'the keepers to remove their records',
    )
    assert.deepStrictEqual(
      (yield* fs.readDirectory(keepers)).filter(name => !name.endsWith('.end.jsonl') && !name.endsWith('.spool.jsonl')),
      [],
      'only an end log or a spool may stay',
    )
    yield* next.closeOwnerPipe
    yield* gone(next.pid, 'the replacement server to exit')
  })

describe('notre serve --restart', () => {
  live(
    'a plain `notre serve` from a checkout at another commit takes over with the calling entry and reports the source versions',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const dirs = yield* scratchHome
        const entry = new URL('../src/main.ts', import.meta.url).href
        const old = path.join(dirs.root, 'old.mjs')
        const next = path.join(dirs.root, 'next.mjs')
        const nextCommand = path.join(dirs.root, 'notre-next')
        yield* fs.symlink(next, nextCommand)
        const oldCommit = 'a'.repeat(40)
        const nextCommit = 'b'.repeat(40)
        for (const fixture of [
          { file: old, commit: oldCommit },
          { file: next, commit: nextCommit },
        ])
          yield* fs.writeFileString(fixture.file, `globalThis.NOTRE_SOURCE_COMMIT = '${fixture.commit}'; await import(${JSON.stringify(entry)});\n`)
        const running = yield* startOwnedServe({ bundle: old, home: dirs.home, cwd: dirs.project, env: { NOTRECODE_SHARED_SERVER: 'off' } })
        const token = (yield* fs.readFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'))).trim()
        const readVersion = invoke({ url: running.url, token, id: 'installation.version', input: {} }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Version)))
        const before = yield* readVersion
        assert.strictEqual(before.commit, oldCommit)
        const record = path.join(dirs.home, 'servers', 'served.json')
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const current = yield* fs.readFileString(record).pipe(Effect.map(Schema.decodeUnknownOption(Served)), Effect.orElseSucceed(Option.none))
            if (Option.isNone(current) || current.value.pid === running.pid) return
            const pid = current.value.pid
            yield* host.signal({ pid, signal: 'SIGTERM' }).pipe(Effect.ignore)
            yield* eventually(host.isAlive(pid).pipe(Effect.map(alive => !alive)), '30 seconds', 'the caller’s successor to stop')
          }),
        )
        const restarted = yield* notre({ bundle: nextCommand, home: dirs.home, cwd: dirs.project, args: ['serve'] })
        assert.strictEqual(restarted.code, 0, `notre serve: ${restarted.stderr}${restarted.stdout}`)
        assert.strictEqual((yield* readVersion).commit, nextCommit)
        assert.include(restarted.stdout, `${before.version} (source ${oldCommit.slice(0, 12)}) → ${before.version} (source ${nextCommit.slice(0, 12)})`)
      }),
    120_000,
  )
  live(
    'hands the port to a new server: the turn in flight finishes, the followed stream resumes once, and no process is left',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        yield* restartAcrossATurn({ bundle: path.join(yield* servedBundle, 'notre.mjs') })
      }),
    // A bundle build on a cold run, two server boots and a turn: the served proofs' seven-minute budget.
    420_000,
  )

  live(
    "after notre-update's swap the restart starts the published build, and the old server keeps serving until it hands over",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const built = yield* servedBundle
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-takeover-dist-' })
        const dist = path.join(root, 'dist')
        yield* fs.copy(built, dist)
        // What `notre-update` does under a running server: build beside it into dist.next, then swap by rename.
        const swap = Effect.gen(function* () {
          yield* fs.copy(built, `${dist}.next`)
          yield* publishDist({ stage: `${dist}.next`, dist, build: 'takeover-next' })
        })
        yield* restartAcrossATurn({ bundle: path.join(dist, 'notre.mjs'), beforeRestart: swap })
      }),
    420_000,
  )

  live(
    'recovers a gated Claude Code turn after SIGKILL without repeating its edit or answers',
    () =>
      Effect.flatMap(servedBundle, built => Effect.flatMap(Path.Path, path => restartAcrossACliTurn({ bundle: path.join(built, 'notre.mjs'), kill: true }))),
    // Cold bundle build, two server boots and crash recovery.
    420_000,
  )

  live(
    'starts a Claude Code turn once when the server got SIGKILL after writing its start down and before launching its CLI',
    () => Effect.flatMap(servedBundle, built => Effect.flatMap(Path.Path, path => killBeforeTheCliStarts({ bundle: path.join(built, 'notre.mjs') }))),
    // Cold bundle build, two server boots and crash recovery.
    420_000,
  )

  live(
    'hands a Claude Code turn to the new server through its keeper: the old server exits at once, the turn finishes once',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        yield* restartAcrossACliTurn({ bundle: path.join(yield* servedBundle, 'notre.mjs') })
      }),
    // A bundle build on a cold run, two server boots and a CLI turn: the served proofs' seven-minute budget.
    420_000,
  )

  live(
    'adopts a steered warm Claude turn after the old server left: the turn completes and both answers are posted once',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        yield* restartAcrossAWarmTurn({ bundle: path.join(yield* servedBundle, 'notre.mjs') })
      }),
    // A bundle build on a cold run, two server boots, a 35 s wait past the old recovery cap and a warm turn.
    420_000,
  )

  live(
    'Ctrl-C on `notre serve` leaves a warm session working, and the next server adopts it',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        yield* interruptAcrossAWarmTurn({ bundle: path.join(yield* servedBundle, 'notre.mjs') })
      }),
    // A bundle build on a cold run, two server boots and a warm turn.
    420_000,
  )

  live(
    'a server whose build two updates replaced on disk still starts a warm Claude turn, with a keeper of its own build',
    () => Effect.flatMap(servedBundle, built => warmTurnAfterUpdates({ built })),
    // A bundle build on a cold run, one server boot, its 10 s lease and a warm turn.
    420_000,
  )

  live(
    'keeps an asking Claude Code turn parked on an approval: approved on the new server, it runs once and its CLI is never killed',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        yield* restartAcrossAnAskingCliTurn({ bundle: path.join(yield* servedBundle, 'notre.mjs') })
      }),
    // A bundle build on a cold run, two server boots and a CLI turn: the served proofs' seven-minute budget.
    420_000,
  )

  for (const crash of ['boot', 'bound'] as const)
    live(
      `rolls back when the next server dies at ${crash}: the old one takes the port back, finishes the turn and serves on`,
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          yield* restartAcrossATurn({ bundle: path.join(yield* servedBundle, 'notre.mjs'), crash })
        }),
      420_000,
    )
})
