import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Exit, Fiber, FileSystem, Option, Ref, Schema } from 'effect'
import { pendingRequests, prepareMachine, refuseRequest, removeSetup, restartRequest, statusOf } from '../src/contracts.ts'
import { approvedCommandBuiltin } from '../src/builtin.ts'
import { SshName, sshNamePattern } from '../src/settings.ts'
import { boot, type ConfigWrite, helperScript, live, pendingLine, programsOf, scratch, signedRequest, script, windowScript, word } from './harness.ts'

const machine = 'box'

/** A kernel with one plugin that does nothing, so a boot without this one is proved. */
const quietPlugin = definePlugin({
  id: 'quiet',
  version: '1.0.0',
  setup: Effect.succeed([]),
})

/** What a stand-in ssh wrote: the request line first, then the answer it was given. */
const logged = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return (yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))).split('\n').filter(line => line !== '')
  })

/** A refusal the helper sends instead of starting anything. */
const refusal = (code: string, message: string) => JSON.stringify({ op: 'refused', code, message })

describe('approvedCommand.restart', () => {
  it.live(
    'carries one approved restart through ssh and the window, and hands every line through unchanged',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const log = dir.path('ssh.log')
          const windowLog = dir.path('window.log')
          const programs = programsOf(dir)
          yield* script(
            dir,
            'ssh',
            helperScript({
              log,
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: ['{"op":"started"}', '{"op":"output","text":"restarted\\n"}', '{"op":"exit","code":0}'],
            }),
          )
          yield* script(dir, 'approve-command', windowScript({ log: windowLog, answer: '{"op":"approve","signature":"c2lnbmF0dXJl"}' }))
          const kernel = yield* boot({ dir, programs, machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'the deploy needs it' })

          assert.strictEqual(result.outcome, 'ran')
          assert.strictEqual(result.exitCode, 0)
          assert.strictEqual(result.output, 'restarted\n')
          // The helper's own bytes reached the window unchanged, and the window's answer reached the helper unchanged.
          const given = yield* logged(windowLog)
          assert.deepStrictEqual(given, [pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) })])
          const lines = yield* logged(log)
          assert.deepStrictEqual(lines, [
            '{"v":1,"op":"request","kind":"systemctl-restart","unit":"nginx.service","reason":"the deploy needs it"}',
            '{"op":"approve","signature":"c2lnbmF0dXJl"}',
          ])
        }),
      ),
    20_000,
  )

  it.live(
    'a refusal by the person runs nothing and says so',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const log = dir.path('ssh.log')
          yield* script(
            dir,
            'ssh',
            helperScript({
              log,
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: [refusal('declined', 'You refused the request; nothing ran.')],
            }),
          )
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"refuse"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'no' })

          assert.strictEqual(result.outcome, 'refused')
          assert.strictEqual(result.code, 'declined')
          assert.isNull(result.exitCode)
          assert.include(result.message, 'Nothing ran')
          assert.deepStrictEqual((yield* logged(log))[1], '{"op":"refuse"}')
        }),
      ),
    20_000,
  )

  for (const code of ['unit-not-allowed', 'expired', 'service-changed', 'bad-signature', 'busy', 'wait']) {
    it.live(
      `a refusal by the helper passes its code \`${code}\` through`,
      () =>
        live(
          Effect.gen(function* () {
            const dir = yield* scratch
            yield* script(
              dir,
              'ssh',
              helperScript({
                log: dir.path('ssh.log'),
                pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
                say: [refusal(code, 'That unit is not on this helper’s list.')],
              }),
            )
            yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"approve","signature":"c2ln"}' }))
            const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

            const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

            assert.strictEqual(result.outcome, 'refused')
            assert.strictEqual(result.code, code)
            assert.include(result.message, 'That unit is not on this helper’s list.')
          }),
        ),
      20_000,
    )
  }

  it.live(
    'a refusal the helper sends before it signs anything never reaches the window',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const windowLog = dir.path('window.log')
          yield* script(dir, 'ssh', ['read -r request', `printf '%s\\n' '${refusal('wrong-user', 'This account cannot ask this helper.')}'`].join('\n'))
          yield* script(dir, 'approve-command', windowScript({ log: windowLog, answer: '{"op":"approve","signature":"c2ln"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

          assert.strictEqual(result.outcome, 'refused')
          assert.strictEqual(result.code, 'wrong-user')
          assert.deepStrictEqual(yield* logged(windowLog), [])
        }),
      ),
    20_000,
  )

  it.live(
    'a machine named constructor is not set unless the settings hold it',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: {} })

          const failed = yield* kernel.invoke(restartRequest, { machine: 'constructor', service: 'nginx.service', reason: 'x' }).pipe(Effect.flip)
          assert.include(failed.message, 'constructor is not a machine this installation knows (it knows none yet)')

          const removeFailed = yield* kernel.invoke(removeSetup, { machine: 'constructor' }).pipe(Effect.flip)
          assert.include(removeFailed.message, 'constructor is not a machine this installation knows (it knows none)')
        }),
      ),
    20_000,
  )

  it.live(
    'names the setup command for a machine it does not know',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const failed = yield* kernel.invoke(restartRequest, { machine: 'elsewhere', service: 'nginx.service', reason: 'x' }).pipe(Effect.flip)

          assert.include(failed.message, 'elsewhere is not a machine this installation knows')
          assert.include(failed.hint, 'notre approved-command prepare')
        }),
      ),
    20_000,
  )

  it.live(
    'says the window is missing, and names what builds it, before ssh starts',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const log = dir.path('ssh.log')
          yield* script(
            dir,
            'ssh',
            helperScript({
              log,
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: ['{"op":"started"}', '{"op":"exit","code":0}'],
            }),
          )
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const failed = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' }).pipe(Effect.flip)

          assert.include(failed.message, 'The approval window is not built yet')
          assert.include(failed.hint, 'notre approved-command prepare')
          assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(log))
        }),
      ),
    20_000,
  )

  it.live(
    'refuses on a server that is not a Mac, because only a fingerprint there can approve, before ssh starts',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const log = dir.path('ssh.log')
          yield* script(
            dir,
            'ssh',
            helperScript({
              log,
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: ['{"op":"started"}', '{"op":"exit","code":0}'],
            }),
          )
          const kernel = yield* boot({ dir, programs: programsOf(dir, { platform: 'linux' }), machines: { [machine]: { ssh: 'me@box' } } })

          const failed = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' }).pipe(Effect.flip)

          assert.include(failed.message, 'Requests are approved on the Mac')
          assert.include(failed.hint, 'Mac that holds the approver key')
          assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(log))
        }),
      ),
    20_000,
  )

  it.live(
    'closes the window and answers dropped when the helper ends before the window answers',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const windowPid = dir.path('window.pid')
          const windowStarted = dir.path('window.started')
          const fs = yield* FileSystem.FileSystem
          yield* script(
            dir,
            'ssh',
            [
              'read -r request',
              `printf '%s\\n' ${word(pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }))}`,
              `while [ ! -e ${word(windowStarted)} ]; do sleep 0.05; done`,
              'exit 0',
            ].join('\n'),
          )
          yield* script(dir, 'approve-command', [`echo $$ > ${word(windowPid)}`, `: > ${word(windowStarted)}`, 'read -r given', 'sleep 60'].join('\n'))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

          assert.strictEqual(result.outcome, 'refused')
          assert.strictEqual(result.code, 'dropped')
          assert.include(result.message, 'Nothing ran')
          const pid = Number((yield* fs.readFileString(windowPid)).trim())
          yield* waitFor(Effect.sync(() => !running(pid)))
          assert.isFalse(running(pid))
        }),
      ),
    30_000,
  )

  it.live(
    'a helper that sends refused expired and ends while the window waits answers refused with its code and closes the window',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const windowPid = dir.path('window.pid')
          const windowStarted = dir.path('window.started')
          yield* script(
            dir,
            'ssh',
            [
              'read -r request',
              `printf '%s\\n' ${word(pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }))}`,
              `while [ ! -e ${word(windowStarted)} ]; do sleep 0.05; done`,
              `printf '%s\\n' ${word(refusal('expired', 'The request took longer than 120 seconds; ask again.'))}`,
              'exit 0',
            ].join('\n'),
          )
          yield* script(dir, 'approve-command', [`echo $$ > ${word(windowPid)}`, `: > ${word(windowStarted)}`, 'read -r given', 'sleep 60'].join('\n'))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

          assert.strictEqual(result.outcome, 'refused')
          assert.strictEqual(result.code, 'expired')
          assert.include(result.message, 'The request took longer than 120 seconds; ask again.')
          const pid = Number((yield* fs.readFileString(windowPid)).trim())
          yield* waitFor(Effect.sync(() => !running(pid)))
          assert.isFalse(running(pid))
        }),
      ),
    30_000,
  )

  it.live(
    'a command that ends without ever starting is unknown, and a refusal after starting is unknown',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          yield* script(
            dir,
            'ssh',
            helperScript({
              log: dir.path('ssh.log'),
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: ['{"op":"exit","code":0}'],
            }),
          )
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"approve","signature":"c2ln"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const endedWithoutStart = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })
          assert.strictEqual(endedWithoutStart.outcome, 'unknown')
          assert.include(endedWithoutStart.message, 'may have run')
          assert.include(endedWithoutStart.message, 'before asking again')
        }),
      ),
    20_000,
  )

  it.live(
    'a refusal that arrives after the command started is unknown',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          yield* script(
            dir,
            'ssh',
            helperScript({
              log: dir.path('ssh.log'),
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: ['{"op":"started"}', refusal('declined', 'stopped after starting')],
            }),
          )
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"approve","signature":"c2ln"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

          assert.strictEqual(result.outcome, 'unknown')
          assert.include(result.message, 'may have run')
          assert.notInclude(result.message, 'Nothing ran')
        }),
      ),
    20_000,
  )

  it.live(
    'a connection lost before the helper signs shows the last three stderr lines, cut to 300 characters',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          yield* script(dir, 'ssh', ['read -r request', "printf 'first line\\nsecond line\\nthird line\\nfourth line\\n' >&2", 'exit 1'].join('\n'))
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"approve","signature":"c2ln"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

          assert.strictEqual(result.outcome, 'refused')
          assert.strictEqual(result.code, 'dropped')
          assert.include(result.message, 'second line | third line | fourth line')
          assert.notInclude(result.message, 'first line')
        }),
      ),
    20_000,
  )

  it.live(
    'the stderr tail a dropped connection shows is cut to 300 characters',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const long = 'x'.repeat(400)
          yield* script(dir, 'ssh', ['read -r request', `printf '%s\\n' ${word(long)} >&2`, 'exit 1'].join('\n'))
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"refuse"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

          assert.include(result.message, long.slice(-100))
          assert.isBelow(result.message.length, long.length)
        }),
      ),
    20_000,
  )

  it.live(
    'after an interrupted request the next one to the same machine proceeds',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const first = dir.path('first')
          yield* script(
            dir,
            'ssh',
            [
              `if [ ! -e ${word(first)} ]; then`,
              `  : > ${word(first)}`,
              '  read -r request',
              '  exec sleep 60',
              'fi',
              'read -r request',
              `printf '%s\\n' ${word(pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }))}`,
              'read -r answer',
              `printf '%s\\n' '{"op":"started"}'`,
              `printf '%s\\n' '{"op":"exit","code":0}'`,
            ].join('\n'),
          )
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"approve","signature":"c2ln"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })
          const fs = yield* FileSystem.FileSystem

          const fiber = yield* Effect.forkScoped(kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'first' }))
          yield* waitFor(fs.exists(first))
          yield* Fiber.interrupt(fiber)

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'second' })
          assert.strictEqual(result.outcome, 'ran')
          assert.strictEqual(result.exitCode, 0)
        }),
      ),
    30_000,
  )

  it.live(
    'two requests to the same machine at once let only one proceed',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          yield* script(
            dir,
            'ssh',
            helperScript({
              log: dir.path('ssh.log'),
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: [],
              after: ['sleep 2'],
            }),
          )
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"refuse"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const [left, right] = yield* Effect.all(
            [
              Effect.result(kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'left' })),
              Effect.result(kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'right' })),
            ],
            { concurrency: 'unbounded' },
          )
          const outcomes = [left, right]
          assert.strictEqual(outcomes.filter(each => each._tag === 'Failure' && each.failure.message.includes('already waiting for a fingerprint')).length, 1)
        }),
      ),
    30_000,
  )

  it.live(
    'a connection lost after the fingerprint answers unknown, and never asks twice',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const log = dir.path('ssh.log')
          // `then` is empty: the helper takes the answer and the connection ends before it says what happened.
          yield* script(
            dir,
            'ssh',
            helperScript({
              log,
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: [],
            }),
          )
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"approve","signature":"c2ln"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

          assert.strictEqual(result.outcome, 'unknown')
          assert.include(result.message, 'may have run')
          assert.include(result.message, 'before asking again')
          // One request line and one answer: nothing retried.
          assert.strictEqual((yield* logged(log)).length, 2)
        }),
      ),
    20_000,
  )

  it.live(
    'a connection lost before the helper signs anything runs nothing and says so',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          yield* script(dir, 'ssh', 'read -r request')
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"approve","signature":"c2ln"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

          assert.strictEqual(result.outcome, 'refused')
          assert.strictEqual(result.code, 'dropped')
          assert.include(result.message, 'Nothing ran')
        }),
      ),
    20_000,
  )

  it.live(
    'a line over 64 KiB ends the exchange instead of being read',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          yield* script(dir, 'ssh', ['read -r request', 'head -c 70000 /dev/zero | tr "\\0" x', 'echo'].join('\n'))
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"refuse"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const failed = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' }).pipe(Effect.flip)

          assert.include(failed.message, 'longer than 64 KiB')
        }),
      ),
    20_000,
  )

  it.live(
    'a message with a field this plugin does not know ends the exchange',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          yield* script(
            dir,
            'ssh',
            helperScript({
              log: dir.path('ssh.log'),
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: ['{"op":"started","extra":true}'],
            }),
          )
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"approve","signature":"c2ln"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const failed = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' }).pipe(Effect.flip)

          assert.include(failed.message, 'does not understand')
          assert.include(failed.hint, 'may have run')
        }),
      ),
    20_000,
  )

  it.live(
    'keeps the last 64 KiB of the output and says that some was dropped',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const big = 'a'.repeat(50_000)
          yield* script(
            dir,
            'ssh',
            helperScript({
              log: dir.path('ssh.log'),
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: ['{"op":"started"}', JSON.stringify({ op: 'output', text: big }), JSON.stringify({ op: 'output', text: big }), '{"op":"exit","code":0}'],
            }),
          )
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"approve","signature":"c2ln"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const result = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' })

          assert.include(result.output, '[earlier output dropped]')
          assert.isBelow(result.output.length, 65_536 + 40)
          assert.isTrue(result.output.endsWith('[earlier output dropped]'))
        }),
      ),
    20_000,
  )

  it.live(
    'refuses a second request to the same machine at once',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          // The helper sends the request and then waits a long time for an answer, so the first exchange stays open.
          yield* script(
            dir,
            'ssh',
            helperScript({
              log: dir.path('ssh.log'),
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service' }) }),
              say: [],
              after: ['sleep 3'],
            }),
          )
          yield* script(dir, 'approve-command', ['sleep 3', 'printf \'%s\\n\' \'{"op":"refuse"}\''].join('\n'))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const fiber = yield* Effect.forkScoped(kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'first' }))
          yield* waitFor(kernel.invoke(pendingRequests, {}).pipe(Effect.map(all => all.length === 1)))

          const failed = yield* kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'second' }).pipe(Effect.flip)
          assert.include(failed.message, 'already waiting for a fingerprint')

          yield* kernel.invoke(refuseRequest, { id: (yield* kernel.invoke(pendingRequests, {}))[0]?.id ?? 'none' })
          yield* Fiber.await(fiber)
        }),
      ),
    30_000,
  )

  it.live(
    'an interrupted request leaves no program running',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const pidFile = dir.path('ssh.pid')
          yield* script(dir, 'ssh', ['echo $$ > ' + pidFile, 'read -r request', 'exec sleep 60'].join('\n'))
          yield* script(dir, 'approve-command', windowScript({ log: dir.path('window.log'), answer: '{"op":"refuse"}' }))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })
          const fs = yield* FileSystem.FileSystem

          const fiber = yield* Effect.forkScoped(kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'x' }))
          yield* waitFor(fs.exists(pidFile))
          const pid = Number((yield* fs.readFileString(pidFile)).trim())
          yield* Fiber.interrupt(fiber)

          yield* waitFor(Effect.sync(() => !running(pid)))
          assert.isFalse(running(pid))
        }),
      ),
    30_000,
  )
})

