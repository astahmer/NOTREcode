import { assert, describe, it } from '@effect/vitest'
import { agentEvents, agentRun, agentSteer } from '@notrecode/agent-loop/contracts'
import { agentQueueAdd } from '@notrecode/agent-loop/queue'
import { builtCli, cliBundle, sharedByRun } from '@notrecode/cli-testing/served'
import { Host } from '@notrecode/host'
import { runsApprove, runsDriving, runsGet, runsList } from '@notrecode/runs/contracts'
import { startOwnedServe } from '@notrecode/serve-testing/owned-serve'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { usageRequests } from '@notrecode/usage/contracts'
import { Deferred, Effect, FileSystem, type Layer, Path, Ref, type Schema, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { sharedServerSlots } from '../src/shared-server/attach.ts'
import { serverSession } from '../src/shared-server/server-plugin.ts'
import { daemonKnobs, dial, eventually, platform, readServer, ws } from './shared-server.ts'
import { endWarmSessions } from './warm-sessions.ts'

/**
 * An older shared server hands its runs to the newer `notre serve` of the same home (plans/03-harness.md "Progressive
 * takeover"), with two real processes from two builds of the CLI. A terminal stays attached to the older one the whole
 * time. Each server plays its own script, so an answer names the server that drove the step it came from.
 */

type Needs = Layer.Success<typeof platform> | Scope.Scope

/** Each case boots two servers and a project runtime, on a host that runs other files beside it. */
const live = (name: string, test: () => Effect.Effect<void, unknown, Needs>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(platform), Effect.orDie), 240_000)

const day = 86_400_000

/** The run's CLI bundle again as a build made a day earlier: the same files, with an older build id in each that names it. */
const olderCli = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bundle = yield* cliBundle

  return yield* sharedByRun({
    name: 'build-older',
    make: directory =>
      Effect.gen(function* () {
        const dist = path.join(directory, 'dist')
        yield* fs.copy(bundle, dist)
        const id = (yield* fs.readFileString(path.join(dist, 'chunks', '.current'))).trim()
        const [builtAt = '', hash = ''] = id.split('-')
        const older = `${(Number.parseInt(builtAt, 36) - day).toString(36)}-${hash}`
        const files = (yield* fs.readDirectory(dist, { recursive: true })).filter(
          name => name.endsWith('.mjs') || name.endsWith('.json') || name.endsWith('.current') || name.endsWith(id),
        )
        yield* Effect.forEach(
          files,
          name =>
            Effect.gen(function* () {
              const file = path.join(dist, name)
              if ((yield* fs.stat(file)).type !== 'File') return
              const text = yield* fs.readFileString(file)
              if (text.includes(id)) yield* fs.writeFileString(file, text.replaceAll(id, older))
              if (path.basename(name).includes(id)) yield* fs.rename(file, path.join(path.dirname(file), path.basename(name).replaceAll(id, older)))
            }),
          { concurrency: 16, discard: true },
        )

        return path.join(dist, 'notre.mjs')
      }),
  })
})

/** Short leases, so a server that died is known to be gone in seconds. */
const runsPlugin = { enabled: true, config: { leaseMillis: 3_000, heartbeatMillis: 500, pollIntervalMillis: 100 } }

const said = 'Keep working across the hand-over.'

