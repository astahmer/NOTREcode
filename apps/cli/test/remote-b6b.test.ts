import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { Config, Deferred, Effect, FileSystem, Fiber, Option, Path, Schema, Stream } from 'effect'
import { ServerCalls } from '../src/remote.ts'
import { type CliResult, runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch, type Scratch, withScript } from '@notrecode/cli-testing/scratch'
import { firstId, notre, remoteParity } from './parity.ts'
import { writeRecording } from '@notrecode/cli-testing/scrub'

/**
 * Batch B6b: the five streaming commands (`threads tail`, `runs watch`, `drafts watch`, `ops watch`, `processes logs`).
 * Each baseline under `artifacts/render-parity/` was recorded from the hand-written command (`NOTRECODE_RENDER_BASELINE=1`)
 * before it learned `--remote`; the command must still print it.
 *
 * A stream never ends on its own, so a case is bounded: it reads a fixed number of stdout lines, then interrupts the
 * command the way Ctrl-C does and keeps what it wrote on stderr (`threads tail` prints the resume command there). A
 * stream that does end (a process that exits, a draft that is removed) runs to completion like any other command.
 */

const scrub = (text: string, dirs: Scratch, url: string | undefined) =>
  text
    .replaceAll(url ?? '\u0000', '<url>')
    .replaceAll(dirs.root, '<root>')
    // Effect log records (`[05:33:53.704] INFO (#126): …`) are boot diagnostics on stderr, not what the command prints.
    .replace(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\][^\n]*\n/gmu, '')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')
    .replace(/\b1\d{12}\b/gu, '<ms>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    // A follow header names the run and its thread by the 8 characters a list prints, so a reader can copy either.
    .replace(/(?<=^run )[0-9a-f]{8}/gmu, '<id>')
    .replace(/(?<= · thread )[0-9a-f]{8}/gu, '<id>')
    .replace(/\bpid \d+/gu, 'pid <n>')
    .replace(/"pid":\d+/gu, '"pid":<n>')

const shownArgs = (args: ReadonlyArray<string>) => args.map(arg => (/\s/u.test(arg) ? `'${arg}'` : arg)).join(' ')

/** One command's transcript: a bounded stream (`lines` set) is read that far and interrupted, anything else runs to its end. */
const transcriptOf = (options: {
  readonly dirs: Scratch
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
  readonly lines: number | undefined
  readonly url: string | undefined
}) =>
  Effect.gen(function* () {
    const args = options.url === undefined ? options.args : [...options.args, '--remote-url', options.url]
    const head = `$ notre ${shownArgs(options.args)}`
    if (options.lines === undefined) {
      const result: CliResult = yield* runCliIn({ home: options.dirs.home, project: options.dirs.project, args, env: options.env })
      return scrub(
        [head, result.output, result.failure === undefined ? '' : `[exit ${result.exitCode}] ${result.failure.message}\n`].join('\n'),
        options.dirs,
        options.url,
      )
    }
    const stream = yield* startCli({ home: options.dirs.home, project: options.dirs.project, args, env: options.env })
    const read: Array<string> = []
    for (let index = 0; index < options.lines; index += 1) read.push(yield* stream.nextLine)
    const stopped = yield* stream.stop

    return scrub([head, ...read, '[interrupted]', stopped.stderr].join('\n'), options.dirs, options.url)
  }).pipe(Effect.scoped)

/** Records (`NOTRECODE_RENDER_BASELINE=1`, or a comma-separated list of names) or compares one transcript with its baseline. */
const recorder = (dirs: Scratch, env: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const capture = Option.getOrElse(
      yield* Config.option(Config.String('NOTRECODE_RENDER_BASELINE')).pipe(Effect.orElseSucceed(() => Option.none<string>())),
      () => '',
    )
    const directory = path.resolve(import.meta.dirname, '..', 'artifacts', 'render-parity')
    yield* fs.makeDirectory(directory, { recursive: true })

    const mismatches: Array<string> = []
    const check = (name: string, args: ReadonlyArray<string>, options: { readonly lines?: number; readonly url?: string } = {}) =>
      Effect.gen(function* () {
        const text = yield* transcriptOf({ dirs, args, env, lines: options.lines, url: options.url })
        const file = path.join(directory, `${name}.txt`)
        if (capture === '1' || capture.split(',').includes(name)) return yield* writeRecording({ file, text })
        const baseline = yield* fs.readFileString(file)
        if (baseline !== text) mismatches.push(`${name}\n--- baseline\n${baseline}\n--- now\n${text}`)
      })
    return { check, mismatches }
  })