describe('approvedCommand.pending and .refuse', () => {
  it.live(
    'lists the request waiting for a fingerprint, with the arguments from the signed bytes',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          yield* script(
            dir,
            'ssh',
            helperScript({
              log: dir.path('ssh.log'),
              pending: pendingLine({ signed: signedRequest({ machine, service: 'nginx.service', seconds: 120 }) }),
              say: [],
            }),
          )
          yield* script(dir, 'approve-command', ['sleep 3', 'printf \'%s\\n\' \'{"op":"refuse"}\''].join('\n'))
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const fiber = yield* Effect.forkScoped(kernel.invoke(restartRequest, { machine, service: 'nginx.service', reason: 'the deploy' }))
          yield* waitFor(kernel.invoke(pendingRequests, {}).pipe(Effect.map(all => all.length === 1)))
          const [waiting] = yield* kernel.invoke(pendingRequests, {})
          assert.isDefined(waiting)
          assert.strictEqual(waiting.machine, machine)
          assert.deepStrictEqual(waiting.arguments, ['/usr/bin/systemctl', '--no-ask-password', '--no-pager', 'restart', '--', 'nginx.service'])
          assert.deepStrictEqual(waiting.reason, { text: 'the deploy', writtenBy: 'agent' })
          assert.strictEqual(waiting.askedBy.kind, 'human')
          assert.isAbove(waiting.expiresAt, 0)

          // A phone refuses it; the helper is told no and the exchange ends as a refusal.
          const refused = yield* kernel.invoke(refuseRequest, { id: waiting.id })
          assert.strictEqual(refused.machine, machine)
          const exit = yield* Fiber.await(fiber)
          const result = Exit.isSuccess(exit) ? exit.value : undefined
          assert.strictEqual(result?.outcome, 'refused')
          assert.deepStrictEqual(yield* kernel.invoke(pendingRequests, {}), [])
        }),
      ),
    30_000,
  )

  it.live(
    'refusing an id that is not waiting names where the waiting ones are',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: {} })

          const failed = yield* kernel.invoke(refuseRequest, { id: 'box-0123456789abcdef' }).pipe(Effect.flip)

          assert.include(failed.message, 'is waiting')
          assert.include(failed.hint, 'notre approved-command pending')
        }),
      ),
    20_000,
  )
})