/** One older server with a terminal attached to it, on a scratch home of its own. */
const oldServer = Effect.fn('handover test old server')(function* (options: { readonly agentRuntimes?: Schema.Json; readonly approvals?: 'ask' } = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-handover-' }))
  const at = (name: string) => path.join(root, name)
  const [home, project, bin] = [at('home'), at('project'), at('bin')]
  yield* endWarmSessions(home)
  yield* Effect.forEach([home, project, bin], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true })
  yield* fs.writeFileString(
    path.join(home, 'config.json'),
    JSON.stringify({
      approvals: { mode: options.approvals ?? 'full-access' },
      plugins: {
        builtin: {
          runs: runsPlugin,
          // A step holds its turn until its gate opens, however slow the machine: it never moves to the background.
          tools: { enabled: true, config: { shellDetachAfterMs: 0 } },
          ...(options.agentRuntimes === undefined ? {} : { 'agent-runtimes': options.agentRuntimes }),
        },
      },
    }),
  )
  /** A tool step that counts its own runs in `<name>.ran`, says it started and waits for `<name>.open`. */
  const step = (name: string) => ({
    match: 'across the hand-over',
    toolCalls: [
      { name: 'shell_run', params: { command: `echo ran >> ${at(`${name}.ran`)}; while [ ! -e ${at(`${name}.open`)} ]; do sleep 0.05; done; echo ${name}` } },
    ],
  })
  const answer = (text: string) => ({ match: 'across the hand-over', text: [text] })
  const script = (name: string, turns: ReadonlyArray<unknown>) =>
    Effect.as(fs.writeFileString(at(`${name}.json`), JSON.stringify(turns)), { NOTRECODE_SCRIPTED_MODEL: at(`${name}.json`) })
  const PATH = `${bin}:${globalThis.process.env['PATH'] ?? ''}`
  const child = yield* spawner.spawn(
    ChildProcess.make(host.execPath, [yield* olderCli, 'server', 'run'], {
      cwd: project,
      env: {
        ...daemonKnobs,
        HOME: home,
        NOTRECODE_HOME: home,
        PATH,
        ...(yield* script('old', [step('first'), answer('answered by the old server'), answer('answered again by the old server')])),
      },
      extendEnv: true,
      killSignal: 'SIGKILL',
    }),
  )
  const log = yield* Ref.make('')
  yield* Stream.merge(child.stderr, child.stdout).pipe(
    Stream.decodeText,
    Stream.runForEach(text => Ref.update(log, all => all + text)),
    Effect.ignore,
    Effect.forkScoped,
  )
  const slot = yield* eventually(readServer(home), 'the old server never published its address', '60 seconds')
  const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
  const terminal = yield* dial(ws(slot.file, project), token)
  const attached = yield* Deferred.make<void>()
  yield* terminal.stream(serverSession, { cwd: project, project, env: { PATH }, client: { pid: 1, build: 'test' } }).pipe(
    Stream.tap(event => (event._tag === 'Attached' ? Deferred.succeed(attached, undefined) : Effect.void)),
    Stream.runDrain,
    Effect.ignore,
    Effect.forkScoped,
  )
  yield* Deferred.await(attached)
  const thread = (yield* terminal.invoke(threadsCreate, { title: 'a turn across the hand-over' })).id
  /** What the terminal is shown: the events of its thread, as the older server delivers them. */
  const shown = yield* Ref.make<ReadonlyArray<string>>([])
  yield* terminal.stream(agentEvents, { threadId: thread }).pipe(
    Stream.runForEach(output => Ref.update(shown, all => [...all, output._tag === 'Delivery' ? output.event._tag : output._tag])),
    Effect.ignore,
    Effect.forkScoped,
  )

  const say = (text: string, agent?: string) =>
    Effect.gen(function* () {
      yield* terminal.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] })

      return (yield* terminal.invoke(agentRun, { threadId: thread, wait: false, ...(agent === undefined ? {} : { agent }) })).runId
    })
  const logged = (text: string) =>
    eventually(
      Effect.map(Ref.get(log), all => (all.includes(text) ? true : undefined)),
      `the old server never logged "${text}"`,
      '60 seconds',
    ).pipe(Effect.catchCause(() => Effect.flatMap(Ref.get(log), all => Effect.die(new Error(`the old server never logged "${text}":\n${all.slice(-4_000)}`)))))

  return {
    at,
    home,
    project,
    bin,
    PATH,
    child,
    slot,
    token,
    terminal,
    thread,
    shown,
    step,
    answer,
    script,
    say,
    logged,
    log: Ref.get(log),
    open: (name: string) => fs.writeFileString(at(`${name}.open`), ''),
    started: (name: string) =>
      eventually(
        Effect.map(fs.exists(at(`${name}.ran`)), there => (there ? true : undefined)),
        `the ${name} step never started`,
        '60 seconds',
      ),
    ran: (name: string) => Effect.map(fs.readFileString(at(`${name}.ran`)), text => text.trim().split('\n').length),
  }
})

