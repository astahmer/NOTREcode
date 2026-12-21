import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, type Scope } from 'effect'
import { recordOutput, runCliIn, scratch, startCli, withScript } from './harness.ts'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const editScript = [
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
  { toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
  { text: ['Edited.'] },
]

// Not concurrent: each test boots the whole runtime on the one JS thread, so five concurrent 20 s timers all had to cover
// the five boots together (~24 s at load 20), and all five timed out at once.
describe('notre repl (line mode, scripted terminal)', () => {
  live(
    '/new, a message that parks on an approval, /approve, a table command, /exit: the turn completes and stays durable',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['repl'],
          env: yield* withScript(dirs, editScript),
          lines: ['/new', 'Change hello to goodbye in notes.txt', '/approve', '/runs list', '/exit'],
        })
        assert.isTrue(result.success, result.output)
        assert.include(result.stderr, '[thread ')
        assert.include(result.stderr, '⏸ approval needed')
        assert.include(result.stdout, 'Reading.\n')
        assert.include(result.stdout, 'Edited.\n')
        assert.match(result.stdout, / completed +agent\.turn /, '/runs list ran the table command in the REPL runtime')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')

        const runs = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list'] })
        assert.match(runs.stdout, / completed +agent\.turn /, 'another process sees the same run')
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const history = yield* fs.readFileString(path.join(dirs.home, 'history'))
        assert.include(history, 'Change hello to goodbye in notes.txt\n/approve\n')
      }),
    20_000,
  )

  // QA 2026-12-11 codex-b row B: a `y` at the prompt became a message and spent a whole turn.
  live(
    'y at a printed approval prompt approves the call and is never sent as a message',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['repl'],
          env: yield* withScript(dirs, editScript),
          lines: ['Change hello to goodbye in notes.txt', 'y', '/exit'],
        })
        assert.isTrue(result.success, result.output)
        const threadId = /\[thread (\S+)\]/u.exec(result.stderr)?.[1] ?? ''
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', threadId] })
        assert.notMatch(shown.stdout, /human\S* y$/mu, shown.stdout)
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')
        assert.include(result.stdout, 'Edited.\n')
        assert.include(result.stderr, 'or y, n, a (allow for this thread)')
      }),
    20_000,
  )

  live(
    'leaving with a parked turn loses nothing: the run waits, and `notre runs approve` finishes it from another process',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const left = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['repl'],
          env: yield* withScript(dirs, editScript),
          lines: ['Change hello to goodbye in notes.txt'],
        })
        assert.isTrue(left.success, left.output)
        assert.include(left.stderr, 'still waits for approval')
        const runs = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list'] })
        const runId = /^(\S+) +waitingApproval +agent\.turn/m.exec(runs.stdout)?.[1]
        assert.isString(runId, runs.stdout)
        const approved = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['runs', 'approve', runId ?? '', '--yes'],
          env: yield* withScript(dirs, [{ text: ['Finished elsewhere.'] }]),
        })
        assert.match(approved.stdout, /^approved run [0-9a-f]{8} \S+ completed$/m, approved.output)
      }),
    20_000,
  )

  live(
    'slash commands for threads, model and agent; !cmd runs in the project; @path attaches a file; unknown commands keep the REPL alive',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('spec.md', 'remember the word banana\n')
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['repl'],
          env: yield* withScript(dirs, [{ text: ['Noted.'] }]),
          lines: [
            '/nope',
            '!echo from-the-shell',
            '/agent',
            '/model scripted/default',
            'read @spec.md please',
            '/threads',
            '/status',
            '/ops describe threads.list',
            '/quit',
          ],
        })
        assert.isTrue(result.success, result.output)
        assert.include(result.stderr, 'unknown command /nope')
        assert.include(result.stdout, 'from-the-shell')
        assert.match(result.stdout, /^\* default\t/m)
        assert.include(result.stderr, '[model scripted/default for the next turns]')
        assert.include(result.stderr, '[attached spec.md]')
        assert.include(result.stdout, 'Noted.')
        assert.match(result.stdout, /^\* \S+\tread @spec\.md please$/m)
        assert.include(result.stdout, 'agent   (default) · model scripted/default')
        assert.include(result.stdout, 'threads.list\tquery')
      }),
    20_000,
  )

  live(
    '/steer --now on a parked turn: the resumed turn reads it at its next step and the REPL shows delivered, then applied',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['repl'],
          env: yield* withScript(dirs, editScript),
          lines: ['Change hello to goodbye in notes.txt', '/steer --now keep the trailing newline', '/approve', '/exit'],
        })
        assert.isTrue(result.success, result.output)
        assert.include(result.stderr, '[steer sent now]')
        assert.include(result.stderr, '[steer delivered (now)]')
        assert.include(result.stderr, '[steer applied (now)]')
        assert.isBelow(result.stderr.indexOf('[steer delivered (now)]'), result.stderr.indexOf('[steer applied (now)]'))
        yield* recordOutput({
          name: 'repl-steer',
          command: "notre repl  # then: 'Change hello…', '/steer --now keep the trailing newline', '/approve', '/exit'",
          text: result.output,
          replace: [
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
            ...[...result.output.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu)].flatMap(match => [
              [match[0], '<id>'] as const,
              [match[0].slice(0, 8), '<id8>'] as const,
            ]),
          ],
        })
      }),
    20_000,
  )
})