describe('approvedCommand.status', () => {
  it.live(
    'says what is missing without connecting anywhere',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const programs = programsOf(dir)
          // The folders the build ships beside the plugin, so a missing sources folder is not what this test reports.
          yield* Effect.forEach(['mac', 'native', 'install'], folder => fs.makeDirectory(`${programs.sources}/${folder}`, { recursive: true }), {
            discard: true,
          })
          const kernel = yield* boot({ dir, programs, machines: { [machine]: { ssh: 'me@box' } } })

          const report = yield* kernel.invoke(statusOf, {})

          assert.isTrue(report.mac)
          assert.isFalse(report.windowBuilt)
          assert.isFalse(report.keyMade)
          assert.isFalse(report.checked)
          assert.deepStrictEqual(report.machines, [{ machine, ssh: 'me@box', helper: null }])
          assert.deepStrictEqual(
            report.missing.map(part => part.part),
            ['window', 'key'],
          )
          const next = report.missing.map(part => part.next).join('\n')
          assert.include(next, 'notre approved-command prepare')
          assert.notInclude(next, 'approvedCommand.prepare')
        }),
      ),
    20_000,
  )

  it.live(
    'asks each machine only when told to, and reports a helper that is not there',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          yield* script(dir, 'ssh', 'printf "%s\\n" no')
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const report = yield* kernel.invoke(statusOf, { check: true })

          assert.isTrue(report.checked)
          assert.deepStrictEqual(report.machines, [{ machine, ssh: 'me@box', helper: false }])
          assert.include(
            report.missing.map(part => part.part),
            'helper',
          )
          assert.include(report.missing.find(part => part.part === 'helper')?.next, 'notre approved-command prepare --machine box')
        }),
      ),
    20_000,
  )

  it.live(
    'says this server is not a Mac, and needs no window there',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const kernel = yield* boot({ dir, programs: programsOf(dir, { platform: 'linux' }), machines: {} })

          const report = yield* kernel.invoke(statusOf, {})

          assert.isFalse(report.mac)
          assert.include(
            report.missing.map(part => part.part),
            'mac',
          )
          assert.include(
            report.missing.map(part => part.part),
            'machines',
          )
        }),
      ),
    20_000,
  )
})