type OldServer = Effect.Success<ReturnType<typeof oldServer>>

const handing = 'shared server: handing its runs to the newer server'

const newServer = (old: OldServer, options: { readonly bundle: string; readonly turns: ReadonlyArray<unknown> }) =>
  Effect.flatMap(old.script('new', options.turns), scripted =>
    startOwnedServe({ bundle: options.bundle, home: old.home, cwd: old.project, env: { ...scripted, NOTRECODE_SHARED_SERVER: 'off', PATH: old.PATH } }),
  )

/** A run once it settled, read on a server that still answers; what both servers printed when it never did. */
const settled = (options: { readonly read: OldServer['terminal']; readonly runId: string; readonly logs: Effect.Effect<string> }) =>
  eventually(
    options.read.invoke(runsGet, { runId: options.runId }).pipe(
      Effect.map(run => (['completed', 'failed', 'cancelled'].includes(run.state) ? run.state : undefined)),
      Effect.orElseSucceed(() => undefined),
    ),
    'not settled',
    '90 seconds',
  ).pipe(Effect.catchCause(() => Effect.flatMap(options.logs, logs => Effect.die(new Error(`the run never ended:\n${logs}`)))))

const bothLogs = (old: OldServer, served: { readonly stderr: Effect.Effect<string> }) =>
  Effect.map(Effect.all([old.log, served.stderr]), ([older, newer]) => `old server:\n${older.slice(-4_000)}\nnew server:\n${newer.slice(-4_000)}`)

const textOf = (read: OldServer['terminal'], thread: string) =>
  Effect.map(read.invoke(messagesList, { thread, limit: 200 }), page => JSON.stringify(page.messages))

const times = (all: string, text: string) => all.split(text).length - 1

const runsOf = (read: OldServer['terminal'], thread: string) => Effect.map(read.invoke(runsList, { threadId: thread }), runs => runs.length)

const turnsShown = (old: OldServer, count: number) =>
  eventually(
    Effect.map(Ref.get(old.shown), all => (all.filter(tag => tag === 'TurnFinished').length >= count ? true : undefined)),
    `the terminal at the old server was not shown the end of turn ${count}`,
    '30 seconds',
  )

/** The model calls made for a thread, on both servers: a drive that was cut or done twice shows as one more. */
const modelCalls = (read: OldServer['terminal'], thread: string) => Effect.map(read.invoke(usageRequests, { thread }), log => log.total)

/** A door on the new server, for what the old one can no longer answer. */
const newDoor = (old: OldServer, url: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const token = (yield* fs.readFileString(path.join(old.home, 'secrets', 'SERVER_OWNER'))).trim()

    return yield* dial(url.replace(/^http/u, 'ws'), token)
  })

/** Claude Code turns without warm sessions or the MCP gateway: the fake CLI speaks to neither. */
const cliTurns = { enabled: true, config: { mcpGateway: false, claudeIdleMs: 1_000 } }