describe('notre repl on a fresh install', () => {
  live(
    'the first message names notre setup as the next step, never answering on the offline demo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['repl'], lines: ['hello'] })
        assert.isTrue(result.success, result.output)
        assert.include(result.output, 'Run `notre setup` to connect a model')
        assert.notInclude(result.output, 'offline fallback')
      }),
    20_000,
  )
})

describe('notre repl approvals from another terminal', () => {
  live(
    'an approval from another terminal resumes the parked run and this REPL prints its result',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const repl = yield* startCli({ home: dirs.home, project: dirs.project, args: ['repl'], env: yield* withScript(dirs, editScript), keepOpen: true })
        yield* Effect.addFinalizer(() => repl.stop.pipe(Effect.asVoid))
        const lineWithin = (needle: string, message: string) =>
          Effect.gen(function* () {
            for (let seen = 0; seen < 40; seen += 1) {
              const line = yield* repl.nextLine.pipe(Effect.timeoutOption('30 seconds'))
              if (Option.isNone(line)) continue
              if (line.value.includes(needle)) return
            }
            return yield* Effect.fail(new Error(message))
          })

        yield* repl.send('Change hello to goodbye in notes.txt')
        yield* lineWithin('Reading.', 'the parked turn rendered its first step')
        const runs = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list'] })
        const runId = /^(\S+) +waitingApproval +agent\.turn/m.exec(runs.stdout)?.[1]
        assert.isString(runId, runs.stdout)
        const approved = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['runs', 'approve', runId ?? '', '--yes'],
          env: yield* withScript(dirs, [{ text: ['Finished elsewhere.'] }]),
        })
        assert.isTrue(approved.success, approved.output)

        // The other process drove the resumed run to completion; this terminal says so and shows the answer.
        yield* lineWithin('Finished elsewhere.', 'the REPL printed the result of the approval made elsewhere')
        assert.include(yield* repl.stderr, 'approved from another shell')
      }),
    90_000,
  )

  live(
    '/approve answers the call this REPL showed: when the run waits on another call by then, nothing is approved',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const repl = yield* startCli({ home: dirs.home, project: dirs.project, args: ['repl'], env: yield* withScript(dirs, editScript), keepOpen: true })
        yield* Effect.addFinalizer(() => repl.stop.pipe(Effect.asVoid))
        const lineWithin = (needle: string, message: string) =>
          Effect.gen(function* () {
            for (let seen = 0; seen < 40; seen += 1) {
              const line = yield* repl.nextLine.pipe(Effect.timeoutOption('30 seconds'))
              if (Option.isNone(line)) continue
              if (line.value.includes(needle)) return
            }
            return yield* Effect.fail(new Error(message))
          })

        yield* repl.send('Change hello to goodbye in notes.txt')
        yield* lineWithin('Reading.', 'the parked turn rendered its first step')
        const runs = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list'] })
        const runId = /^(\S+) +waitingApproval +agent\.turn/m.exec(runs.stdout)?.[1]
        assert.isString(runId, runs.stdout)
        // Another shell approves the shown edit; the run then parks on a different one this REPL never showed.
        const elsewhere = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['runs', 'approve', runId ?? '', '--yes'],
          env: yield* withScript(dirs, [{ toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'world', new: 'there' }] } }] }]),
        })
        assert.isTrue(elsewhere.success, elsewhere.output)

        yield* repl.send('/approve')
        yield* repl.send('/runs list')
        yield* lineWithin('agent.turn', '/runs list ran after /approve settled')
        assert.include(yield* repl.stderr, 'changed since you read it', 'the REPL refuses to approve a call it did not show')
        const after = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['runs', 'list'] })
        assert.match(after.stdout, / waitingApproval +agent\.turn /, 'the run still waits on the call nobody here read')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n', 'only the edit approved elsewhere applied')

        // The refusal printed the new call, so the next /approve answers that one.
        yield* repl.send('/approve')
        yield* lineWithin('Edited.', 'the second /approve ran the call the REPL showed last')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye there\n')
      }),
    90_000,
  )
})