/** A short-lived process whose whole log is two lines: `processes logs -f` ends when it exits. */
const printTwoLines = "printf 'one\\ntwo\\n'"

/** The state every case reads: a thread with two messages, a finished scripted run, a draft and an exited process. */
const seed = (dirs: Scratch, env: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const thread = (yield* notre(dirs, ['threads', 'new', 'tailed thread'], env)).stdout.split('\n')[0] ?? '<none>'
    for (const text of ['first message', 'second message']) assert.isTrue((yield* notre(dirs, ['threads', 'send', thread, text], env)).success)
    const scripted = yield* withScript(dirs, [{ text: ['Done.'] }])
    const chat = yield* notre(dirs, ['chat', 'new', 'watched', '--yes', '--json'], { ...env, ...scripted })
    assert.isTrue(chat.success, chat.output)
    const runId = /"runId":\s*"([^"]+)"/u.exec(chat.stdout)?.[1] ?? '<none>'
    // Shared drafts are off by default (their setup migrates tables): a case would wait for a line that never comes.
    assert.isTrue((yield* notre(dirs, ['plugins', 'enable', 'drafts'], env)).success)
    const draft = firstId((yield* notre(dirs, ['ops', 'run', 'drafts.create', '{"title":"Plan","text":"hello draft"}'], env)).stdout)
    assert.notStrictEqual(draft, '<none>', 'drafts.create answered a draft')
    yield* Effect.addFinalizer(() => Effect.ignore(notre(dirs, ['ops', 'run', 'processes.shutdown', '{"confirm":true}'], env)))
    assert.isTrue((yield* notre(dirs, ['processes', 'start', 'parity', printTwoLines], env)).success)

    return { thread, runId, draft }
  })

/** Every case, run against the baseline (`url` undefined) or locally and over `--remote-url`. */
const cases = (state: { readonly thread: string; readonly runId: string; readonly draft: string }) =>
  [
    { name: 'b6b-threads-tail', args: ['threads', 'tail', state.thread, '--poll-ms', '20'], lines: 2 },
    { name: 'b6b-threads-tail-cursor', args: ['threads', 'tail', state.thread, '--cursor', '1', '--poll-ms', '20'], lines: 1 },
    { name: 'b6b-threads-tail-json', args: ['threads', 'tail', state.thread, '--poll-ms', '20', '--json'], lines: 2 },
    { name: 'b6b-threads-tail-missing', args: ['threads', 'tail', 'no-such-thread'] },
    { name: 'b6b-runs-watch', args: ['runs', 'watch', state.runId], lines: 1 },
    { name: 'b6b-runs-watch-missing', args: ['runs', 'watch', 'no-such-run'] },
    { name: 'b6b-drafts-watch', args: ['drafts', 'watch', state.draft], lines: 1 },
    { name: 'b6b-drafts-watch-missing', args: ['drafts', 'watch', 'no-such-draft'] },
    // `-f` first: it ends when the process exits, so the plain read after it sees the whole log.
    { name: 'b6b-processes-logs-follow', args: ['processes', 'logs', 'parity', '-f'] },
    { name: 'b6b-processes-logs', args: ['processes', 'logs', 'parity'] },
    { name: 'b6b-processes-logs-missing', args: ['processes', 'logs', 'no-such-process'] },
    { name: 'b6b-ops-watch', args: ['ops', 'watch', 'messages.watch', JSON.stringify({ thread: state.thread })], lines: 1 },
    { name: 'b6b-ops-watch-unary', args: ['ops', 'watch', 'threads.list'] },
  ] as const

describe('batch B6b streams print their recorded baseline', () => {
  it.live(
    'threads tail, runs watch, drafts watch, processes logs and ops watch',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = {}
        const state = yield* seed(dirs, env)
        const parity = yield* recorder(dirs, env)
        for (const entry of cases(state)) yield* parity.check(entry.name, entry.args, 'lines' in entry ? { lines: entry.lines } : {})
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About fifteen in-process boots of the full CLI profile and one scripted turn: over 2 s at load 30.
    120_000,
  )
})