describe('approvedCommand.prepare', () => {
  it.live(
    'refuses ssh names starting with a dash in the settings and through prepare, before starting anything',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const log = dir.path('ssh.log')
          yield* script(dir, 'ssh', `printf '%s\\n' "$@" >> ${word(log)}`)
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: {} })

          for (const ssh of ['-Fevil', '-A']) {
            assert.isFalse(sshNamePattern.test(ssh))
            assert.isTrue(Option.isNone(Schema.decodeUnknownOption(SshName)(ssh)))
            assert.isTrue(Option.isNone(Schema.decodeUnknownOption(prepareMachine.input)({ machine, ssh, services: ['nginx.service'] })))
            const failed = yield* kernel.invoke(prepareMachine, { machine, ssh, services: ['nginx.service'] }).pipe(Effect.flip)
            assert.include(failed.message, 'is not an ssh name this plugin will dial')
            assert.include(failed.hint, 'never starts with')
          }
          assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(log))
        }),
      ),
    20_000,
  )

  it.live(
    'refuses an ssh name that starts with a dash before it starts anything',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const log = dir.path('ssh.log')
          yield* script(dir, 'ssh', `printf '%s\\n' "$@" >> ${log}`)
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: {} })

          const failed = yield* kernel.invoke(prepareMachine, { machine, ssh: '-oProxyCommand=touch /tmp/x', services: ['nginx.service'] }).pipe(Effect.flip)

          assert.include(failed.message, 'is not an ssh name this plugin will dial')
          assert.include(failed.hint, 'never starts with')
          const fs = yield* FileSystem.FileSystem
          assert.isFalse(yield* fs.exists(log))
        }),
      ),
    20_000,
  )

  it.live(
    'refuses on a server that is not a Mac, before it builds anything',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const kernel = yield* boot({ dir, programs: programsOf(dir, { platform: 'linux' }), machines: {} })

          const failed = yield* kernel.invoke(prepareMachine, { machine, ssh: 'me@box', services: ['nginx.service'] }).pipe(Effect.flip)

          assert.include(failed.message, 'Setting a machine up starts from the Mac')
        }),
      ),
    20_000,
  )
})

