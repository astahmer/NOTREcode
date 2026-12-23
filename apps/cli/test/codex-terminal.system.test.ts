import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { scratch } from '@notrecode/cli-testing/scratch'
import { spawnPty } from './pty.ts'
import { cli, eventually, platform } from './shared-server.ts'

const terminalWithCodex = (args: ReadonlyArray<string>, fixtureFlag: string) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const bin = path.join(dirs.root, 'bin')
    yield* fs.makeDirectory(bin)
    const fixture = yield* path.fromFileUrl(new URL('../../../plugins/agent-runtimes/test/fixtures/codex-app-server/fake-app-server.mjs', import.meta.url))
    const shim = path.join(bin, 'codex')
    yield* fs.writeFileString(shim, `#!/bin/sh\nexec '${host.execPath}' '${fixture}' '${fixtureFlag}' "$@"\n`)
    yield* fs.chmod(shim, 0o755)
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify({ approvals: { mode: 'ask' }, plugins: { builtin: { 'agent-runtimes': { enabled: true, config: { mcpGateway: false } } } } }),
    )
    const env = { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_SHARED_SERVER: 'off', PATH: `${bin}:${globalThis.process?.env.PATH ?? ''}` }
    const terminal = yield* spawnPty({ args, cwd: dirs.project, env, pidFile: path.join(dirs.root, 'notre.pid') })

    const command = (words: ReadonlyArray<string>) =>
      spawner.spawn(ChildProcess.make(host.execPath, [cli, ...words], { cwd: dirs.project, env, extendEnv: true, stdin: 'ignore' }))
    return { terminal, command }
  })

describe('Codex in a real terminal', () => {
  it.live(
    'withdraws a chat prompt when a second process approves, prints the answer and exits',
    () =>
      Effect.gen(function* () {
        const { terminal, command } = yield* terminalWithCodex(['chat', 'new', 'approve elsewhere', '--agent', 'codex'], '--fake-approval')
        yield* terminal.waitFor('(y/N)', 'chat asks for the approval on its TTY')
        const list = yield* command(['runs', 'list', '--state', 'waitingApproval', '--json'])
        const stdout = yield* list.stdout.pipe(Stream.decodeText(), Stream.mkString)
        const [run] = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String }))))(stdout)
        if (run === undefined) return yield* Effect.fail(new Error('chat did not record a pending approval'))
        const runId = run.runId
        const approve = yield* command(['runs', 'approve', runId, '--yes'])
        assert.strictEqual(yield* approve.exitCode, 0)
        yield* terminal.waitFor('[answered elsewhere]', 'chat withdrew the stale confirmation', '12 seconds')
        yield* terminal.waitFor('decision:accept', 'chat printed the Codex answer', '12 seconds')
        assert.isTrue(Option.isSome(yield* terminal.exitWithin('12 seconds')), 'chat exited without a keypress')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    100_000,
  )

  it.live(
    'prints the answer to an approved live turn in the REPL',
    () =>
      Effect.gen(function* () {
        const { terminal } = yield* terminalWithCodex(['repl', '--agent', 'codex'], '--fake-approval')
        yield* terminal.waitFor('›', 'the REPL is ready')
        yield* terminal.type('approve here\n')
        yield* terminal.waitFor('/approve to run it', 'the REPL asks for approval')
        yield* terminal.type('/approve\n')
        yield* terminal.waitFor('decision:accept', 'the REPL printed the resumed Codex answer', '12 seconds')
        yield* eventually(
          Effect.map(terminal.text(), text => (/notre [0-9a-f]{8} › /u.test(text.slice(text.indexOf('decision:accept'))) ? text : undefined)),
          'the REPL to return to the prompt after the approved turn',
          '12 seconds',
        )
        yield* terminal.type('/exit\n')
        assert.isTrue(Option.isSome(yield* terminal.exitWithin('12 seconds')), 'the REPL left')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    100_000,
  )

  it.live(
    'a REPL prompt clears when a second process approves, and the answer prints there',
    () =>
      Effect.gen(function* () {
        const { terminal, command } = yield* terminalWithCodex(['repl', '--agent', 'codex'], '--fake-approval')
        yield* terminal.waitFor('›', 'the REPL is ready')
        yield* terminal.type('approve elsewhere\n')
        yield* terminal.waitFor('/approve to run it', 'the REPL asks for approval')
        const list = yield* command(['runs', 'list', '--state', 'waitingApproval', '--json'])
        const stdout = yield* list.stdout.pipe(Stream.decodeText(), Stream.mkString)
        const [run] = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String }))))(stdout)
        if (run === undefined) return yield* Effect.fail(new Error('the REPL did not record a pending approval'))
        const approve = yield* command(['runs', 'approve', run.runId, '--yes'])
        assert.strictEqual(yield* approve.exitCode, 0, 'the second process approved the call the REPL showed')
        yield* terminal.waitFor('approved from another shell', 'the REPL says where the answer came from', '12 seconds')
        yield* terminal.waitFor('decision:accept', 'the REPL printed the answer the approval produced', '12 seconds')
        yield* terminal.type('/exit\n')
        assert.isTrue(Option.isSome(yield* terminal.exitWithin('12 seconds')), 'the REPL left')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    100_000,
  )

  it.live(
    'reports that /now queued the text when a running Codex turn cannot read it',
    () =>
      Effect.gen(function* () {
        const { terminal } = yield* terminalWithCodex(['repl', '--agent', 'codex'], '--fake-long-command')
        yield* terminal.waitFor('›', 'the REPL is ready')
        yield* terminal.type('long running command\n')
        yield* terminal.waitFor('running sleep 90', 'the fake Codex started its long command')
        yield* terminal.type('/now follow up with this text\n')
        yield* terminal.waitFor(
          '[steer sent: queued as the next turn; this turn cannot take a new prompt mid-run]',
          'the REPL explains where the /now text went',
        )
        yield* terminal.type('/stop\n')
        yield* terminal.waitFor('■ interrupted', 'the turn stopped')
        yield* terminal.type('/exit\n')
        assert.isTrue(Option.isSome(yield* terminal.exitWithin('12 seconds')), 'the REPL left')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    100_000,
  )

  for (const [label, input] of [
    ['Ctrl-C', '\u0003'],
    ['/stop', '/stop\n'],
  ] satisfies ReadonlyArray<readonly [string, string]>) {
    it.live(
      `${label} cancels a running Codex turn without leaving the REPL`,
      () =>
        Effect.gen(function* () {
          const { terminal } = yield* terminalWithCodex(['repl', '--agent', 'codex'], '--fake-long-command')
          yield* terminal.waitFor('›', 'the REPL is ready')
          yield* terminal.type('long running command\n')
          yield* terminal.waitFor('running sleep 90', 'the fake Codex started its long command')
          yield* terminal.type(input)
          yield* terminal.waitFor('■ interrupted', `${label} interrupted the foreground turn`, '12 seconds')
          yield* terminal.type('/exit\n')
          assert.isTrue(Option.isSome(yield* terminal.exitWithin('12 seconds')), 'the REPL accepts commands after stopping')
        }).pipe(Effect.scoped, Effect.provide(platform)),
      120_000,
    )
  }
})