describe('batch B6b streams print the same text locally and over --remote-url', () => {
  it.live(
    'threads tail, runs watch, drafts watch, processes logs and ops watch',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // `NOTRECODE_SECRET_ME` is the token the parity server accepts; the local run resolves the same alias.
        const env = { NOTRECODE_SECRET_ME: 'me-token' }
        const state = yield* seed(dirs, env)
        // `processes logs` reads process output, which may hold secrets: @admin, `-f` (`processes.follow`) included.
        const parity = yield* remoteParity(dirs, { expose: ['@default', '@admin'], env })
        const mismatches: Array<string> = []
        // Not parity for `drafts watch no-such-draft`: the remote call encodes its input with the operation's Schema
        // before it leaves (a draft id is a UUID: exit 2, invalid_value), the in-process call does not. A UUID nobody
        // created is a missing draft on both sides.
        const missingDraft = { name: 'b6b-drafts-watch-missing', args: ['drafts', 'watch', '00000000-0000-4000-8000-000000000000'] }
        for (const entry of cases(state).map(entry => (entry.name === missingDraft.name ? missingDraft : entry))) {
          const lines = 'lines' in entry ? entry.lines : undefined
          const here = yield* transcriptOf({ dirs, args: entry.args, env, lines, url: undefined })
          const there = yield* transcriptOf({ dirs, args: entry.args, env, lines, url: parity.url })
          if (here !== there) mismatches.push(`${entry.name}\n--- local\n${here}\n--- remote\n${there}`)
        }
        assert.deepStrictEqual(mismatches, [])

        // A message posted while the remote tail runs reaches it, and Ctrl-C prints where to resume.
        const tail = yield* startCli({
          home: dirs.home,
          project: dirs.project,
          args: ['threads', 'tail', state.thread, '--cursor', '2', '--remote-url', parity.url],
          env,
        })
        assert.isTrue((yield* notre(dirs, ['threads', 'send', state.thread, 'posted while tailing'], env)).success)
        assert.match(yield* tail.nextLine, /\t3\thuman:local\tposted while tailing$/u)
        assert.include((yield* tail.stop).stderr, `notre threads tail ${state.thread} --cursor 3`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two runs of each case (local and remote), one scripted turn and a server boot: over 2 s at load 30.
    120_000,
  )

  it.live(
    'a @default token is refused process output, read or followed, while it may follow a thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = { NOTRECODE_SECRET_ME: 'me-token' }
        const state = yield* seed(dirs, env)
        const parity = yield* remoteParity(dirs, { expose: ['@default'], env })
        const refusals = [
          ['processes', 'logs', 'parity'],
          ['processes', 'logs', 'parity', '-f'],
          ['ops', 'watch', 'processes.follow', '{"name":"parity"}'],
        ]
        for (const args of refusals) {
          const refused = yield* runCliIn({ home: dirs.home, project: dirs.project, args: [...args, '--remote-url', parity.url], env })
          assert.isFalse(refused.success, `${args.join(' ')} on a @default token: ${refused.output}`)
          assert.include(refused.failure?.message ?? '', 'not exposed by this server', args.join(' '))
          assert.include(refused.failure?.hint ?? '', 'server.expose', `${args.join(' ')} says how to allow it`)
        }
        // The same token follows what @default serves: the refusal above is the exposure, not the stream route.
        const tail = yield* startCli({ home: dirs.home, project: dirs.project, args: ['threads', 'tail', state.thread, '--remote-url', parity.url], env })
        assert.match(yield* tail.nextLine, /\t1\thuman:local\tfirst message$/u)
        yield* tail.stop
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One scripted turn, a process and a server boot.
    120_000,
  )
})

/** An endless stream whose end the server signals: what Ctrl-C on a remote watch must reach. */
const ticks = defineOperation({ id: 'b6b.ticks', kind: 'stream', input: Schema.Struct({}), output: Schema.Number })

describe('a remote stream ends on the server when the command is interrupted', () => {
  it.live('interrupting ServerCalls.stream closes the socket, which cancels the stream on the server', () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>()
      const plugin = definePlugin({
        id: 'b6b-ticks',
        version: '1.0.0',
        operations: [ticks],
        setup: Effect.succeed([
          contribute(ticks).impl({
            name: 'impl',
            run: () => Stream.concat(Stream.make(1), Stream.never).pipe(Stream.ensuring(Deferred.succeed(cancelled, undefined))),
          }),
        ]),
      })
      const kernel = yield* makeKernel([plugin])
      const server = yield* serve({ expose: [ticks.id] }).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.provide(layerStaticTokens(new Map([['me-token', { participant: { id: 'me', kind: 'human' }, scope: {} }]]))),
      )
      const first = yield* Deferred.make<number>()
      const watching = yield* ServerCalls.stream({ url: server.url, token: 'me-token', client: { kind: 'cli', name: 'notre' } }, ticks, {}).pipe(
        Stream.runForEach(element => Deferred.succeed(first, element)),
        Effect.forkChild,
      )
      assert.strictEqual(yield* Deferred.await(first), 1)
      // What Ctrl-C does through `main`: interrupt the command's fiber. The server's stream must end, not linger.
      yield* Fiber.interrupt(watching)
      yield* Deferred.await(cancelled)
    }).pipe(Effect.scoped),
  )
})