describe('approvedCommand.remove', () => {
  it.live(
    'without confirm lists what it would remove and changes nothing',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } }, writes })

          const preview = yield* kernel.invoke(removeSetup, { machine })

          assert.isFalse(preview.removed)
          assert.deepStrictEqual(preview.removing, [`the setting for ${machine}`])
          assert.deepStrictEqual(preview.commands, [{ machine, command: 'sudo /usr/local/libexec/notrecode-approved-command-remove' }])
          assert.deepStrictEqual(yield* Ref.get(writes), [])
          assert.include(preview.message, 'Nothing was changed')
          assert.include(preview.message, 'notre approved-command remove --machine box --yes')
          assert.notInclude(preview.message, 'confirm: true')
        }),
      ),
    20_000,
  )

  it.live(
    'with confirm forgets the machine and answers the one command that removes its helper',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } }, writes })

          const removed = yield* kernel.invoke(removeSetup, { machine, confirm: true })

          assert.isTrue(removed.removed)
          assert.deepStrictEqual(removed.commands, [{ machine, command: 'sudo /usr/local/libexec/notrecode-approved-command-remove' }])
          const saved = yield* Ref.get(writes)
          assert.deepStrictEqual(saved, [{ key: 'approved-command.machines', value: {} }])
        }),
      ),
    20_000,
  )

  it.live(
    'asks for a machine or for everything, and changes nothing without one',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } } })

          const failed = yield* kernel.invoke(removeSetup, {}).pipe(Effect.flip)

          assert.include(failed.message, 'needs a machine to forget')
        }),
      ),
    20_000,
  )

  it.live(
    'with confirm tells the window to forget the machine before saving the settings',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const log = dir.path('window.log')
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          yield* script(dir, 'approve-command', `printf '%s\\n' "$*" >> ${word(log)}`)
          const kernel = yield* boot({ dir, programs: programsOf(dir), machines: { [machine]: { ssh: 'me@box' } }, writes })

          const removed = yield* kernel.invoke(removeSetup, { machine, confirm: true })

          assert.isTrue(removed.removed)
          assert.deepStrictEqual(yield* logged(log), ['forget-machine box'])
          assert.deepStrictEqual(yield* Ref.get(writes), [{ key: 'approved-command.machines', value: {} }])
        }),
      ),
    20_000,
  )

  it.live(
    'without the window program, everything removes the known window files and the empty folder',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const programs = programsOf(dir, { data: dir.path('data') })
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          yield* fs.makeDirectory(dir.path('data'), { recursive: true })
          yield* fs.writeFileString(dir.path('data/kept'), 'x')
          yield* fs.makeDirectory(dir.path('support'), { recursive: true })
          yield* fs.writeFileString(dir.path('support/key.blob'), 'key')
          yield* fs.writeFileString(dir.path('support/machines.json'), '{}')
          yield* fs.writeFileString(dir.path('support/lock'), '')
          yield* fs.writeFileString(dir.path('support/installation'), `${dir.path('data')}\n`)
          const kernel = yield* boot({ dir, programs, machines: { [machine]: { ssh: 'me@box' } }, writes })

          const removed = yield* kernel.invoke(removeSetup, { everything: true, confirm: true })

          assert.isTrue(removed.removed)
          assert.isFalse(yield* fs.exists(dir.path('support/key.blob')))
          assert.isFalse(yield* fs.exists(dir.path('support/machines.json')))
          assert.isFalse(yield* fs.exists(dir.path('support/lock')))
          assert.isFalse(yield* fs.exists(dir.path('support')))
          assert.isFalse(yield* fs.exists(dir.path('data')))
          assert.deepStrictEqual(yield* Ref.get(writes), [{ key: 'approved-command.machines', value: {} }])
        }),
      ),
    20_000,
  )

  it.live(
    'two installations, one home: the one that did not make the key names the other and changes nothing, the owner removes it',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const key = dir.path('support/key.blob')
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          const machines = { [machine]: { ssh: 'me@box' } }
          yield* fs.makeDirectory(dir.path('support'), { recursive: true })
          yield* fs.writeFileString(key, 'key')
          yield* fs.writeFileString(dir.path('support/installation'), `${dir.path('first')}\n`)
          // Both have a window that would delete the one key they share, and the second also has a copy of the public key.
          yield* Effect.forEach(['first', 'second'], name =>
            fs
              .makeDirectory(dir.path(name))
              .pipe(
                Effect.andThen(
                  script(dir, `${name}/approve-command`, `printf '%s\\n' "$*" >> ${word(dir.path(`${name}.log`))}; [ "$1" != remove ] || rm ${word(key)}`),
                ),
                Effect.andThen(fs.writeFileString(dir.path(`${name}/approver.pub`), 'PUBKEY\n')),
                Effect.andThen(fs.writeFileString(dir.path(`${name}/approver.code`), 'CODE\n')),
              ),
          )
          const second = yield* boot({ dir, programs: programsOf(dir, { data: dir.path('second') }), machines, writes })

          const preview = yield* second.invoke(removeSetup, { everything: true })
          const refused = yield* second.invoke(removeSetup, { everything: true, confirm: true })

          for (const answer of [preview, refused]) {
            assert.isFalse(answer.removed)
            assert.include(answer.removing, 'the approval window and its key on this Mac')
            assert.include(answer.message, 'Nothing was changed')
            assert.include(answer.message, dir.path('first'))
          }
          assert.isTrue(yield* fs.exists(key))
          assert.isTrue(yield* fs.exists(dir.path('second/approve-command')))
          assert.deepStrictEqual(yield* logged(dir.path('second.log')), [])
          assert.deepStrictEqual(yield* Ref.get(writes), [])

          // Forgetting one machine there takes its own setting away and leaves the first one's pinned key alone.
          const forgot = yield* second.invoke(removeSetup, { machine, confirm: true })
          assert.isTrue(forgot.removed)
          assert.include(forgot.message, dir.path('first'))
          assert.deepStrictEqual(yield* logged(dir.path('second.log')), [])

          const first = yield* boot({ dir, programs: programsOf(dir, { data: dir.path('first') }), machines, writes })
          const removed = yield* first.invoke(removeSetup, { everything: true, confirm: true })
          assert.isTrue(removed.removed)
          assert.isFalse(yield* fs.exists(dir.path('support')))
          assert.isFalse(yield* fs.exists(dir.path('first')))
        }),
      ),
    20_000,
  )

  it.live(
    'a key nobody recorded stays, and the answer says how its installation takes it over',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const programs = programsOf(dir, { data: dir.path('data') })
          yield* fs.makeDirectory(dir.path('support'), { recursive: true })
          yield* fs.writeFileString(dir.path('support/key.blob'), 'key')
          const kernel = yield* boot({ dir, programs, machines: {} })

          const refused = yield* kernel.invoke(removeSetup, { everything: true, confirm: true })

          assert.isFalse(refused.removed)
          assert.include(refused.message, 'Nothing was changed')
          assert.include(refused.message, 'notre approved-command prepare')
          assert.isTrue(yield* fs.exists(dir.path('support/key.blob')))
        }),
      ),
    20_000,
  )

  it.live(
    'answers removed: false with the path when a known window file cannot be removed',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const programs = programsOf(dir, { data: dir.path('data') })
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          yield* fs.makeDirectory(dir.path('data'), { recursive: true })
          yield* fs.makeDirectory(dir.path('support/key.blob'), { recursive: true })
          yield* fs.writeFileString(dir.path('support/key.blob/inner'), 'x')
          yield* fs.writeFileString(dir.path('support/installation'), `${dir.path('data')}\n`)
          yield* fs.writeFileString(dir.path('support/machines.json'), '{}')
          const kernel = yield* boot({ dir, programs, machines: { [machine]: { ssh: 'me@box' } }, writes })

          const removed = yield* kernel.invoke(removeSetup, { everything: true, confirm: true })

          assert.isFalse(removed.removed)
          assert.include(removed.message, dir.path('support/key.blob'))
          assert.deepStrictEqual(yield* Ref.get(writes), [])
        }),
      ),
    20_000,
  )

  it.live(
    'says the window folder stayed and where when it holds files this plugin does not know',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const programs = programsOf(dir, { data: dir.path('data') })
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          yield* fs.makeDirectory(dir.path('data'), { recursive: true })
          yield* fs.makeDirectory(dir.path('support'), { recursive: true })
          yield* fs.writeFileString(dir.path('support/key.blob'), 'key')
          yield* fs.writeFileString(dir.path('support/machines.json'), '{}')
          yield* fs.writeFileString(dir.path('support/lock'), '')
          yield* fs.writeFileString(dir.path('support/installation'), `${dir.path('data')}\n`)
          yield* fs.writeFileString(dir.path('support/notes.txt'), 'other')
          const kernel = yield* boot({ dir, programs, machines: { [machine]: { ssh: 'me@box' } }, writes })

          const removed = yield* kernel.invoke(removeSetup, { everything: true, confirm: true })

          assert.isTrue(removed.removed)
          assert.include(removed.message, `${dir.path('support')} stayed because it holds files this plugin does not know`)
          assert.isTrue(yield* fs.exists(dir.path('support/notes.txt')))
          assert.isFalse(yield* fs.exists(dir.path('support/key.blob')))
        }),
      ),
    20_000,
  )

  it.live(
    'keeps the setting and answers removed: false when a pinned key cannot be forgotten, then succeeds once the window is back',
    () =>
      live(
        Effect.gen(function* () {
          const dir = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const programs = programsOf(dir, { data: dir.path('data') })
          const writes = yield* Ref.make<ReadonlyArray<ConfigWrite>>([])
          const log = dir.path('window.log')
          yield* fs.makeDirectory(dir.path('data'), { recursive: true })
          yield* fs.makeDirectory(dir.path('support'), { recursive: true })
          yield* fs.writeFileString(dir.path('support/machines.json'), `${JSON.stringify({ machines: { box: 'AAAA' } })}\n`)
          const kernel = yield* boot({ dir, programs, machines: { [machine]: { ssh: 'me@box' } }, writes })

          const refused = yield* kernel.invoke(removeSetup, { machine, confirm: true })

          assert.isFalse(refused.removed)
          assert.include(refused.message, 'Nothing was changed')
          assert.include(refused.message, 'still in the settings')
          assert.include(refused.message, 'pinned key stays in')
          assert.include(refused.message, `${dir.path('support')}/machines.json`)
          assert.include(refused.message, 'notre approved-command prepare')
          assert.include(refused.message, 'notre approved-command remove --machine box --yes')
          assert.include(refused.message, 'notre approved-command remove --everything --yes')
          assert.notInclude(refused.message, 'by hand')
          assert.isTrue(yield* fs.exists(dir.path('support/machines.json')))
          assert.deepStrictEqual(yield* Ref.get(writes), [])

          yield* script(dir, 'data/approve-command', `printf '%s\\n' "$*" >> ${word(log)}`)
          const removed = yield* kernel.invoke(removeSetup, { machine, confirm: true })

          assert.isTrue(removed.removed)
          assert.deepStrictEqual(yield* logged(log), ['forget-machine box'])
          assert.deepStrictEqual(yield* Ref.get(writes), [{ key: 'approved-command.machines', value: {} }])
        }),
      ),
    20_000,
  )
})