/** The fake CLI as `claude` on the servers' PATH, stopping mid-turn at `gate` when one is given. */
const fakeClaude = Effect.fn('handover test fake claude')(function* (options: { readonly old: OldServer; readonly gate?: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const fake = yield* path.fromFileUrl(new URL('../../../plugins/agent-runtimes/test/fixtures/fake-cli.mjs', import.meta.url))
  const shim = path.join(options.old.bin, 'claude')
  const gated = options.gate === undefined ? '' : `FAKE_CLI_GATE='${options.gate}'\nexport FAKE_CLI_GATE\n`
  yield* fs.writeFileString(shim, `#!/bin/sh\n${gated}exec '${host.execPath}' '${fake}' "$@"\n`)
  yield* fs.chmod(shim, 0o755)
})

const drivenBy = (read: OldServer['terminal'], runId: string) =>
  eventually(
    Effect.map(read.invoke(runsDriving, {}), driven => (driven.runIds.includes(runId) ? true : undefined)),
    'the new server never took the turn',
    '30 seconds',
  )

describe('an older shared server and a newer notre serve on one home', () => {
  live('a turn in the middle of a step moves to the newer server, and the terminal at the older one is still answered', () =>
    Effect.gen(function* () {
      const old = yield* oldServer()
      const runId = yield* old.say(said)
      yield* old.started('first')
      const served = yield* newServer(old, {
        bundle: yield* builtCli,
        turns: [old.step('first'), old.answer('answered by the new server'), old.answer('answered again by the new server')],
      })
      yield* old.logged(handing)
      yield* old.open('first')
      const logs = bothLogs(old, served)
      assert.strictEqual(yield* settled({ read: old.terminal, runId, logs }), 'completed')
      yield* turnsShown(old, 1)

      // A person types on at the old terminal: the message is answered by the server that drives now, and shown here.
      const second = yield* old.say('And one more thing.')
      assert.notStrictEqual(second, runId)
      assert.strictEqual(yield* settled({ read: old.terminal, runId: second, logs }), 'completed')
      yield* turnsShown(old, 2)

      const text = yield* textOf(old.terminal, old.thread)
      assert.strictEqual(times(text, 'answered by the new server'), 1, 'the turn went on in the new server, once')
      assert.strictEqual(times(text, 'answered again by the new server'), 1, 'the second message was answered by the new server, once')
      assert.notInclude(text, 'by the old server', 'the old server drove nothing after the hand-over')
      assert.strictEqual(yield* old.ran('first'), 1, 'the step in flight ran once')
      assert.strictEqual(yield* runsOf(old.terminal, old.thread), 2, 'two messages, two turns')
    }),
  )

  live('a second message during the turn, once steered and once queued at the older terminal, is read and answered once', () =>
    Effect.gen(function* () {
      const old = yield* oldServer()
      const runId = yield* old.say(said)
      yield* old.started('first')
      const served = yield* newServer(old, {
        bundle: yield* builtCli,
        turns: [old.step('first'), old.step('second'), old.answer('answered by the new server'), old.answer('answered again by the new server')],
      })
      yield* old.logged(handing)
      yield* old.open('first')
      yield* old.started('second')
      const steered = yield* old.terminal.invoke(agentSteer, { runId, text: 'Steered while the new server drives.' })
      assert.strictEqual(steered.delivered, 'next-step')
      assert.strictEqual(steered.runId, runId)
      yield* old.terminal.invoke(agentQueueAdd, { threadId: old.thread, text: 'Queued while the new server drives.' })
      yield* old.open('second')
      const logs = bothLogs(old, served)
      assert.strictEqual(yield* settled({ read: old.terminal, runId, logs }), 'completed')
      yield* turnsShown(old, 2)

      const text = yield* textOf(old.terminal, old.thread)
      const order = [
        'Steered while the new server drives.',
        'answered by the new server',
        'Queued while the new server drives.',
        'answered again by the new server',
      ]
      for (const part of order) assert.strictEqual(times(text, part), 1, `${part}\n${yield* logs}`)
      const page = yield* old.terminal.invoke(messagesList, { thread: old.thread, limit: 200 })
      const seqOf = (part: string) => page.messages.find(message => JSON.stringify(message.parts).includes(part))?.seq ?? -1
      const seqs = order.map(seqOf)
      assert.deepStrictEqual(
        seqs,
        [...seqs].sort((left, right) => left - right),
        'the steered message is read by the turn that ran, the queued one by the turn after it',
      )
      assert.notInclude(text, 'by the old server')
      assert.strictEqual(yield* runsOf(old.terminal, old.thread), 2, 'the turn, and one for the queued message')
    }),
  )

  live('the older server dies in the middle of handing over: the newer one drives the turn once its lease lapsed', () =>
    Effect.gen(function* () {
      const old = yield* oldServer()
      const runId = yield* old.say(said)
      yield* old.started('first')
      const served = yield* newServer(old, { bundle: yield* builtCli, turns: [old.step('first'), old.answer('answered by the new server')] })
      yield* old.logged(handing)
      yield* old.child.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* old.open('first')
      const read = yield* newDoor(old, served.url)
      assert.strictEqual(yield* settled({ read, runId, logs: bothLogs(old, served) }), 'completed')
      assert.strictEqual(times(yield* textOf(read, old.thread), 'answered by the new server'), 1, 'one answer')
      assert.strictEqual(yield* runsOf(read, old.thread), 1, 'the turn was not started a second time')
    }),
  )

  live('the newer server dies after it took a turn: the older one drives it again', () =>
    Effect.gen(function* () {
      const old = yield* oldServer()
      const host = yield* Host
      const runId = yield* old.say(said)
      yield* old.started('first')
      const served = yield* newServer(old, {
        bundle: yield* builtCli,
        turns: [old.step('first'), old.step('second'), old.answer('answered by the new server')],
      })
      yield* old.logged(handing)
      yield* old.open('first')
      yield* old.started('second')
      yield* host.signal({ pid: served.pid, signal: 'SIGKILL' })
      yield* old.open('second')
      yield* old.logged('shared server: the newer server is gone; this one drives its runs again')
      assert.strictEqual(yield* settled({ read: old.terminal, runId, logs: bothLogs(old, served) }), 'completed')
      yield* turnsShown(old, 1)
      const text = yield* textOf(old.terminal, old.thread)
      // Which line of its script the old server is at depends on whether its models were built again meanwhile.
      const answers = times(text, 'answered by the old server') + times(text, 'answered again by the old server')
      assert.strictEqual(answers, 1, `the old server finished the turn, once\n${text}`)
      assert.notInclude(text, 'answered by the new server')
      assert.strictEqual(yield* modelCalls(old.terminal, old.thread), 3, 'one model call for each step, none made twice')
      assert.strictEqual(yield* old.ran('first'), 1, 'the step that had ended before was not run again')
      assert.strictEqual(yield* runsOf(old.terminal, old.thread), 1, 'the turn was not started a second time')
    }),
  )

  live('the newer server dies before the step ended: the older one drives the turn on', () =>
    Effect.gen(function* () {
      const old = yield* oldServer()
      const host = yield* Host
      const runId = yield* old.say(said)
      yield* old.started('first')
      const served = yield* newServer(old, { bundle: yield* builtCli, turns: [old.step('first'), old.answer('answered by the new server')] })
      yield* old.logged(handing)
      yield* host.signal({ pid: served.pid, signal: 'SIGKILL' })
      yield* old.logged('shared server: the newer server is gone; this one drives its runs again')
      yield* old.open('first')
      assert.strictEqual(yield* settled({ read: old.terminal, runId, logs: bothLogs(old, served) }), 'completed')
      assert.strictEqual(times(yield* textOf(old.terminal, old.thread), 'answered by the old server'), 1, 'one answer')
      assert.strictEqual(yield* old.ran('first'), 1, 'the step in flight ran once')
      assert.strictEqual(yield* runsOf(old.terminal, old.thread), 1, 'the turn was not started a second time')
    }),
  )

  live('a server of the same build takes nothing, and is refused when it asks', () =>
    Effect.gen(function* () {
      const old = yield* oldServer()
      const runId = yield* old.say(said)
      yield* old.started('first')
      const served = yield* newServer(old, { bundle: yield* olderCli, turns: [old.step('first'), old.answer('answered by the new server')] })
      const asked = yield* sharedServerSlots.daemonCall({
        target: { url: old.slot.file.url, token: old.token },
        operation: 'server.handover',
        input: { after: 0, taker: { pid: 0, plugins: [], repins: [] } },
      })
      assert.strictEqual(asked.status, 409, JSON.stringify(asked.body))
      yield* old.open('first')
      assert.strictEqual(yield* settled({ read: old.terminal, runId, logs: bothLogs(old, served) }), 'completed')
      const text = yield* textOf(old.terminal, old.thread)
      assert.strictEqual(times(text, 'answered by the old server'), 1)
      assert.notInclude(text, 'by the new server')
      assert.notInclude(yield* old.log, handing)
    }),
  )

  live('a CLI turn moves at once: its CLI runs on under its keeper and each answer is posted once', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const old = yield* oldServer({ agentRuntimes: cliTurns })
      const gate = old.at('cli')
      yield* fakeClaude({ old, gate })
      const runId = yield* old.say(said, 'claude-code')
      yield* eventually(
        Effect.map(fs.exists(`${gate}.started`), there => (there ? true : undefined)),
        'the CLI never reached its gate',
        '60 seconds',
      )
      const cliPid = Number((yield* fs.readFileString(`${gate}.started`)).trim())
      const served = yield* newServer(old, { bundle: yield* builtCli, turns: [] })
      yield* old.logged(handing)
      const read = yield* newDoor(old, served.url)
      yield* drivenBy(read, runId)
      assert.isTrue(yield* host.isAlive(cliPid), 'the CLI ran on')
      yield* fs.writeFileString(gate, '')
      assert.strictEqual(yield* settled({ read: old.terminal, runId, logs: bothLogs(old, served) }), 'completed')
      yield* turnsShown(old, 1)
      const text = yield* textOf(old.terminal, old.thread)
      assert.strictEqual(times(text, 'prompt:'), 1, 'the answer posted before the hand-over is there once')
      assert.strictEqual(times(text, '"text":"done"'), 1, 'the answer posted after it is there once')
      assert.strictEqual(yield* runsOf(old.terminal, old.thread), 1)
    }),
  )

  // The same build on both sides: nothing is handed over, so the wait is found by its lapsed lease alone.
  live('the older server is killed while a CLI waits for an approval: the one left asks again, and the answer reaches the CLI', () =>
    Effect.gen(function* () {
      const old = yield* oldServer({ agentRuntimes: cliTurns, approvals: 'ask' })
      yield* fakeClaude({ old })
      // The fake CLI asks before it writes on this prompt only.
      const runId = yield* old.say(`write hello. ${said}`, 'claude-code')
      yield* eventually(
        Effect.map(old.terminal.invoke(runsGet, { runId }), run => (run.state === 'waitingApproval' ? true : undefined)),
        'the CLI never asked',
        '60 seconds',
      )
      const served = yield* newServer(old, { bundle: yield* olderCli, turns: [] })
      const read = yield* newDoor(old, served.url)
      yield* old.child.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* drivenBy(read, runId)
      // Taken over, the run is asked again by its new drive; until then there is no question to answer.
      yield* eventually(
        read.invoke(runsApprove, { runId }).pipe(
          Effect.as(true),
          Effect.catchTag('RunStateConflict', () => Effect.succeed(undefined)),
        ),
        'the CLI was not asked again',
        '60 seconds',
      )
      assert.strictEqual(yield* settled({ read, runId, logs: bothLogs(old, served) }), 'completed')
      assert.strictEqual(times(yield* textOf(read, old.thread), 'permission:allow'), 1, 'the CLI got the answer, once')
      assert.strictEqual(yield* runsOf(read, old.thread), 1, 'the turn was not started a second time')
    }),
  )
})