/** Waits until `check` holds, by looking: the signal is the state itself, never a fixed delay to pass time. */
const waitFor = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 600; attempt++) {
      if (yield* check.pipe(Effect.orElseSucceed(() => false))) return
      // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- a pause between two looks at a real process: the state is the signal, and the pause only keeps the poll cheap.
      yield* Effect.sleep('10 millis')
    }
    return yield* Effect.die(new Error('the state never came'))
  })

/** Whether a pid is still running, without a `node:*` import: signal 0 asks the kernel and changes nothing. */
const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('the built-in entry', () => {
  it.live(
    'the plugin is off by default and everything boots without it',
    () =>
      live(
        Effect.gen(function* () {
          assert.isFalse(approvedCommandBuiltin.enabledByDefault)
          assert.strictEqual(approvedCommandBuiltin.id, 'approved-command')

          // A kernel without this plugin boots and answers: nothing else needs it.
          const kernel = yield* makeKernel([quietPlugin])
          const ids = (yield* kernel.operations).map(operation => operation.id)
          assert.notInclude(ids, 'approvedCommand.restart')
          const missing = yield* kernel.operation('approvedCommand.restart').pipe(Effect.flip)
          assert.strictEqual(missing._tag, 'ResolutionError')
        }),
      ),
    20_000,
  )
})
